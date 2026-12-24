// Single source for how dua-api talks to dua-ai-engine: the default engine origin, URL validation
// and the request headers. Callers keep their own body, timeout and error handling.
// DUA_ENGINE_URL overrides the origin; DUA_APP_TOKEN (optional) is added server-side only.
// DUA_ENGINE_IAM_AUTH=1 (opt-in, default off) also sends a Cloud Run OIDC identity token in
// X-Serverless-Authorization, so the engine can run with --no-allow-unauthenticated. The caller's own
// `Authorization: Bearer <user token>` is never replaced. The identity token is never logged.
// Every engine request carries a W3C `traceparent` (forwarded when the caller's is valid, else freshly
// minted with node:crypto) and the caller's `tracestate` only alongside a forwarded, valid traceparent.
import { randomBytes } from 'node:crypto';

// Mumbai, next to the database. The us-central1 engine stays up as the fallback.
export const DEFAULT_ENGINE_URL = 'https://dua-ai-engine-228305912525.asia-south1.run.app';

/**
 * Engine endpoint URL for `path`, or null when the configured origin is unsafe or missing.
 * The origin must be https with no credentials, query, hash or path. With `allowDefault: false`
 * an unset DUA_ENGINE_URL is treated as not configured (the workflow worker requires it).
 */
export function engineEndpoint(env, path, { allowDefault = true } = {}) {
  const configured = env?.DUA_ENGINE_URL;
  if (!configured && !allowDefault) return null;
  try {
    const url = new URL(String(configured || DEFAULT_ENGINE_URL));
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) return null;
    return new URL(path, url.origin);
  } catch { return null; }
}

// W3C Trace Context level 1: version 00 only, lowercase hex, trace id and parent id not all zeros.
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);
// tracestate: at most 32 comma-separated key=value members, 512 characters in all (W3C limits).
const TRACESTATE_MEMBER = /^(?:[a-z][a-z0-9_\-*/]{0,255}|[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13})=[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

/** The traceparent when it is a valid W3C version-00 value with non-zero ids, else null. */
export function validTraceparent(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = TRACEPARENT.exec(text);
  if (!match || match[1] === ZERO_TRACE || match[2] === ZERO_SPAN) return null;
  return text;
}

/** A fresh W3C traceparent: random 16-byte trace id, 8-byte parent id, sampled flag 01. */
export function mintTraceparent({ random = randomBytes } = {}) {
  for (;;) {
    const trace = random(16).toString('hex');
    const span = random(8).toString('hex');
    if (trace !== ZERO_TRACE && span !== ZERO_SPAN) return `00-${trace}-${span}-01`;
  }
}

/** The tracestate when every list member is well formed and within W3C limits, else null. */
export function validTracestate(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 512) return null;
  const members = text.split(',').map(member => member.trim()).filter(Boolean);
  if (!members.length || members.length > 32 || !members.every(member => TRACESTATE_MEMBER.test(member))) return null;
  const keys = members.map(member => member.slice(0, member.indexOf('=')));
  return new Set(keys).size === keys.length ? members.join(',') : null;
}

function headerValue(incoming, name) {
  if (!incoming) return undefined;
  if (typeof incoming.get === 'function') return incoming.get(name) ?? undefined;
  const value = incoming[name] ?? incoming[name.toLowerCase()];
  return Array.isArray(value) ? undefined : value; // a repeated header is not one valid value
}

/**
 * `{ traceparent, tracestate? }` for an engine request. `incoming` is the caller's request headers
 * (a Headers object or a plain object). A valid incoming traceparent is forwarded with its valid
 * tracestate; anything else gets a freshly minted traceparent and no tracestate (W3C: a tracestate
 * must not be used without its traceparent).
 */
export function traceHeaders(incoming, { random } = {}) {
  const parent = validTraceparent(headerValue(incoming, 'traceparent'));
  if (!parent) return { traceparent: mintTraceparent(random ? { random } : undefined) };
  const state = validTracestate(headerValue(incoming, 'tracestate'));
  return state ? { traceparent: parent, tracestate: state } : { traceparent: parent };
}

/**
 * Engine request headers: `Authorization: Bearer <user token>`, optional `X-Dua-App-Token`,
 * `X-Dua-Native: 1` only when `native` is set (same contract as the Android app), and the W3C
 * `traceparent` / `tracestate` from traceHeaders(incoming).
 */
