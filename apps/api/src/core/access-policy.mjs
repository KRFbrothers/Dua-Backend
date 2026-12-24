import { accountCapabilities, aiOwnerProblem, extractRequestToken, handleAccount, isAiOwner, matchVerifiedAuth } from './account.mjs';
import { chatRateLimiter } from './request-rate-limit.mjs';
import { getRequestAuth, setRequestAuth } from './request-logging.mjs';

const json = (body, status, headers = new Headers()) => {
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Type', 'application/json');
  return new Response(JSON.stringify(body), { status, headers });
};
// Unverified decode on purpose: this only classifies an operator-configured env key, never a client token. Do not use it for auth decisions.
function adminKey(value) {
  if (typeof value !== 'string' || value.length > 10000) return null;
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(value)) return value;
  try { if (/^[A-Za-z0-9._-]+$/.test(value) && JSON.parse(Buffer.from(value.split('.')[1] || '', 'base64url').toString()).role === 'service_role') return value; } catch {}
  return null;
}

const OWNER_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isProduction = env => String(env?.NODE_ENV || '').trim().toLowerCase() === 'production' || Boolean(String(env?.K_SERVICE || '').trim());

/**
 * Startup owner-lock check (docs/MASTER_PLAN.md): production must name one valid owner email in
 * DUA_ALLOWED_EMAIL. Returns a problem message (never the value itself) or null when fine.
 */
export function ownerLockProblem(env = process.env) {
  if (!isProduction(env)) return null;
  const owner = String(env.DUA_ALLOWED_EMAIL || '').trim().toLowerCase();
  if (!owner) return 'DUA_ALLOWED_EMAIL is required in production (single-owner lock).';
  if (!OWNER_EMAIL.test(owner)) return 'DUA_ALLOWED_EMAIL must be one valid email address in production.';
  return null;
}

/**
 * Gate for every AI request: Dua AI is 100% owner-only. Friends and invited members get 403 (no chat,
 * tools or MCP); their sign-in, DMs, groups and invites are not routed here. The owner is
 * DUA_ALLOWED_EMAIL and, when set, DUA_AI_OWNER_USER_ID too (isAiOwner in account.mjs). Owner per-minute
 * limit and the optional owner daily cap (DUA_DAILY_REQUEST_LIMIT) apply. Always owner-only: the old
 * `ownerOnly` option is ignored (true is the only behaviour), so no caller can admit a friend.
 */
