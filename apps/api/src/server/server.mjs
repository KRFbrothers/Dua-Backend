import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MAX_REQUEST_BYTES } from '../core/attachments.mjs';
import { handleService, SECURITY_HEADERS } from './service-handler.mjs';
import { ownerLockProblem } from '../core/access-policy.mjs';
import { API_ERRORS } from '../core/error-catalog.mjs';
import { configuredPublicOrigin, publicOriginProblem } from '../core/cors.mjs';

export { configuredPublicOrigin, publicOriginProblem };

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const isProduction = env => String(env?.NODE_ENV || '').trim().toLowerCase() === 'production' || Boolean(env?.K_SERVICE);

function parseHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed || /[\s/\\@?,#]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL('http://' + trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash || !parsed.hostname) return null;
  const portMatch = trimmed.match(/:(\d+)$/);
  let port = '';
  if (portMatch) {
    const portNum = Number(portMatch[1]);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    port = String(portNum);
  }
  return { hostname: parsed.hostname.toLowerCase(), port, origin: parsed.origin };
}

/**
 * Validated origin for an incoming API request.
 * Uses DUA_PUBLIC_ORIGIN when configured (matching Host against it), or loopback hosts
 * (localhost, 127.0.0.1, [::1]) in local/unconfigured mode. Never trusts arbitrary Host or X-Forwarded-Proto.
 * Returns null when the Host header is not trusted or DUA_PUBLIC_ORIGIN is malformed.
 */
export function requestOrigin(headers, env = process.env) {
  const canonical = configuredPublicOrigin(env);
  if (canonical === null) return null;
  const parsedHost = parseHostHeader(headers?.host);
  if (!parsedHost) return null;
  if (canonical) {
    const canonicalUrl = new URL(canonical);
    const defaultPort = canonicalUrl.protocol === 'https:' ? '443' : '80';
    const canonicalPort = canonicalUrl.port || defaultPort;
    const hostPort = parsedHost.port || defaultPort;
    if (parsedHost.hostname === canonicalUrl.hostname.toLowerCase() && hostPort === canonicalPort) {
      return canonicalUrl.origin;
    }
    if (!isProduction(env) && LOOPBACK_HOSTS.has(parsedHost.hostname)) {
      return parsedHost.origin;
    }
    return null;
  }
  if (LOOPBACK_HOSTS.has(parsedHost.hostname)) {
    return parsedHost.origin;
  }
  return null;
}

const SMALL_JSON_LIMIT = 65536;
const COMPUTER_READ_RESULT_LIMIT = 1024 * 1024;
const isSmallJsonPath = pathname =>
  pathname.startsWith('/api/account/')
  || pathname.startsWith('/api/files/')
  || pathname === '/api/computers/pair'
  || pathname === '/api/computers/heartbeat'
  || pathname.startsWith('/api/workflow-automation/deliver/');
const isComputerReadResultPath = pathname =>
  pathname.startsWith('/api/computers/reads/') && pathname !== '/api/computers/reads/next';

/** Body size limit for a path: the cloud snapshot, small JSON routes, helper read results, or the chat default. */
export function requestLimit(pathname) {
  if (pathname === '/api/cloud') return 4 * 1024 * 1024 + 1024;
  if (isSmallJsonPath(pathname)) return SMALL_JSON_LIMIT;
  if (isComputerReadResultPath(pathname)) return COMPUTER_READ_RESULT_LIMIT;
  return MAX_REQUEST_BYTES;
}

/** The 413 message that matches the limit that was hit (M-5: avatar uploads used to say "Message history"). */
export function requestTooLargeMessage(pathname) {
  if (pathname === '/api/cloud') return 'Cloud snapshot is too large.';
  if (isSmallJsonPath(pathname)) return 'Request is too large (64 KB max).';
  if (isComputerReadResultPath(pathname)) return 'Request is too large (1 MB max).';
  return 'Message history is too large.';
}

function createLimitedRequestBody(req, limit, tooLargeMessage, onTooLarge) {
  let size = 0;
  let iterator = null;
  let cancelled = false;
  return new ReadableStream({
    async pull(controller) {
      if (cancelled) return;
      try {
        if (!iterator) iterator = req[Symbol.asyncIterator]();
        const { value, done } = await iterator.next();
        if (cancelled) return;
        if (done) {
          controller.close();
          return;
        }
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        size += chunk.byteLength;
        if (size > limit) {
          onTooLarge();
          req.pause();
          controller.error(Object.assign(new Error(tooLargeMessage), { status: 413 }));
          return;
        }
        controller.enqueue(chunk);
      } catch (error) {
        if (!cancelled) controller.error(error);
      }
    },
    cancel() {
      cancelled = true;
      req.pause();
    },
  }, { highWaterMark: 0 });
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(data));
}

