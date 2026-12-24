import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

const SENSITIVE_QUERY = /^(?:access[-_]?token|refresh[-_]?token|id[-_]?token|api[-_]?key|authorization|authentication|auth|token|jwt|bearer|session(?:[-_]?id)?|sid|credential|password|passwd|secret|client[-_]?secret|signature|sig|key|x-amz-(?:credential|security-token|signature)|x-goog-(?:credential|signature))$/i;
const LOCAL_HOST_SUFFIX = /(?:^|\.)(?:localhost|local|localdomain|internal|intranet|lan|home|corp|onion|invalid|test|example|arpa)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export class PublicHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PublicHttpsError';
    this.code = code;
  }
}

const unsafeError = () => new PublicHttpsError('UNSAFE_URL', 'URL must use a public HTTPS hostname.');

export function publicUrl(value, { base, blockSensitiveQuery = true } = {}) {
  if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u0020\u007f\\]/u.test(value)) throw unsafeError();
  let url;
  try { url = new URL(value, base); } catch { throw unsafeError(); }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.protocol !== 'https:' || (url.port && url.port !== '443') || url.username || url.password || !host || isIP(host.replace(/^\[|\]$/, ''))) throw unsafeError();
  // Require a fully qualified DNS hostname, never a local/service discovery name.
  if (host.length > 253 || !host.includes('.') || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) || LOCAL_HOST_SUFFIX.test(host)) throw unsafeError();
  if (blockSensitiveQuery) {
    for (const key of url.searchParams.keys()) if (SENSITIVE_QUERY.test(key)) throw unsafeError();
  }
  url.hostname = host;
  url.hash = '';
  if (url.href.length > 4096) throw unsafeError();
  return url;
}

export function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    const [a, b, c] = octets;
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (family !== 6 || address.includes('.') || address.includes('%')) return false;
  const halves = address.toLowerCase().split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const words = (halves.length === 1 ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]).map(word => parseInt(word, 16));
  const [first, second] = words;
  // A conservative allowlist of assigned global-unicast allocations also excludes
  // mapped/NAT64, local, multicast, transition, special-use and unassigned space.
  if (first === 0x2001) {
    if (second === 0x0db8) return false;
    return (second >= 0x0200 && second < 0x1000) || (second >= 0x1200 && second < 0x4e00) ||
      (second >= 0x5000 && second < 0x6000) || (second >= 0x8000 && second < 0xc000);
  }
  if (first === 0x2003) return second < 0x4000;
  if (first === 0x2610 || first === 0x2620) return second < 0x0200;
  return [0x2400, 0x2600, 0x2800, 0x2a00, 0x2a10, 0x2c00].includes(first & 0xfff0);
}

/**
 * Performs a DNS-pinned HTTPS GET with bounded, re-validated redirects and a byte cap.
 * `resolve` and `request` are low-level injectable test ports; there is no fetch fallback.
 */