export async function guardChatAccess(request, { env = {}, fetcher = env.fetcher || fetch, rateLimiter = chatRateLimiter, auth = null } = {}) {
  const owner = String(env.allowedEmail || env.DUA_ALLOWED_EMAIL || '').trim().toLowerCase();
  const loginValue = String(env.requireLogin ?? env.DUA_REQUIRE_LOGIN ?? '').trim().toLowerCase();
  const requireLogin = loginValue === 'true' || loginValue === '1';
  const rawLimit = env.dailyRequests ?? env.DUA_DAILY_REQUEST_LIMIT;
  const hasLimit = rawLimit !== undefined && rawLimit !== null && rawLimit !== '';
  const limit = Number(rawLimit);
  const rawMinuteLimit = env.DUA_MINUTE_REQUEST_LIMIT ?? 20;
  const minuteLimit = Number(rawMinuteLimit);
  const headers = new Headers();
  const denied = (message, status, extra = {}) => ({ allowed: false, headers, response: json({ error: message, ...extra }, status, headers) });
  if (!['', 'false', '0', 'true', '1'].includes(loginValue)) return denied('Required login setup is invalid.', 503);
  if ((typeof rawMinuteLimit !== 'number' && (typeof rawMinuteLimit !== 'string' || !/^[1-9][0-9]*$/.test(rawMinuteLimit.trim()))) || !Number.isSafeInteger(minuteLimit) || minuteLimit < 1 || minuteLimit > 100000) return denied('Minute request limit setup is invalid.', 503);
  if (hasLimit && (typeof rawLimit !== 'number' && (typeof rawLimit !== 'string' || !/^[1-9][0-9]*$/.test(rawLimit.trim())) || !Number.isInteger(limit) || limit < 1 || limit > 100000)) return denied('Daily request limit setup is invalid.', 503);
  if (owner && !OWNER_EMAIL.test(owner)) return denied('Allowed account email setup is invalid.', 503);
  if (aiOwnerProblem(env)) return denied('Dua AI owner setup is invalid.', 503);
  // Production never runs open: without an owner email every AI request is refused (fail-closed).
  if (!owner && isProduction(env)) return denied('Allowed account email setup is required.', 503);
  const ownerIdSet = String(env.DUA_AI_OWNER_USER_ID || '').trim() !== '';
  if (!requireLogin && !owner && !ownerIdSet && !hasLimit && env.DUA_MINUTE_REQUEST_LIMIT === undefined) return { allowed: true, user: null, headers };

  const settings = { ...env, url: env.url || env.SUPABASE_URL, key: env.key || env.SUPABASE_ANON_KEY, fetcher };
  const normalizedUrl = String(settings.url || '').trim().replace(/\/$/, '');
  const reused = matchVerifiedAuth(auth || getRequestAuth(), request, normalizedUrl);
  let user, token, refreshed = false;
  if (reused) {
    if (!accountCapabilities(settings).configured) return denied('Supabase login setup is required for this access policy.', 503);
    user = reused.user;
    token = reused.token;
    refreshed = Boolean(reused.refreshed);
  } else {
    const session = await handleAccount(new Request(new URL('/api/account/session', request.url), { headers: request.headers, signal: request.signal }), { ...settings, allowTokenCache: true, includeVerificationFields: true });
    const setCookies = session.headers.getSetCookie?.() || [];
    for (const cookie of setCookies) headers.append('Set-Cookie', cookie);
    let details;
    try { details = await session.json(); } catch { return denied('Account verification is unavailable. Retry.', 503); }
    if (!session.ok) return denied('Account verification failed. Sign in and retry.', session.status);
    if (!details.configured) return denied('Supabase login setup is required for this access policy.', 503);
    if (!details.user) {
      console.warn('[dua-access] Unauthenticated AI request rejected (401).');
      return denied('Authentication required. Sign in from Profile before using online AI.', 401);
    }
    user = details.user;
    token = extractRequestToken(request);
    for (const cookie of setCookies) {
      if (cookie.startsWith('dua_access=')) {
        token = cookie.split(';')[0].slice('dua_access='.length);
        refreshed = true;
      }
    }
  }
  // Owner only. With no owner configured at all (local development only) any signed-in account passes.
  const isOwner = (!owner && !ownerIdSet) || isAiOwner(user, env);
  if (!isOwner) {
    console.warn('[dua-access] AI request from non-owner account rejected (403).');
    return denied('Dua AI is only for the owner account.', 403);
  }
  const role = 'owner';
  if (token && normalizedUrl) {
    setRequestAuth({ user, token, role, url: normalizedUrl, refreshed });
  }
  const burst = rateLimiter.consume(JSON.stringify([settings.url, user.id]), minuteLimit);
  if (!burst.allowed) {
    headers.set('Retry-After', String(burst.retryAfterSeconds));
    return denied('Too many requests. Wait before trying again.', 429, { retryAfterSeconds: burst.retryAfterSeconds });
  }
  const verifiedOwner = token ? { user, token, role } : null;
  // The owner's optional daily cap (DUA_DAILY_REQUEST_LIMIT).
  const dailyLimit = hasLimit ? limit : null;
  if (dailyLimit === null) return { allowed: true, user, token, role, owner: verifiedOwner, headers, refreshed };

  const serviceKey = adminKey(env.serviceRoleKey || env.SUPABASE_SERVICE_ROLE_KEY);
  if (!serviceKey) return denied('Daily request usage setup requires its server admin key and migration.', 503);
  try {
    const response = await fetcher(String(settings.url).replace(/\/$/, '') + '/rest/v1/rpc/dua_consume_daily_request', {
      method: 'POST',
      headers: { apikey: serviceKey, Authorization: 'Bearer ' + serviceKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ account_id: user.id, daily_limit: dailyLimit }),
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]), redirect: 'error'
    });
    if (!response.ok) return denied('Daily request usage storage is unavailable. Retry after checking setup.', 503);
    const usage = await response.json();
    if (typeof usage?.allowed !== 'boolean' || !Number.isSafeInteger(usage.used) || usage.used < 0 || !Number.isSafeInteger(usage.resetAt) || usage.resetAt <= 0) throw Error('Invalid usage response');
    headers.set('X-Dua-Requests-Remaining', String(Math.max(0, dailyLimit - usage.used)));
    if (!usage.allowed) {
      const retryAfterSeconds = Math.max(1, usage.resetAt - Math.floor(Date.now() / 1000));
      headers.set('Retry-After', String(retryAfterSeconds));
      return denied('Daily request limit reached. It resets at midnight UTC.', 429, { retryAfterSeconds });
    }
    return { allowed: true, user, token, role, owner: verifiedOwner, headers, refreshed, usage: { used: usage.used, limit: dailyLimit, resetAt: usage.resetAt } };
  } catch {
    return denied('Daily request usage storage is unavailable. Retry after checking setup.', 503);
  }
}
