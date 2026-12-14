// Computers Phase 1 (migration 202612270001_dua_computers.sql): the owner links a computer to Dua
// with a one-time pair code; the Dua helper on that computer then reports that it is on and the
// names of the folders the owner shared. No file contents, paths or commands pass through here.
//
//   GET    /api/computers            owner  -> { computers: [computer], checkedAt }
//   POST   /api/computers/pair-code  owner  -> 201 { code, expiresAt }   (code shown once, only its hash stored)
//   DELETE /api/computers/:id        owner  -> { removed: true, id }      (its token stops working)
//   POST   /api/computers/pair       helper -> 201 { computer, token }    (body { code, name, platform }; token shown once)
//   POST   /api/computers/heartbeat  helper -> { computer }               (Bearer duapc_ token; body { folders })
//
// AUTH: owner routes go through resolveOwner (no friends) and then isAiOwner, the same check behind
// ai_access: Dua AI is 100% owner-only (AGENTS.md 4.8). Helper routes never take a user session: pair
// needs a live code the owner created, heartbeat needs a token whose hash is stored. dua_computers is
// service_role only, so every database call here uses SUPABASE_SERVICE_ROLE_KEY and always filters by
// the verified owner id or by a hash.
import { createHash, randomBytes } from 'node:crypto';
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { isAiOwner } from './account.mjs';
import { memberStore, newInviteCode, normalizeInviteCode, storeCall } from './members.mjs';

export const PAIR_MINUTES = 10;
export const MAX_COMPUTERS = 10;
export const MAX_FOLDERS = 20;
/** A computer counts as on when its last heartbeat is newer than this. The helper beats every 60 s. */
export const ONLINE_SECONDS = 150;
const MAX_BODY = 8 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN = /^duapc_[A-Za-z0-9_-]{43}$/;
const PLATFORMS = new Set(['windows', 'macos', 'linux']);
// Control characters and path separators: a name is a label, never a path.
const BAD_TEXT = /[\u0000-\u001f\u007f/\\]/;

const reply = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const failed = () => reply({ error: 'Computers storage is temporarily unavailable. Retry.' }, 502);

export const pairCodeHash = code => createHash('sha256').update('dua-computer-pair:' + code).digest('hex');
export const tokenHash = token => createHash('sha256').update('dua-computer-token:' + token).digest('hex');
export const newComputerToken = () => 'duapc_' + randomBytes(32).toString('base64url');

/** A trimmed label of 1..max characters with no control characters or slashes, or null. */
export function cleanLabel(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= max && !BAD_TEXT.test(text) ? text : null;
}

