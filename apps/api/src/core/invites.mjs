// Owner-only friend circle management: create and revoke invite codes, list and remove members.
//   GET    /api/invites              -> { invites, members, limit }
//   POST   /api/invites              -> 201 { code, invite }   (the code is shown once, never stored)
//   DELETE /api/invites/:id          -> revoke an unused invite
//   DELETE /api/members/:userId      -> remove a friend (their own data is not deleted)
// A friend redeems a code through /api/account/* (inviteCode in the sign-up or sign-in body).
import { resolveOwner, StorageError } from './storage.mjs';
import { friendEmails, metadataAvatar, metadataName, metadataProfileExtras, ownerEmail } from './account.mjs';
import { INVITE_DAYS, MAX_MEMBERS, inviteHash, memberStore, newInviteCode, normalizeInviteCode, storeCall } from './members.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (value, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const failed = () => reply({ error: 'Invites storage is temporarily unavailable. Retry.' }, 502);

function inviteStatus(row, now) {
  if (row.used_at) return 'used';
  if (row.revoked_at) return 'revoked';
  return Date.parse(row.expires_at) > now ? 'active' : 'expired';
}

/** Detach remaining members and shared artifacts from conversations owned by a removed friend (keeps their own rows). */
async function detachOwnedShares(call, userId) {
  let cursor = '';
  for (let page = 0; page < 1000; page++) {
    const filter = cursor ? `&id=gt.${cursor}` : '';
    const { response, data } = await call(`/rest/v1/dua_conversations?select=id&owner_id=eq.${userId}${filter}&order=id.asc&limit=100`);
    if (response.status === 404) return true;
    if (!response.ok || !Array.isArray(data)) return false;
    const ids = data.map(row => String(row?.id || '').toLowerCase()).filter(cid => UUID.test(cid));
    if (ids.length) {
      const list = ids.join(',');
      const members = await call(`/rest/v1/dua_conversation_members?conversation_id=in.(${list})`, { method: 'DELETE' });
      if (!members.response.ok) return false;
      const shares = await call(`/rest/v1/dua_artifact_shares?conversation_id=in.(${list})`, { method: 'DELETE' });
      if (!shares.response.ok && shares.response.status !== 404) return false;
    }
    if (data.length < 100 || !ids.length) return true;
    cursor = ids[ids.length - 1];
  }
  return true;
}

