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
// Phase 2 (migration 202701030001_dua_computer_reads.sql): Dua AI reads inside a shared folder. Read only.
//   POST   /api/computers/:id/files    owner  -> { computer, folder, path, entries | text }
//          body { action: 'list' | 'read', folder: NAME, path: 'relative/path' }; waits up to READ_WAIT_MS
//   POST   /api/computers/reads/next   helper -> { reads: [{ id, kind, folder, path }] }  (Bearer duapc_ token)
//   POST   /api/computers/reads/:id    helper -> { saved: true }      (body { result } or { error })
// A read row lives only while Dua AI waits: it is deleted as soon as the answer is returned (or the wait
// ends), and rows older than READ_KEEP_MINUTES are deleted on the next owner request.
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
/** How long Dua AI waits for the helper. The helper asks for new reads every few seconds. */
export const READ_WAIT_MS = 20_000;
const READ_POLL_MS = 700;
/** A queued read older than this is not handed to the helper: nobody is waiting for it any more. */
const READ_PICKUP_SECONDS = 60;
export const READ_KEEP_MINUTES = 10;
export const MAX_ENTRIES = 200;
export const MAX_TEXT = 200_000;
const MAX_RESULT_BODY = 1024 * 1024;
const MAX_PATH = 1000;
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

/**
 * A path inside a shared folder, as 'a/b/c.txt' with forward slashes, or null. Never absolute, never a
 * drive, never '..'. '' is the folder itself. The helper checks again on the computer (realpath inside
 * the shared folder), so this is the first of two checks.
 */
export function cleanPath(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || value.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(value)) return null;
  const text = value.replace(/\\/g, '/').trim();
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null;
  const parts = text.split('/').filter(part => part && part !== '.');
  if (parts.some(part => part === '..' || part.length > 255)) return null;
  return parts.join('/');
}

/** The helper's answer, shaped and capped for its kind, or null when it does not fit. */
export function cleanResult(kind, value) {
  if (!isObject(value)) return null;
  if (kind === 'list') {
    if (!Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES) return null;
    const entries = [];
    for (const entry of value.entries) {
      if (!isObject(entry)) return null;
      const name = cleanLabel(entry.name, 255);
      const type = entry.type === 'folder' ? 'folder' : entry.type === 'file' ? 'file' : null;
      if (!name || !type) return null;
      const size = Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : null;
      entries.push(type === 'file' && size !== null ? { name, type, size } : { name, type });
    }
    return { entries, truncated: value.truncated === true };
  }
  if (kind === 'read') {
    if (typeof value.text !== 'string' || value.text.length > MAX_TEXT) return null;
    const size = Number.isSafeInteger(value.size) && value.size >= 0 ? value.size : value.text.length;
    return { text: value.text, size, truncated: value.truncated === true };
  }
  return null;
}

const cleanError = value => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : '') || 'The computer could not do that.';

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