/** Folder names (not paths) as a deduplicated list, or null when any entry is invalid. */
export function cleanFolders(value) {
  if (!Array.isArray(value) || value.length > MAX_FOLDERS) return null;
  const names = [];
  for (const entry of value) {
    const name = cleanLabel(entry, 100);
    if (!name) return null;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export function presentComputer(row, now = Date.now()) {
  const seen = row.last_seen_at ? Date.parse(row.last_seen_at) : NaN;
  const folders = Array.isArray(row.folders) ? row.folders : [];
  return {
    id: row.id,
    name: row.name || '',
    platform: row.platform || '',
    online: Number.isFinite(seen) && now - seen <= ONLINE_SECONDS * 1000,
    folders,
    folderCount: folders.length,
    lastSeenAt: row.last_seen_at || null,
    pairedAt: row.paired_at || null,
  };
}

async function readBody(request) {
  try { return { data: await readJsonLimited(request, MAX_BODY) }; }
  catch (error) { return { response: reply({ error: error.status === 413 ? 'This request is too large.' : 'Invalid request.' }, error.status || 400) }; }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const COLUMNS = 'id,name,platform,folders,paired_at,last_seen_at';

export async function handleComputers(request, { env = process.env, fetcher = fetch } = {}) {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean); // ['api', 'computers', action|id?]
  if (parts[0] !== 'api' || parts[1] !== 'computers' || parts.length > 3) return reply({ error: 'Not found.' }, 404);
  const action = parts[2];
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  const call = (path, options = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...options });

  // Helper routes: no user session, so they are checked before resolveOwner.
  if (action === 'pair' || action === 'heartbeat') {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    if (!store) return reply({ error: 'Computers need SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
    return action === 'pair' ? pair(request, call) : heartbeat(request, call);
  }

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: 'Computers' });
  } catch (error) {
    return reply({ error: error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.' }, error.status || 503);
  }
  if (!isAiOwner(owner.user, env)) return reply({ error: 'Computers are only for the owner account.' }, 403);
  if (!store) return reply({ error: 'Computers need SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
  const ownerId = String(owner.user.id).toLowerCase();
  if (!UUID.test(ownerId)) return reply({ error: 'Account verification is unavailable. Retry.' }, 503);

  if (!action) {
    if (request.method !== 'GET') return reply({ error: 'Method not allowed.' }, 405);
    const { response, data } = await call(`/rest/v1/dua_computers?select=${COLUMNS}&owner_id=eq.${ownerId}&token_hash=not.is.null&order=paired_at.asc&limit=${MAX_COMPUTERS}`);
    if (!response.ok || !Array.isArray(data)) return failed();
    const now = Date.now();
    return reply({ computers: data.map(row => presentComputer(row, now)), checkedAt: new Date(now).toISOString() });
  }

  if (action === 'pair-code') {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    // One live code at a time: earlier unpaired codes of this owner are dropped first.
    const cleared = await call(`/rest/v1/dua_computers?owner_id=eq.${ownerId}&token_hash=is.null`, { method: 'DELETE' });
    if (!cleared.response.ok) return failed();
    const paired = await call(`/rest/v1/dua_computers?select=id&owner_id=eq.${ownerId}&token_hash=not.is.null&limit=${MAX_COMPUTERS}`);
    if (!paired.response.ok || !Array.isArray(paired.data)) return failed();
    if (paired.data.length >= MAX_COMPUTERS) {
      return reply({ error: `Dua can link ${MAX_COMPUTERS} computers. Remove one first.` }, 409);
    }
    const code = newInviteCode();
    const expiresAt = new Date(Date.now() + PAIR_MINUTES * 60000).toISOString();
    const { response, data } = await call('/rest/v1/dua_computers', {
      method: 'POST', prefer: 'return=representation',
      body: { owner_id: ownerId, pair_code_hash: pairCodeHash(normalizeInviteCode(code)), pair_expires_at: expiresAt },
    });
    if (!response.ok || !Array.isArray(data) || !data[0]?.id) return failed();
    return reply({ code, expiresAt }, 201);
  }

  if (request.method !== 'DELETE') return reply({ error: 'Method not allowed.' }, 405);
  if (!UUID.test(action)) return reply({ error: 'Choose a valid computer.' }, 400);
  const id = action.toLowerCase();
  const { response, data } = await call(`/rest/v1/dua_computers?id=eq.${id}&owner_id=eq.${ownerId}&token_hash=not.is.null`,
    { method: 'DELETE', prefer: 'return=representation' });
  if (!response.ok || !Array.isArray(data)) return failed();
  if (!data.length) return reply({ error: 'Computer not found.' }, 404);
  return reply({ removed: true, id });
}

async function pair(request, call) {
  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data)) return reply({ error: 'Invalid request.' }, 400);
  const code = normalizeInviteCode(data.code);
  if (!code) return reply({ error: 'That code is not valid. Make a new one in the app.' }, 400);
  const name = cleanLabel(data.name, 80);
  if (!name) return reply({ error: 'Give this computer a name of up to 80 characters.' }, 400);
  const platform = typeof data.platform === 'string' ? data.platform.trim().toLowerCase() : '';
  if (!PLATFORMS.has(platform)) return reply({ error: 'Platform must be windows, macos or linux.' }, 400);

  const token = newComputerToken();
  const now = new Date().toISOString();
  // One PATCH: only an unpaired, unexpired row with this code matches, so a code pairs one computer.
  const { response, data: rows } = await call(
    `/rest/v1/dua_computers?pair_code_hash=eq.${pairCodeHash(code)}&token_hash=is.null&pair_expires_at=gt.${encodeURIComponent(now)}`,
    { method: 'PATCH', prefer: 'return=representation',
      body: { token_hash: tokenHash(token), paired_at: now, last_seen_at: now, name, platform, pair_code_hash: null, pair_expires_at: null } });
  if (!response.ok || !Array.isArray(rows)) return failed();
  if (!rows.length) return reply({ error: 'That code is used or expired. Make a new one in the app.' }, 403);
  return reply({ computer: { id: rows[0].id, name: rows[0].name, platform: rows[0].platform }, token }, 201);
}

async function heartbeat(request, call) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!TOKEN.test(token)) return reply({ error: 'This computer is not linked. Pair it again.' }, 401);
  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data)) return reply({ error: 'Invalid request.' }, 400);
  const folders = cleanFolders(data.folders ?? []);
  if (!folders) return reply({ error: `Send up to ${MAX_FOLDERS} folder names (not paths), each up to 100 characters.` }, 400);
  const { response, data: rows } = await call(`/rest/v1/dua_computers?token_hash=eq.${tokenHash(token)}&select=${COLUMNS}`, {
    method: 'PATCH', prefer: 'return=representation', body: { last_seen_at: new Date().toISOString(), folders },
  });
  if (!response.ok || !Array.isArray(rows)) return failed();
  if (!rows.length) return reply({ error: 'This computer is not linked. Pair it again.' }, 401);
  return reply({ computer: presentComputer(rows[0]) });
}