export async function handleInvites(request, { env = process.env, fetcher = fetch } = {}) {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean); // ['api', 'invites'|'members', id?]
  if (parts[0] !== 'api' || !['invites', 'members'].includes(parts[1]) || parts.length > 3) return reply({ error: 'Not found.' }, 404);
  try {
    await resolveOwner(request, { env, fetcher, feature: 'invites' });
  } catch (error) {
    return reply({ error: error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.' }, error.status || 503);
  }
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  if (!store) return reply({ error: 'Invites need SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
  const call = (path, options = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...options });
  const id = parts[2];

  if (parts[1] === 'members') {
    if (request.method !== 'DELETE' || !id) return reply({ error: 'Method not allowed.' }, 405);
    if (!UUID.test(id)) return reply({ error: 'Choose a valid member.' }, 400);
    const targetId = id.toLowerCase();
    // Remove from dua_members first so an unknown ID (or the owner's own ID) returns 404 without touching groups.
    const { response, data } = await call(`/rest/v1/dua_members?user_id=eq.${targetId}`, { method: 'DELETE', prefer: 'return=representation' });
    if (!response.ok) return failed();
    if (!Array.isArray(data) || !data.length) return reply({ error: 'Member not found.' }, 404);
    // Leaving the circle also leaves every shared group and detaches members/shares from groups they owned,
    // so neither side stays linked to a removed friend's conversations (their own data is not deleted).
    const groups = await call(`/rest/v1/dua_conversation_members?user_id=eq.${targetId}`, { method: 'DELETE' });
    if (!groups.response.ok) return failed();
    if (!(await detachOwnedShares(call, targetId))) return failed();
    return reply({ removed: true, userId: targetId });
  }

  if (id) {
    if (request.method !== 'DELETE') return reply({ error: 'Method not allowed.' }, 405);
    if (!UUID.test(id)) return reply({ error: 'Choose a valid invite.' }, 400);
    const { response, data } = await call(`/rest/v1/dua_invites?id=eq.${id.toLowerCase()}&used_at=is.null&revoked_at=is.null`,
      { method: 'PATCH', body: { revoked_at: new Date().toISOString() }, prefer: 'return=representation' });
    if (!response.ok) return failed();
    if (!Array.isArray(data) || !data.length) return reply({ error: 'Invite not found or already used.' }, 404);
    return reply({ revoked: true, id: id.toLowerCase() });
  }

  if (request.method === 'GET') {
    const [invites, members] = await Promise.all([
      call('/rest/v1/dua_invites?select=id,created_at,expires_at,used_at,revoked_at&order=created_at.desc&limit=100'),
      call(`/rest/v1/dua_members?select=user_id,email,joined_at&order=joined_at.asc&limit=${MAX_MEMBERS}`)
    ]);
    if (!invites.response.ok || !members.response.ok || !Array.isArray(invites.data) || !Array.isArray(members.data)) return failed();
    const now = Date.now();
    return reply({
      limit: MAX_MEMBERS,
      invites: invites.data.map(row => ({ id: row.id, createdAt: row.created_at, expiresAt: row.expires_at, status: inviteStatus(row, now) })),
      members: members.data.map(row => ({ userId: row.user_id, email: row.email, joinedAt: row.joined_at }))
    });
  }

  if (request.method === 'POST') {
    const now = new Date();
    const [members, active] = await Promise.all([
      call('/rest/v1/dua_members?select=user_id', { prefer: 'count=exact' }),
      call(`/rest/v1/dua_invites?select=id&used_at=is.null&revoked_at=is.null&expires_at=gt.${encodeURIComponent(now.toISOString())}`)
    ]);
    if (!members.response.ok || !active.response.ok || !Array.isArray(members.data) || !Array.isArray(active.data)) return failed();
    if (members.data.length + active.data.length >= MAX_MEMBERS) {
      return reply({ error: `The friend circle can hold ${MAX_MEMBERS} friends. Remove a member or revoke an unused invite first.` }, 409);
    }
    const code = newInviteCode();
    const expiresAt = new Date(now.getTime() + INVITE_DAYS * 86400000).toISOString();
    const { response, data } = await call('/rest/v1/dua_invites', {
      method: 'POST', body: { code_hash: inviteHash(normalizeInviteCode(code)), expires_at: expiresAt }, prefer: 'return=representation'
    });
    if (!response.ok || !Array.isArray(data) || !data[0]?.id) return failed();
    return reply({ code, invite: { id: data[0].id, createdAt: data[0].created_at, expiresAt: data[0].expires_at, status: 'active' } }, 201);
  }
  return reply({ error: 'Method not allowed.' }, 405);
}

const ADMIN_PAGE = 200;
const ADMIN_PAGES = 10;

/**
 * GET /api/profiles -> { profiles: [{ userId, displayName, avatarUrl, role }] }
 * The friend circle directory: the owner, DUA_FRIEND_EMAILS friends and invited members, with the
 * name and photo from their Supabase user metadata. Owner and friends may read it; emails are never
 * returned, and accounts outside the circle are never listed.
 */
export async function handleProfiles(request, { env = process.env, fetcher = fetch } = {}) {
  if (request.method !== 'GET') return reply({ error: 'Method not allowed.' }, 405);
  try {
    await resolveOwner(request, { env, fetcher, feature: 'the friend circle', allowFriends: true });
  } catch (error) {
    return reply({ error: error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.' }, error.status || 503);
  }
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  if (!store) return reply({ error: 'The friend circle needs SUPABASE_SERVICE_ROLE_KEY on the server.' }, 503);
  const profiles = await loadCircleProfiles(store, env, { fetcher, signal: request.signal });
  if (!profiles) return failed();
  profiles.sort((a, b) => (a.role === b.role ? a.displayName.localeCompare(b.displayName) : a.role === 'owner' ? -1 : 1));
  return reply({ profiles });
}

/**
 * The friend circle with names and photos: the owner, DUA_FRIEND_EMAILS friends and dua_members,
 * read with the service key from Supabase Auth. Null when the store cannot be read.
 */
export async function loadCircleProfiles(store, env, { fetcher, signal } = {}) {
  const call = (path) => storeCall(store, path, { fetcher, signal });
  const owner = ownerEmail(env.DUA_ALLOWED_EMAIL);
  const listed = friendEmails(env.DUA_FRIEND_EMAILS, owner || '');
  const members = await call(`/rest/v1/dua_members?select=user_id&limit=${MAX_MEMBERS}`);
  if (!members.response.ok || !Array.isArray(members.data)) return null;
  const memberIds = new Set(members.data.map(row => String(row.user_id).toLowerCase()));
  const profiles = [];
  for (let page = 1; page <= ADMIN_PAGES; page++) {
    const { response, data } = await call(`/auth/v1/admin/users?page=${page}&per_page=${ADMIN_PAGE}`);
    const users = Array.isArray(data?.users) ? data.users : null;
    if (!response.ok || !users) return null;
    for (const user of users) {
      if (typeof user?.id !== 'string' || !UUID.test(user.id)) continue;
      const email = String(user.email || '').toLowerCase();
      const role = owner && email === owner ? 'owner'
        : memberIds.has(user.id.toLowerCase()) || listed.has(email) ? 'friend' : null;
      if (!role) continue;
      const extras = metadataProfileExtras(user.user_metadata);
      profiles.push({
        userId: user.id.toLowerCase(),
        displayName: metadataName(user.user_metadata),
        avatarUrl: metadataAvatar(user.user_metadata),
        role,
        ...(extras.about ? { about: extras.about } : {}),
        ...(extras.username ? { username: extras.username } : {}),
      });
    }
    if (users.length < ADMIN_PAGE) break;
  }
  return profiles;
}
