import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MAX_REQUEST_BYTES } from '../core/attachments.mjs';
import { handleService, SECURITY_HEADERS } from './service-handler.mjs';
import { ownerLockProblem } from '../core/access-policy.mjs';
import { API_ERRORS } from '../core/error-catalog.mjs';

/** Origin of the incoming request. Cloud Run reports the scheme in X-Forwarded-Proto. */
export function requestOrigin(headers) {
  const proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase() === 'https' ? 'https' : 'http';
  return proto + '://' + (headers.host || 'localhost');
}

/** Body size limit for a path: the cloud snapshot, small JSON routes, or the chat default. */
export function requestLimit(pathname) {
  if (pathname === '/api/cloud') return 4 * 1024 * 1024 + 1024;
  if (pathname.startsWith('/api/account/') || pathname.startsWith('/api/files/')) return 65536;
  return MAX_REQUEST_BYTES;
}

/** The 413 message that matches the limit that was hit (M-5: avatar uploads used to say "Message history"). */
export function requestTooLargeMessage(pathname) {
  if (pathname === '/api/cloud') return 'Cloud snapshot is too large.';
  if (pathname.startsWith('/api/account/') || pathname.startsWith('/api/files/')) return 'Request is too large (64 KB max).';
  return 'Message history is too large.';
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
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/') || url.pathname === '/healthz' || url.pathname === '/readyz') {
        const chunks = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > requestLimit(url.pathname)) return json(res, 413, { error: requestTooLargeMessage(url.pathname) });
          chunks.push(chunk);
        }
        const body = Buffer.concat(chunks).toString('utf8');
        const request = new Request(requestOrigin(req.headers) + req.url, {
          method: req.method,
          headers: req.headers,
          signal: controller.signal,
          ...(!['GET','HEAD'].includes(req.method) ? { body } : {})
        });
        const response = await handleService(request,{env:{...env,GEMINI_API_KEY:key,GEMINI_MODEL:model,SUPABASE_URL:supabaseUrl,SUPABASE_ANON_KEY:supabaseKey},fetcher});
        if (res.destroyed) return;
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
      const timedOut = error?.name === 'TimeoutError';
      json(res, timedOut ? 504 : 500, { error: timedOut ? API_ERRORS.requestTimeout : API_ERRORS.connectionFailed });
    } finally {
      res.off?.('close', onDisconnect);
    }
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Fail fast: a production container without the single-owner lock must not start at all.
  const problem = ownerLockProblem(process.env);
  if (problem) {
    console.error(`[dua-startup] Refusing to start: ${problem}`);
    process.exit(1);
  }
  const server = makeServer();
  const options = listenOptions();
  server.listen(options, () => console.log(`Dua API ready: http://${options.host}:${server.address().port}/api/`));
}
