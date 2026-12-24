// Shared internal helpers for owner-scoped Supabase PostgREST handlers and RPC callers.
// Keeps auth verification, anon-key guardrails (sb_secret_ rejection), redirect: 'error',
// 15-second timeouts, JSON body limits, and upstream error mapping in one place.
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';

const DEFAULT_TIMEOUT_MS = 15000;
const RPC_MAX_BYTES = 65536;

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });

export const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export async function readJsonBody(request, maxBytes, {
  tooLargeMessage = 'This request is too large.',
  invalidMessage = 'Invalid request.',
} = {}) {
  try {
    return { data: await readJsonLimited(request, maxBytes) };
  } catch (error) {
    return {
      response: noStore(
        error.status === 413 ? tooLargeMessage : invalidMessage,
        error.status || 400,
      ),
    };
  }
}

/**
 * Builds a status -> no-store JSON Response mapper for Supabase PostgREST failures.
 * Each message option accepts either a static string or `(feature) => string`.
 */
export function createUpstreamFailure({
  defaultFeature = '',
  unauthorized = 'Session expired. Sign in again.',
  forbidden = feature => `This account cannot use ${feature}.`,
  conflict = null,
  notFound,
  notFoundIncludesBadRequest = false,
  rateLimited = 'Too many requests. Retry shortly.',
  fallback = feature => `${feature} are temporarily unavailable. Retry.`,
}) {
  const resolveMessage = (value, feature) => (typeof value === 'function' ? value(feature) : value);
  return (status, feature = defaultFeature) => {
    if (status === 401) return noStore(resolveMessage(unauthorized, feature), 401);
    if (status === 403) return noStore(resolveMessage(forbidden, feature), 403);
    if (conflict && status === 409) return noStore(resolveMessage(conflict, feature), 409);
    if (status === 404 || (notFoundIncludesBadRequest && status === 400)) {
      return noStore(resolveMessage(notFound, feature), 503);
    }
    if (rateLimited && status === 429) return noStore(resolveMessage(rateLimited, feature), 429);
    return noStore(resolveMessage(fallback, feature), 502);
  };
}

/**
 * Verifies the owner session, optionally runs post-auth checks (`afterOwner`), validates
 * SUPABASE_URL (https://) and SUPABASE_ANON_KEY (non-empty, never sb_secret_), and returns
 * PostgREST fetch helpers enforcing `redirect: 'error'` and a 15-second AbortSignal timeout.
 */
export async function initOwnerSupabase(request, {
  env = process.env,
  fetcher = fetch,
  feature,
  configError = `${feature} storage is not configured.`,
  afterOwner = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  auth = null,
  owner: preverifiedOwner = null,
} = {}) {
  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature, auth: auth || preverifiedOwner });
  } catch (error) {
    const message = error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.';
    const status = error.status || 503;
    return { response: noStore(message, status), error: { message, status } };
  }

  if (afterOwner) {
    const denied = await afterOwner(owner);
    if (denied) return { response: denied };
  }

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) {
    return { response: noStore(configError, 503), error: { message: configError, status: 503 } };
  }

  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' };
  const fetchPath = (path, init = {}) => fetcher(`${base}${path}`, {
    redirect: 'error',
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]),
  });
  const db = (table, path, init = {}) => fetchPath(`/rest/v1/${table}${path}`, init);
  const rest = (path, init = {}) => fetchPath(`/rest/v1/${path}`, init);
  const ownerFilter = `owner_id=eq.${encodeURIComponent(owner.user.id)}`;
  const rowsOf = async response => {
    const rows = await response.json().catch(() => null);
    return Array.isArray(rows) ? rows : null;
  };

  return { owner, base, key, headers, fetchPath, db, rest, ownerFilter, rowsOf };
}

/**
 * Calls a Supabase PostgREST RPC (`POST /rest/v1/rpc/<name>`) with serviceRoleKey handling,
 * `redirect: 'error'`, a 15-second timeout, 64 KiB JSON limit, and PGRST202/42883/401 mapping.
 */
export async function callSupabaseRpc(config, token, name, body, {
  fetcher = fetch,
  signal,
  service = false,
  ErrorClass,
  messages,
} = {}) {
  const serviceKey = service ? String(config.serviceRoleKey || '').trim() : '';
  if (service && !serviceKey) throw new ErrorClass(messages.missingServiceKey, 503, { code: 'setup' });
  let response;
  try {
    response = await fetcher(`${config.url}/rest/v1/rpc/${name}`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(DEFAULT_TIMEOUT_MS)]),
      headers: {
        apikey: service ? serviceKey : config.key,
        Authorization: 'Bearer ' + (service ? serviceKey : token),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ErrorClass(messages.unavailable, 503);
  }
  let data = null;
  try { data = await readJsonLimited(response, RPC_MAX_BYTES); } catch {}
  if (response.status === 404 || data?.code === 'PGRST202' || data?.code === '42883') {
    throw new ErrorClass(messages.setup, 503, { code: 'setup' });
  }
  if (response.status === 401) throw new ErrorClass(messages.unauthorized, 401);
  if (!response.ok) throw new ErrorClass(messages.failed, 503);
  return data;
}