export async function fetchPublicHttps(value, {
  signal,
  resolve = dnsLookup,
  request = httpsRequest,
  timeoutMs = 15000,
  maxRedirects = 3,
  maxBytes = 512 * 1024,
  headers = {},
  blockSensitiveQuery = true,
  strictContentLength = false,
  validateResponse,
} = {}) {
  let stopError;
  let activeRequest;
  let activeResponse;
  let rejectStopped;
  const stopped = new Promise((_, reject) => { rejectStopped = reject; });
  function stop(error) {
    if (stopError) return;
    stopError = error;
    rejectStopped(error);
    activeResponse?.destroy();
    activeRequest?.destroy();
  }
  const onAbort = () => stop(new PublicHttpsError('ABORTED', 'Request was cancelled.'));
  const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
  const deadline = performance.now() + duration;
  const onTimeout = () => stop(new PublicHttpsError('TIMEOUT', 'Request timed out.'));
  const timer = setTimeout(onTimeout, duration);
  const checkStopped = () => {
    if (!stopError && performance.now() >= deadline) onTimeout();
    if (stopError) throw stopError;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  async function readHop(url) {
    checkStopped();
    let addresses;
    try { addresses = await resolve(url.hostname, { all: true, verbatim: true }); } catch { checkStopped(); throw new PublicHttpsError('NETWORK_ERROR', 'DNS lookup failed.'); }
    checkStopped(); // A late DNS result must never open a connection after cancellation.
    if (!Array.isArray(addresses) || !addresses.length || addresses.some(item => !item || !publicAddress(item.address) || item.family !== isIP(item.address))) throw unsafeError();
    const pinned = addresses.find(address => address.family === 4) ?? addresses[0];
    return new Promise((accept, reject) => {
      let settled = false;
      function finish(error, result) {
        if (settled) return;
        settled = true;
        if (error) {
          reject(error);
          activeResponse?.destroy();
          activeRequest?.destroy();
        } else accept(result);
      }
      function onResponse(response) {
        activeResponse = response;
        response.on('error', error => finish(error));
        if (stopError || settled) { response.destroy(); return; }
        const status = response.statusCode;
        if (REDIRECT_STATUSES.has(status)) {
          const location = response.headers.location;
          if (typeof location !== 'string' || !location) { finish(new PublicHttpsError('INVALID_REDIRECT', 'Redirect missing Location header.')); return; }
          finish(null, { redirect: location });
          response.destroy();
          return;
        }
        if (validateResponse) {
          try { validateResponse(response, url); }
          catch (error) { finish(error); return; }
        }
        const length = response.headers['content-length'];
        if (length !== undefined) {
          const isNumeric = /^\d+$/.test(String(length));
          if ((strictContentLength && !isNumeric) || (isNumeric && Number(length) > maxBytes)) {
            finish(new PublicHttpsError('TOO_LARGE', 'Response exceeds maximum size.'));
            return;
          }
        }
        const chunks = [];
        let bytes = 0;
        response.on('data', chunk => {
          if (settled || stopError) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > maxBytes) { finish(new PublicHttpsError('TOO_LARGE', 'Response exceeds maximum size.')); return; }
          chunks.push(buffer);
        });
        response.on('aborted', () => finish(new PublicHttpsError('NETWORK_ERROR', 'Response aborted.')));
        response.on('end', () => {
          if (settled || stopError) return;
          finish(null, { url, statusCode: status, headers: response.headers, body: Buffer.concat(chunks, bytes) });
        });
        response.on('close', () => { if (!settled && !stopError) finish(new PublicHttpsError('NETWORK_ERROR', 'Connection closed unexpectedly.')); });
      }
      try {
        activeResponse = undefined;
        activeRequest = request({
          protocol: 'https:',
          hostname: url.hostname,
          port: 443,
          path: url.pathname + url.search,
          method: 'GET',
          servername: url.hostname,
          rejectUnauthorized: true,
          agent: false,
          family: pinned.family,
          autoSelectFamily: false,
          headers,
          lookup(host, options, callback) {
            if (typeof options === 'function') { callback = options; options = {}; }
            if (stopError) { callback(stopError); return; }
            if (host !== url.hostname) { callback(unsafeError()); return; }
            if (options?.all) callback(null, [{ address: pinned.address, family: pinned.family }]);
            else callback(null, pinned.address, pinned.family);
          },
        }, onResponse);
        activeRequest.on('error', error => finish(error));
        checkStopped();
        activeRequest.end();
      } catch (error) { finish(error); }
    });
  }

  async function run() {
    checkStopped();
    let url = publicUrl(value, { blockSensitiveQuery });
    for (let redirects = 0; ; redirects++) {
      const result = await readHop(url);
      checkStopped();
      if (!result.redirect) return result;
      if (redirects >= maxRedirects) throw new PublicHttpsError('TOO_MANY_REDIRECTS', 'Too many redirects.');
      url = publicUrl(result.redirect, { base: url, blockSensitiveQuery });
    }
  }
  const runPromise = run();
  runPromise.catch(() => {});
  try { return await Promise.race([runPromise, stopped]); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); }
}