/** Containers expose HTTP to the platform; local development stays on loopback. */
export function listenOptions(env = process.env) {
  const container = env.NODE_ENV === 'production' || Boolean(env.K_SERVICE);
  const port = Number(env.PORT || (container ? 8080 : 3000));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT must be an integer between 0 and 65535.');
  return { port, host: container ? '0.0.0.0' : '127.0.0.1' };
}
export function makeServer({ key = process.env.GEMINI_API_KEY, model = process.env.GEMINI_MODEL, fetcher = fetch, supabaseUrl = process.env.SUPABASE_URL, supabaseKey = process.env.SUPABASE_ANON_KEY, env = process.env } = {}) {
  return createServer(async (req, res) => {
    const controller = new AbortController();
    const onDisconnect = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on?.('close', onDisconnect);
    let requestBody = null;
    let bodyTooLarge = false;
    let tooLargeMessage = 'Message history is too large.';
    try {
      const url = new URL(req.url, 'http://localhost');
      const isHealth = url.pathname === '/healthz' || url.pathname === '/readyz';
      if (url.pathname.startsWith('/api/') || isHealth) {
        let origin;
        if (isHealth) {
          origin = configuredPublicOrigin(env) || 'http://localhost';
        } else {
          if (publicOriginProblem(env)) return json(res, 503, { error: 'Public origin setup is invalid.' });
          origin = requestOrigin(req.headers, env);
          if (!origin) return json(res, 400, { error: 'Invalid Host header.' });
        }
        const hasBody = !['GET', 'HEAD'].includes(req.method);
        const limit = requestLimit(url.pathname);
        tooLargeMessage = requestTooLargeMessage(url.pathname);
        if (hasBody) {
          const rawLength = req.headers['content-length'];
          if (rawLength !== undefined && /^\d+$/.test(String(rawLength).trim()) && Number(rawLength) > limit) {
            return json(res, 413, { error: tooLargeMessage });
          }
          requestBody = createLimitedRequestBody(req, limit, tooLargeMessage, () => { bodyTooLarge = true; });
        }
        const request = new Request(origin + url.pathname + url.search, {
          method: req.method,
          headers: req.headers,
          signal: controller.signal,
          ...(hasBody ? { body: requestBody, duplex: 'half' } : {}),
        });
        const response = await handleService(request,{env:{...env,GEMINI_API_KEY:key,GEMINI_MODEL:model,SUPABASE_URL:supabaseUrl,SUPABASE_ANON_KEY:supabaseKey},fetcher});
        if (res.destroyed) return;
        if (bodyTooLarge && response.status !== 413) return json(res, 413, { error: tooLargeMessage });
        const headers=Object.fromEntries(response.headers);const cookies=response.headers.getSetCookie();if(cookies.length)headers['set-cookie']=cookies;res.writeHead(response.status, headers);
        if (!response.body) return res.end();
        // Stream bodies (SSE chat replies) through as they are produced.
        const reader = response.body.getReader();
        const stop = () => reader.cancel().catch(() => {});
        controller.signal.addEventListener('abort', stop, { once: true });
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (res.destroyed) { stop(); break; }
            res.write(value);
          }
        } finally { controller.signal.removeEventListener('abort', stop); }
        return res.end();
      }
      return json(res, 404, { error: API_ERRORS.notFound });
    } catch (error) {
      if (res.destroyed) return;
      if (bodyTooLarge || error?.status === 413) return json(res, 413, { error: tooLargeMessage });
      const timedOut = error?.name === 'TimeoutError';
      json(res, timedOut ? 504 : 500, { error: timedOut ? API_ERRORS.requestTimeout : API_ERRORS.connectionFailed });
    } finally {
      if (requestBody && !requestBody.locked) await requestBody.cancel().catch(() => {});
      res.off?.('close', onDisconnect);
    }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Fail fast: a production container without the single-owner lock or with an invalid public origin must not start.
  const problem = ownerLockProblem(process.env) || publicOriginProblem(process.env);
  if (problem) {
    console.error(`[dua-startup] Refusing to start: ${problem}`);
    process.exit(1);
  }
  const server = makeServer();
  const options = listenOptions();
  server.listen(options, () => console.log(`Dua API ready: http://${options.host}:${server.address().port}/api/`));
}
