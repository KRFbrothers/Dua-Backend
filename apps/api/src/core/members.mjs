// Friend circle membership backed by Supabase (dua_invites, dua_members), migration
// 202612010001_dua_friend_invites.sql. Both tables are service_role only, so every call here
// uses SUPABASE_SERVICE_ROLE_KEY and must run only after the caller has verified the account.
// No key, a bad key or an unreachable database always means "not a member" (fail closed).
import { createHash, randomInt } from 'node:crypto';

/** Most friends the circle can hold, from invites and DUA_FRIEND_EMAILS each. */
export const MAX_MEMBERS = 20;
export const INVITE_DAYS = 7;
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no I, L, O, 0 or 1: easy to read out loud
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function serviceKey(value) {
  if (typeof value !== 'string' || value.length > 10000) return null;
  if (/^sb_secret_[A-Za-z0-9_-]+$/.test(value)) return value;
  try { if (/^[A-Za-z0-9._-]+$/.test(value) && JSON.parse(Buffer.from(value.split('.')[1] || '', 'base64url').toString()).role === 'service_role') return value; } catch {}
  return null;
}

/** { url, key } for service_role calls, or null when the server has no usable key. */
export function memberStore(env = {}) {
  const url = String(env.url || env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = serviceKey(env.serviceRoleKey ?? env.SUPABASE_SERVICE_ROLE_KEY);
  return url.startsWith('https://') && key ? { url, key, fetcher: env.fetcher } : null;
}

/** A new human-friendly code such as DUA-7K3P-QX9M. Only its hash is ever stored. */
export function newInviteCode() {
  let body = '';
  for (let i = 0; i < 8; i++) body += ALPHABET[randomInt(ALPHABET.length)];
  return `DUA-${body.slice(0, 4)}-${body.slice(4)}`;
}

/** The 8 code characters, uppercased, without the DUA- prefix, spaces or dashes; null if malformed. */
export function normalizeInviteCode(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  let code = value.toUpperCase().replace(/[\s-]/g, '');
  if (code.length === 11 && code.startsWith('DUA')) code = code.slice(3);
  return /^[A-HJKMNP-Z2-9]{8}$/.test(code) ? code : null;
}

export const inviteHash = code => createHash('sha256').update('dua-invite:' + code).digest('hex');

export async function storeCall(store, path, { method = 'GET', body, prefer, fetcher = store.fetcher || fetch, signal } = {}) {
  const response = await fetcher(store.url + path, {
    method, redirect: 'error', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
    headers: { apikey: store.key, Authorization: 'Bearer ' + store.key, 'Content-Type': 'application/json', ...(prefer ? { Prefer: prefer } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  let data = null;
  const text = await response.text();
  if (text.length > 1024 * 1024) throw Error('Response too large');
  try { data = text ? JSON.parse(text) : null; } catch {}
  return { response, data };
}

/** True only when this verified user id has a dua_members row. */
export async function isInvitedMember(store, userId, { fetcher, signal } = {}) {
  if (!store || typeof userId !== 'string' || !UUID.test(userId)) return false;
  try {
    const { response, data } = await storeCall(store, `/rest/v1/dua_members?select=user_id&user_id=eq.${userId.toLowerCase()}&limit=1`, { fetcher, signal });
    return response.ok && Array.isArray(data) && data.length === 1 && String(data[0]?.user_id).toLowerCase() === userId.toLowerCase();
  } catch { return false; }
}

/** True when an invited member already uses this email (lets password reset and login pre-checks pass). */
export async function isMemberEmail(store, email, { fetcher, signal } = {}) {
  if (!store || typeof email !== 'string' || !email) return false;
  try {
    const { response, data } = await storeCall(store, `/rest/v1/dua_members?select=user_id&email=eq.${encodeURIComponent(email.toLowerCase())}&limit=1`, { fetcher, signal });
    return response.ok && Array.isArray(data) && data.length === 1;
  } catch { return false; }
}

/** True when the code is unused, unrevoked and unexpired. Checked before a sign-up creates an account. */
export async function inviteUsable(store, code, { fetcher, signal } = {}) {
  if (!store || !code) return false;
  try {
    const now = encodeURIComponent(new Date().toISOString());
    const { response, data } = await storeCall(store, `/rest/v1/dua_invites?select=id&code_hash=eq.${inviteHash(code)}&used_at=is.null&revoked_at=is.null&expires_at=gt.${now}&limit=1`, { fetcher, signal });
    return response.ok && Array.isArray(data) && data.length === 1;
  } catch { return false; }
}

export const REDEEM_ERRORS = {
  invalid: 'This invite code is wrong, used or expired. Ask the owner for a new one.',
  full: `The friend circle is full (${MAX_MEMBERS} members).`,
  unavailable: 'Invites are not available right now. Retry later.'
};

/** Uses the code for this verified user: { ok: true } or { ok: false, reason }. */
export async function redeemInvite(store, code, user, { fetcher, signal } = {}) {
  if (!store) return { ok: false, reason: 'unavailable' };
  if (!code || !user || !UUID.test(String(user.id)) || typeof user.email !== 'string' || !user.email) return { ok: false, reason: 'invalid' };
  try {
    const { response, data } = await storeCall(store, '/rest/v1/rpc/dua_redeem_invite', {
      method: 'POST', fetcher, signal,
      body: { p_code_hash: inviteHash(code), p_user: user.id, p_email: user.email.toLowerCase(), p_limit: MAX_MEMBERS }
    });
    if (!response.ok || !data || typeof data.ok !== 'boolean') return { ok: false, reason: 'unavailable' };
    return data.ok ? { ok: true } : { ok: false, reason: data.reason === 'full' ? 'full' : 'invalid' };
  } catch { return { ok: false, reason: 'unavailable' }; }
}