async function readBody(request, limit = MAX_BODY) {
  try { return { data: await readJsonLimited(request, limit) }; }
  catch (error) { return { response: reply({ error: error.status === 413 ? 'This request is too large.' : 'Invalid request.' }, error.status || 400) }; }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const COLUMNS = 'id,name,platform,folders,paired_at,last_seen_at';

export async function handleComputers(request, { env = process.env, fetcher = fetch } = {}) {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean); // ['api', 'computers', action|id?]
  if (parts[0] !== 'api' || parts[1] !== 'computers' || parts.length > 4) return reply({ error: 'Not found.' }, 404);
  const action = parts[2];
  if (parts.length === 4 && action !== 'reads' && parts[3] !== 'files') return reply({ error: 'Not found.' }, 404);
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  const call = (path, options = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...options });

  // Helper routes: no user session, so they are checked before resolveOwner.
  if (action === 'pair' || action === 'heartbeat') {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    if (!store) return reply({ error: 'Computers need SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
    return action === 'pair' ? pair(request, call) : heartbeat(request, call);
  }
  if (action === 'reads') {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    if (!store) return reply({ error: 'Computers need SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
    if (parts[3] === 'next') return nextReads(request, call);
    if (parts.length === 4 && UUID.test(parts[3])) return saveRead(request, call, parts[3].toLowerCase());
    return reply({ error: 'Not found.' }, 404);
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

  if (parts[3] === 'files') {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    if (!UUID.test(action)) return reply({ error: 'Choose a valid computer.' }, 400);
    return readFiles(request, call, ownerId, action.toLowerCase());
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

/** The linked computer this helper token belongs to ({ id, owner_id }), or a 401/502 reply. */
async function computerForToken(request, call) {
  const header = request.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!TOKEN.test(token)) return { response: reply({ error: 'This computer is not linked. Pair it again.' }, 401) };
  const { response, data } = await call(`/rest/v1/dua_computers?select=id,owner_id&token_hash=eq.${tokenHash(token)}&limit=1`);
  if (!response.ok || !Array.isArray(data)) return { response: failed() };
  if (!data.length) return { response: reply({ error: 'This computer is not linked. Pair it again.' }, 401) };
  return { computer: data[0] };
}

const wait = (ms, signal) => new Promise(done => {
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true });
});

/**
 * Owner: list a shared folder or read one text file in it, on one linked computer that is on.
 * Queues one dua_computer_reads row, waits for the helper's answer and deletes the row again.
 */
async function readFiles(request, call, ownerId, computerId) {
  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data)) return reply({ error: 'Invalid request.' }, 400);
  const kind = data.action === 'list' ? 'list' : data.action === 'read' ? 'read' : null;
  if (!kind) return reply({ error: 'Action must be list or read.' }, 400);
  const folder = cleanLabel(data.folder, 100);
  if (!folder) return reply({ error: 'Name one shared folder (its name, not a path).' }, 400);
  const path = cleanPath(data.path);
  if (path === null) return reply({ error: 'Give a path inside the shared folder, like notes/plan.txt (no .. and no drive).' }, 400);
  if (kind === 'read' && !path) return reply({ error: 'Name the file to read inside the folder.' }, 400);

  const found = await call(`/rest/v1/dua_computers?select=${COLUMNS}&id=eq.${computerId}&owner_id=eq.${ownerId}&token_hash=not.is.null&limit=1`);
  if (!found.response.ok || !Array.isArray(found.data)) return failed();
  if (!found.data.length) return reply({ error: 'Computer not found.' }, 404);
  const computer = presentComputer(found.data[0]);
  const label = { id: computer.id, name: computer.name };
  if (!computer.online) {
    return reply({ error: `${computer.name || 'This computer'} is off. Start the Dua helper on it (node dua-helper.mjs run).`, offline: true, computer: label }, 409);
  }
  if (!computer.folders.includes(folder)) {
    return reply({ error: `"${folder}" is not shared from ${computer.name || 'this computer'}.`, folders: computer.folders, computer: label }, 404);
  }

  const old = new Date(Date.now() - READ_KEEP_MINUTES * 60000).toISOString();
  await call(`/rest/v1/dua_computer_reads?owner_id=eq.${ownerId}&created_at=lt.${encodeURIComponent(old)}`, { method: 'DELETE' });
  const queued = await call('/rest/v1/dua_computer_reads', {
    method: 'POST', prefer: 'return=representation',
    body: { owner_id: ownerId, computer_id: computer.id, kind, folder, path },
  });
  const id = Array.isArray(queued.data) ? queued.data[0]?.id : null;
  if (!queued.response.ok || !UUID.test(String(id || ''))) return failed();

  try {
    const deadline = Date.now() + READ_WAIT_MS;
    while (Date.now() < deadline && !request.signal?.aborted) {
      await wait(READ_POLL_MS, request.signal);
      const { response, data: rows } = await call(`/rest/v1/dua_computer_reads?select=status,result,error&id=eq.${id}&owner_id=eq.${ownerId}`);
      if (!response.ok || !Array.isArray(rows)) return failed();
      const row = rows[0];
      if (!row) return failed();
      if (row.status === 'failed') return reply({ error: cleanError(row.error), computer: label, folder, path }, 422);
      if (row.status === 'done') {
        let result = null;
        try { result = cleanResult(kind, JSON.parse(row.result)); } catch { result = null; }
        if (!result) return failed();
        return reply({ computer: label, folder, path, ...result });
      }
    }
    return reply({ error: `${computer.name || 'The computer'} did not answer in ${READ_WAIT_MS / 1000} seconds. Check that the Dua helper is running.`, computer: label }, 504);
  } finally {
    await call(`/rest/v1/dua_computer_reads?id=eq.${id}&owner_id=eq.${ownerId}`, { method: 'DELETE' }).catch(() => {});
  }
}

/** Helper: hands over this computer's waiting reads (each once) and marks them sent. */
async function nextReads(request, call) {
  const { computer, response: refused } = await computerForToken(request, call);
  if (refused) return refused;
  const since = new Date(Date.now() - READ_PICKUP_SECONDS * 1000).toISOString();
  const { response, data } = await call(
    `/rest/v1/dua_computer_reads?select=id,kind,folder,path&computer_id=eq.${computer.id}&status=eq.queued&created_at=gt.${encodeURIComponent(since)}`,
    { method: 'PATCH', prefer: 'return=representation', body: { status: 'sent' } });
  if (!response.ok || !Array.isArray(data)) return failed();
  return reply({ reads: data.map(row => ({ id: row.id, kind: row.kind, folder: row.folder, path: row.path || '' })) });
}

/** Helper: stores the answer to one read it was handed (status sent), as done or failed. */
async function saveRead(request, call, id) {
  const { computer, response: refused } = await computerForToken(request, call);
  if (refused) return refused;
  const { data, response: invalid } = await readBody(request, MAX_RESULT_BODY);
  if (invalid) return invalid;
  if (!isObject(data)) return reply({ error: 'Invalid request.' }, 400);
  const found = await call(`/rest/v1/dua_computer_reads?select=kind&id=eq.${id}&computer_id=eq.${computer.id}&status=eq.sent`);
  if (!found.response.ok || !Array.isArray(found.data)) return failed();
  if (!found.data.length) return reply({ error: 'Nobody is waiting for this read any more.' }, 404);
  let body;
  if (data.error !== undefined) {
    body = { status: 'failed', error: cleanError(data.error), done_at: new Date().toISOString() };
  } else {
    const result = cleanResult(found.data[0].kind, data.result);
    if (!result) return reply({ error: 'This answer does not fit the read.' }, 400);
    body = { status: 'done', result: JSON.stringify(result), done_at: new Date().toISOString() };
  }
  const { response, data: rows } = await call(`/rest/v1/dua_computer_reads?id=eq.${id}&computer_id=eq.${computer.id}&status=eq.sent`,
    { method: 'PATCH', prefer: 'return=representation', body });
  if (!response.ok || !Array.isArray(rows)) return failed();
  if (!rows.length) return reply({ error: 'Nobody is waiting for this read any more.' }, 404);
  return reply({ saved: true });
}