export function engineHeaders(env, token, { accept = 'application/json', contentType = 'application/json', native = false, incoming = null } = {}) {
  const headers = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (accept) headers.Accept = accept;
  headers.Authorization = 'Bearer ' + token;
  if (native) headers['x-dua-native'] = '1';
  if (env?.DUA_APP_TOKEN) headers['X-Dua-App-Token'] = env.DUA_APP_TOKEN;
  Object.assign(headers, traceHeaders(incoming));
  return headers;
}

const METADATA_IDENTITY_URL = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const ID_TOKEN_TIMEOUT_MS = 3000;
const ID_TOKEN_REFRESH_MARGIN_MS = 60_000;
const ID_TOKEN_FALLBACK_TTL_MS = 5 * 60_000;
const ID_TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;
// Per-audience cache: { token, refreshAt }. dua-api calls one engine origin, so this holds one entry.
const idTokenCache = new Map();

/** Fail-closed error for a missing Cloud Run identity token. The message never carries the token. */
export class EngineAuthError extends Error {
  constructor(message = 'Chat engine authentication is unavailable. Try again.') {
    super(message);
    this.name = 'EngineAuthError';
    this.status = 503;
  }
}

/** True when DUA_ENGINE_IAM_AUTH is `1` or `true`. Anything else (unset included) is off. */
export function engineIamAuthEnabled(env) {
  return ['1', 'true'].includes(String(env?.DUA_ENGINE_IAM_AUTH ?? '').trim().toLowerCase());
}

/** Test helper: forget every cached identity token. */
export function resetCloudRunIdTokenCache() {
  idTokenCache.clear();
}

// Reads `exp` (seconds) from the JWT payload for the cache lifetime only. The signature is not checked:
// the token comes from the metadata server and is verified by Cloud Run, never trusted by dua-api.
function jwtExpiryMs(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const exp = Number(payload?.exp);
    return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null;
  } catch { return null; }
}

/**
 * OIDC ID token for `audience` from the Cloud Run metadata server (`Metadata-Flavor: Google`, 3s timeout).
 * Cached per audience until 60s before the JWT `exp`, or for 5 minutes when `exp` is missing.
 * Throws EngineAuthError (status 503) on any failure; the error never includes the token or the response.
 */
export async function fetchCloudRunIdToken(audience, { fetcher = fetch, now = Date.now } = {}) {
  if (typeof audience !== 'string' || !audience) throw new EngineAuthError();
  const cached = idTokenCache.get(audience);
  if (cached && now() < cached.refreshAt) return cached.token;
  let token;
  try {
    const response = await fetcher(`${METADATA_IDENTITY_URL}?audience=${encodeURIComponent(audience)}`, {
      method: 'GET', redirect: 'error',
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(ID_TOKEN_TIMEOUT_MS),
    });
    if (!response?.ok) throw new EngineAuthError();
    token = String(await response.text()).trim();
  } catch {
    idTokenCache.delete(audience);
    throw new EngineAuthError();
  }
  if (token.length > 8192 || !ID_TOKEN_SHAPE.test(token)) {
    idTokenCache.delete(audience);
    throw new EngineAuthError();
  }
  const issuedAt = now();
  const expiry = jwtExpiryMs(token);
  const refreshAt = expiry ? expiry - ID_TOKEN_REFRESH_MARGIN_MS : issuedAt + ID_TOKEN_FALLBACK_TTL_MS;
  if (refreshAt > issuedAt) idTokenCache.set(audience, { token, refreshAt });
  else idTokenCache.delete(audience);
  return token;
}

/**
 * Async form of engineHeaders for every dua-api -> engine call. With DUA_ENGINE_IAM_AUTH on it adds
 * `X-Serverless-Authorization: Bearer <id token>` for the engine origin, and fails closed: a missing
 * token throws EngineAuthError (503) instead of sending the request without it.
 * `fetcher` and `now` are used only for the metadata server.
 */
export async function resolveEngineHeaders(env, token, { fetcher = fetch, now = Date.now, ...options } = {}) {
  const headers = engineHeaders(env, token, options);
  if (!engineIamAuthEnabled(env)) return headers;
  const audience = engineEndpoint(env, '/')?.origin;
  if (!audience) throw new EngineAuthError('Chat engine is not configured.');
  const idToken = await fetchCloudRunIdToken(audience, { fetcher, now });
  headers['X-Serverless-Authorization'] = 'Bearer ' + idToken;
  return headers;
}
