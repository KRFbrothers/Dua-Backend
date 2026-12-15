// Conversations and messages: the owner's relational chat history (dua_conversations, dua_messages).
//
// AUTH: every request goes through resolveOwner, which verifies the Supabase access token and
// admits the owner and friend circle members. Reads and message writes use the USER's token with
// the anon key, so row level security decides every row (docs/MASTER_PLAN.md, owner decision 1).
// Shared groups (migration 202612020001): RLS lets a member read a conversation and its messages and
// post a 'user' message. Adding and removing members is the one write that uses the service key,
// and only after this handler checked the caller owns the group (or is leaving it) and the person is
// in the friend circle. Owner-only actions (pin, delete, agents) keep the explicit owner filter.
//
// DMs (migration 202612030001) are two-person groups on the same tables: kind 'dm', the pair in
// dm_user_a/dm_user_b, the starter as owner and the other person as the one member. A token cannot
// create a DM row (restrictive insert policy), so POST /dms creates it with the service key after
// checking the other person is in the friend circle. One DM per pair; asking again returns it.
//
// Messages are only read here. PR D saves them from /api/chat; an insert trigger keeps each
// conversation's last_message_at and last_message_preview current.
//
//   GET    /api/conversations?q=&kind=&limit=&offset=   -> { conversations, limit, offset, hasMore }
//   POST   /api/conversations  { id?, title?, agentId? } -> 201 { conversation }
//   POST   /api/conversations/dms  { userId }            -> 201 or 200 { conversation }  (friend circle)
//   GET    /api/conversations/:id/messages?limit=&before= -> { messages, hasMore }
//   POST   /api/conversations/:id/messages  { content }  -> 201 { message }    (owner and members)
//   DELETE /api/conversations/:id/messages/:msgId        -> 204                (owner only)
//   PUT    /api/conversations/:id/messages/:msgId/pin { pinned } -> { message }  (owner only)
//   GET    /api/conversations/:id/pins                   -> { messages }         (owner and members)
//   GET    /api/conversations/:id/members                 -> { ownerId, members } (owner and members)
//   POST   /api/conversations/:id/members  { userId }     -> 201 { member }     (group owner only)
//   DELETE /api/conversations/:id/members/:userId         -> 204 (owner removes, a member leaves)
//   PUT    /api/conversations/:id/pin  { pinned }        -> { conversation }
//   DELETE /api/conversations/:id                        -> 204
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { loadPrivacySafeMemories, formatMemories, triggerMemoryAutoExtraction } from './artifacts-memories.mjs';
import { triggerArtifactAutoSave } from './artifact-autosave.mjs';
import { OFFICIAL_AGENT_ID, OFFICIAL_AGENT_NAME, OFFICIAL_AGENTS, duaAiOwnerId, isTeamAgentId, loadTeamAgents } from './agents-skills.mjs';
import { memberStore, storeCall } from './members.mjs';
import { loadCircleProfiles } from './invites.mjs';
import { notifyCircleRecipients } from './notifications.mjs';

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_BODY = 16 * 1024;
const MAX_QUERY = 100;
const LIST = { default: 50, max: 100, maxOffset: 10000 };
const MESSAGES = { default: 200, max: 500 };
export const CONVERSATION_COLUMNS = 'id,owner_id,agent_id,title,pinned,last_message_preview,last_message_at,created_at,kind,dm_user_a,dm_user_b';
const MESSAGE_COLUMNS = 'id,conversation_id,agent_id,role,content,model,token_count,usage,created_at,sender_id';
const MAX_GROUP_MESSAGE = 4000;
/** Members a group can have besides its owner: 20 people in a group, the owner included. */
export const MAX_GROUP_MEMBERS = 19;
const DM_TITLE = 'Direct message';
const KINDS = ['chat', 'dm'];
const FEATURE = 'Conversations';

/** For a DM, the other person of the pair; null for every other conversation. */
const dmPeer = (row, me) => {
  if (row.kind !== 'dm') return null;
  const self = String(me).toLowerCase();
  const a = String(row.dm_user_a || '').toLowerCase();
  const b = String(row.dm_user_b || '').toLowerCase();
  return self === a ? b || null : self === b ? a || null : null;
};
export const presentConversation = (row, me) => ({
  id: row.id,
  // 'dm' for a two-person DM, 'chat' for private chats and groups.
  kind: row.kind === 'dm' ? 'dm' : 'chat',
  peerId: dmPeer(row, me),
  ownerId: row.owner_id ?? null,
  // false for a group someone else shared with this account.
  mine: !row.owner_id || String(row.owner_id).toLowerCase() === String(me).toLowerCase(),
  agentId: row.agent_id,
  title: row.title,
  pinned: row.pinned === true,
  lastMessagePreview: row.last_message_preview || '',
  lastMessageAt: row.last_message_at,
  createdAt: row.created_at,
});
const presentMessage = row => ({
  id: row.id,
  conversationId: row.conversation_id,
  agentId: row.agent_id ?? null,
  role: row.role,
  content: row.content,
  model: row.model ?? null,
  tokenCount: row.token_count ?? null,
  usage: row.usage ?? null,
  createdAt: row.created_at,
  // Who wrote it; null on messages saved before shared groups (shown as the conversation owner).
  senderId: row.sender_id ?? null,
});
const presentPinnedMessage = row => ({
  ...presentMessage(row),
  pinned: row.pinned === true,
  pinnedAt: row.pinned_at ?? null,
});

/** Whole-number query parameter within [min, max]; the fallback when absent; null when invalid. */
function integerParam(params, name, fallback, min, max) {
  const raw = params.get(name);
  if (raw === null || raw === '') return fallback;
  if (!/^\d{1,6}$/.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

/**
 * Title search text for PostgREST `ilike`. `*` is PostgREST's wildcard and is removed; `\`, `%` and
 * `_` are escaped so the owner's text is matched literally. Returns '' for no filter, null when invalid.
 */
export function searchPattern(raw) {
  if (raw === null) return '';
  const text = raw.trim();
  if (text.length > MAX_QUERY) return null;
  const literal = text.replace(/\*/g, '').replace(/[\\%_]/g, match => '\\' + match);
  return literal ? `*${literal}*` : '';
}

/** Maps an upstream Supabase failure to a safe message; raw upstream text is never returned. */
export function upstreamFailure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 403) return noStore('This account cannot use conversations.', 403);
  if (status === 409) return noStore('That conversation id is already used.', 409);
  if (status === 404) return noStore('Conversations are not set up. Apply the dua-conversations-messages migration (see SUPABASE.md).', 503);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('Conversations are temporarily unavailable. Retry.', 502);
}

async function readBody(request) {
  try { return { data: await readJsonLimited(request, MAX_BODY) }; }
  catch (error) { return { response: noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400) }; }
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Builds the conversation row to insert from the request body, or returns an error message. */
function conversationRow(data, ownerId) {
  if (!isObject(data)) return { error: 'Invalid request.' };
  const row = { owner_id: ownerId };
  if (data.id !== undefined && data.id !== null) {
    if (typeof data.id !== 'string' || !UUID.test(data.id)) return { error: 'Invalid id.' };
    row.id = data.id.toLowerCase();
  }
  if (data.title !== undefined && data.title !== null) {
    const title = typeof data.title === 'string' ? data.title.trim() : '';
    if (!title || title.length > 200) return { error: 'Invalid title.' };
    row.title = title;
  }
  if (data.agentId !== undefined && data.agentId !== null) {
    if (typeof data.agentId !== 'string' || !AGENT_ID.test(data.agentId)) return { error: 'Invalid agentId.' };
    row.agent_id = data.agentId;
  }
  return { row };
}

export async function handleConversations(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'conversations' || parts.length > 6) return noStore('Not found.', 404);
  const id = parts[2] || '';
  const action = parts[3] || '';
  const subId = parts[4] || '';
  const tailAction = parts[5] || '';
  const dmCreate = parts.length === 3 && id === 'dms';
  if (parts.length >= 3 && !dmCreate && !UUID.test(id)) return noStore('Not found.', 404);
  if (parts.length === 4 && !['messages', 'pin', 'pins', 'agents', 'members'].includes(action)) return noStore('Not found.', 404);
  if (parts.length === 5 && !((action === 'agents' && AGENT_ID.test(subId)) || (action === 'members' && UUID.test(subId)) || (action === 'messages' && UUID.test(subId)))) return noStore('Not found.', 404);
  if (parts.length === 6 && !(action === 'messages' && UUID.test(subId) && tailAction === 'pin')) return noStore('Not found.', 404);
  const allowed = parts.length === 2 ? ['GET', 'POST'] :
    parts.length === 3 ? (dmCreate ? ['POST'] : ['PUT', 'DELETE']) :
    parts.length === 4 ? (action === 'messages' ? ['GET', 'POST', 'DELETE'] : action === 'pin' ? ['PUT'] : action === 'pins' ? ['GET'] : ['GET', 'POST']) :
    parts.length === 6 ? ['PUT'] :
    ['DELETE'];
  if (!allowed.includes(request.method)) return noStore('Method not allowed.', 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: FEATURE , allowFriends: true });
  } catch (error) {
    return noStore(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.', error.status || 503);
  }

  // The anon (publishable) key only: a secret or service-role key is refused, never used.
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return noStore(`${FEATURE} storage is not configured.`, 503);
  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' };
  const db = (table, path, init = {}) => fetcher(`${base}/rest/v1/${table}${path}`, {
    redirect: 'error',
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  const ownerFilter = `owner_id=eq.${encodeURIComponent(owner.user.id)}`;
  const conversationFilter = `id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`;
  const rowsOf = async response => {
    const rows = await response.json().catch(() => null);
    return Array.isArray(rows) ? rows : null;
  };

  try {
    if (parts.length === 2 && request.method === 'GET') {
      const params = url.searchParams;
      const pattern = searchPattern(params.get('q'));
      if (pattern === null) return noStore('Invalid q.', 400);
      const limit = integerParam(params, 'limit', LIST.default, 1, LIST.max);
      if (limit === null) return noStore('Invalid limit.', 400);
      const offset = integerParam(params, 'offset', 0, 0, LIST.maxOffset);
      if (offset === null) return noStore('Invalid offset.', 400);
      const kind = params.get('kind');
      if (kind !== null && !KINDS.includes(kind)) return noStore('Invalid kind.', 400);
      const search = (pattern ? `&title=ilike.${encodeURIComponent(pattern)}` : '') + (kind ? `&kind=eq.${kind}` : '');
      // Groups this account was added to (RLS shows only its own membership rows here). The filter
      // stays explicit: its own conversations, or exactly those groups. RLS still decides every row.
      const memberships = await db('dua_conversation_members',
        `?select=conversation_id&user_id=eq.${encodeURIComponent(owner.user.id)}&limit=${LIST.maxOffset}`, { method: 'GET' });
      if (!memberships.ok) return upstreamFailure(memberships.status);
      const groupIds = ((await rowsOf(memberships)) || [])
        .map(row => String(row.conversation_id).toLowerCase()).filter(value => UUID.test(value));
      const visible = groupIds.length
        ? `or=${encodeURIComponent(`(owner_id.eq.${owner.user.id},id.in.(${groupIds.join(',')}))`)}`
        : ownerFilter;
      const response = await db('dua_conversations',
        `?select=${CONVERSATION_COLUMNS}&${visible}${search}&order=pinned.desc,last_message_at.desc,id.desc&limit=${limit + 1}&offset=${offset}`,
        { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      return ok({ conversations: rows.slice(0, limit).map(conversation => presentConversation(conversation, owner.user.id)), limit, offset, hasMore: rows.length > limit });
    }

    if (parts.length === 2) {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      const { row, error } = conversationRow(data, owner.user.id);
      if (error) return noStore(error, 400);
      // A client id makes a retried create safe: a duplicate id is ignored and the saved row returned.
      const response = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}${row.id ? '&on_conflict=id' : ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: (row.id ? 'resolution=ignore-duplicates,' : '') + 'return=representation' },
        body: JSON.stringify(row),
      });
      if (!response.ok) return upstreamFailure(response.status);
      let stored = (await rowsOf(response))?.[0];
      if (!stored && row.id) {
        const existing = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&id=eq.${encodeURIComponent(row.id)}&${ownerFilter}&limit=1`, { method: 'GET' });
        if (!existing.ok) return upstreamFailure(existing.status);
        stored = (await rowsOf(existing))?.[0];
        // The id exists but is not visible to this owner.
        if (!stored) return upstreamFailure(409);
      }
      if (!stored) return noStore(`${FEATURE} did not confirm the save.`, 502);
      return ok({ conversation: presentConversation(stored, owner.user.id) }, 201);
    }

    if (dmCreate) {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      const peer = isObject(data) && typeof data.userId === 'string' && UUID.test(data.userId) ? data.userId.toLowerCase() : '';
      if (!peer) return noStore('Invalid userId.', 400);
      const me = owner.user.id.toLowerCase();
      if (peer === me) return noStore('You cannot start a DM with yourself.', 400);
      const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
      if (!store) return noStore('DMs need SUPABASE_SERVICE_ROLE_KEY on the server.', 503);
      const admin = (path, init = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...init });
      const circle = await loadCircleProfiles(store, env, { fetcher, signal: request.signal });
      if (!circle) return noStore('The friend circle is temporarily unavailable. Retry.', 502);
      if (!circle.some(person => person.userId === peer)) return noStore('You can only message people in your friend circle.', 403);
      const [a, b] = [me, peer].sort();
      const findPair = async () => {
        const found = await admin(`/rest/v1/dua_conversations?select=${CONVERSATION_COLUMNS}&kind=eq.dm&dm_user_a=eq.${a}&dm_user_b=eq.${b}&limit=1`);
        if (!found.response.ok || !Array.isArray(found.data)) throw noStore('DMs are temporarily unavailable. Retry.', 502);
        return found.data[0] || null;
      };
      let row = await findPair();
      let created = false;
      if (!row) {
        // The pair is unique in the database, so two people starting the same DM at once get one row.
        const inserted = await admin(`/rest/v1/dua_conversations?select=${CONVERSATION_COLUMNS}&on_conflict=dm_user_a,dm_user_b`, {
          method: 'POST', prefer: 'resolution=ignore-duplicates,return=representation',
          body: { owner_id: me, kind: 'dm', dm_user_a: a, dm_user_b: b, title: DM_TITLE },
        });
        if (!inserted.response.ok) return noStore('DMs are temporarily unavailable. Retry.', 502);
        row = Array.isArray(inserted.data) ? inserted.data[0] || null : null;
        created = Boolean(row);
        row ??= await findPair();
        if (!row) return noStore('DMs did not confirm the save.', 502);
      }
      // The member is whoever of the pair is not the owner. Upserting it every time also restores a
      // member row that was removed (for example when that person left the circle and came back).
      const memberId = String(row.owner_id).toLowerCase() === a ? b : a;
      const added = await admin('/rest/v1/dua_conversation_members?on_conflict=conversation_id,user_id', {
        method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal',
        body: { conversation_id: String(row.id).toLowerCase(), user_id: memberId },
      });
      if (!added.response.ok) return noStore('DMs are temporarily unavailable. Retry.', 502);
      return ok({ conversation: presentConversation(row, me) }, created ? 201 : 200);
    }

    // A conversation this account can see: its own, or a group it is a member of (RLS).
    const visibleConversation = async () => {
      const found = await db('dua_conversations', `?select=id,owner_id,kind,title&id=eq.${encodeURIComponent(id.toLowerCase())}&limit=1`, { method: 'GET' });
      if (!found.ok) throw upstreamFailure(found.status);
      const rows = await rowsOf(found);
      if (!rows) throw noStore(`${FEATURE} returned an invalid list.`, 502);
      if (!rows.length) throw noStore('That conversation was not found.', 404);
      return rows[0];
    };

    if (action === 'pins' && request.method === 'GET') {
      const conversation = await visibleConversation();
      const messageOwnerFilter = `owner_id=eq.${encodeURIComponent(conversation.owner_id)}`;
      const response = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},pinned,pinned_at&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${messageOwnerFilter}&pinned=eq.true&order=pinned_at.desc,created_at.desc`,
        { method: 'GET' });
      if (response.status === 400 || response.status === 404) {
        return noStore('Message pinning is not set up. Apply the dua-messages-pin-delete migration.', 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      return ok({ messages: rows.map(presentPinnedMessage) });
    }

    if (action === 'messages' && parts.length === 6 && tailAction === 'pin' && request.method === 'PUT') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      if (!isObject(data) || typeof data.pinned !== 'boolean') return noStore('Invalid pinned.', 400);
      const response = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},pinned,pinned_at&id=eq.${encodeURIComponent(subId.toLowerCase())}&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ pinned: data.pinned, pinned_at: data.pinned ? new Date().toISOString() : null }),
        });
      if (response.status === 400 || response.status === 404) {
        return noStore('Message pinning is not set up. Apply the dua-messages-pin-delete migration.', 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That message was not found.', 404);
      return ok({ message: presentPinnedMessage(rows[0]) });
    }

    if (action === 'messages' && parts.length === 5 && request.method === 'DELETE') {
      const response = await db('dua_messages',
        `?id=eq.${encodeURIComponent(subId.toLowerCase())}&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`,
        {
          method: 'DELETE',
          headers: { Prefer: 'return=representation' },
        });
      if (!response.ok) return upstreamFailure(response.status);
      const removed = await rowsOf(response);
      if (!removed || removed.length === 0) return noStore('That message was not found.', 404);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'messages' && request.method === 'POST') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      const content = isObject(data) && typeof data.content === 'string' ? data.content.trim() : '';
      if (!content || content.length > MAX_GROUP_MESSAGE || (isObject(data) && Object.keys(data).some(key => key !== 'content'))) {
        return noStore(`Write a message of 1 to ${MAX_GROUP_MESSAGE} characters.`, 400);
      }
      const conversation = await visibleConversation();
      const response = await db('dua_messages', `?select=${MESSAGE_COLUMNS}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ conversation_id: id.toLowerCase(), owner_id: conversation.owner_id, role: 'user', content, sender_id: owner.user.id }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const stored = (await rowsOf(response))?.[0];
      if (!stored) return noStore(`${FEATURE} did not confirm the save.`, 502);
      await notifyConversationMessage({
        readMembers: () => db('dua_conversation_members',
          `?select=user_id&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&limit=100`, { method: 'GET' }),
        conversation,
        conversationId: id.toLowerCase(),
        owner,
        content: stored.content || content,
        messageId: stored.id,
        env,
        fetcher,
        signal: request.signal,
      });
      return ok({ message: presentMessage(stored) }, 201);
    }

    if (action === 'members') {
      const conversation = await visibleConversation();
      const isOwner = String(conversation.owner_id).toLowerCase() === owner.user.id.toLowerCase();
      if (request.method === 'GET') {
        const response = await db('dua_conversation_members',
          `?select=user_id,added_at&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&order=added_at.asc`, { method: 'GET' });
        if (!response.ok) return upstreamFailure(response.status);
        const rows = await rowsOf(response);
        if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
        return ok({ ownerId: conversation.owner_id, members: rows.map(row => ({ userId: row.user_id, addedAt: row.added_at })) });
      }
      // A DM always has exactly its two people: nobody is added, removed or leaves.
      if (conversation.kind === 'dm') return noStore('A DM always has exactly two people.', 409);
      const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
      if (!store) return noStore('Groups need SUPABASE_SERVICE_ROLE_KEY on the server.', 503);
      const admin = (path, init = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...init });
      if (request.method === 'POST') {
        if (!isOwner) return noStore('Only the group owner can add people.', 403);
        const { data, response: invalid } = await readBody(request);
        if (invalid) return invalid;
        const userId = isObject(data) && typeof data.userId === 'string' && UUID.test(data.userId) ? data.userId.toLowerCase() : '';
        if (!userId) return noStore('Invalid userId.', 400);
        if (userId === owner.user.id.toLowerCase()) return noStore('You are already in this group.', 400);
        const circle = await loadCircleProfiles(store, env, { fetcher, signal: request.signal });
        if (!circle) return noStore('The friend circle is temporarily unavailable. Retry.', 502);
        if (!circle.some(person => person.userId === userId)) return noStore('Only people in your friend circle can be added.', 403);
        const count = await admin(`/rest/v1/dua_conversation_members?select=user_id&conversation_id=eq.${id.toLowerCase()}`);
        if (!count.response.ok || !Array.isArray(count.data)) return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
        if (!count.data.some(row => row.user_id === userId) && count.data.length >= MAX_GROUP_MEMBERS) {
          return noStore(`A group can have ${MAX_GROUP_MEMBERS + 1} people, the owner included.`, 409);
        }
        const added = await admin('/rest/v1/dua_conversation_members?on_conflict=conversation_id,user_id', {
          method: 'POST', prefer: 'resolution=ignore-duplicates,return=representation',
          body: { conversation_id: id.toLowerCase(), user_id: userId },
        });
        if (!added.response.ok) return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
        return ok({ member: { userId, addedAt: added.data?.[0]?.added_at ?? null } }, 201);
      }
      // DELETE: the owner removes anyone; a member may only remove themselves (leave the group).
      const target = subId.toLowerCase();
      if (!isOwner && target !== owner.user.id.toLowerCase()) return noStore('Only the group owner can remove other people.', 403);
      const removed = await admin(`/rest/v1/dua_conversation_members?conversation_id=eq.${id.toLowerCase()}&user_id=eq.${target}`,
        { method: 'DELETE', prefer: 'return=representation' });
      if (!removed.response.ok) return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
      if (!Array.isArray(removed.data) || !removed.data.length) return noStore('That person is not in this group.', 404);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'messages' && parts.length === 4 && request.method === 'DELETE') {
      const found = await db('dua_conversations', `?select=id&${conversationFilter}&limit=1`, { method: 'GET' });
      if (!found.ok) return upstreamFailure(found.status);
      const owned = await rowsOf(found);
      if (!owned || !owned.length) return noStore('That conversation was not found.', 404);
      const cleared = await db('dua_messages', `?conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=minimal' },
      });
      if (!cleared.ok) return upstreamFailure(cleared.status);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }

    if (action === 'messages') {
      const params = url.searchParams;
      const limit = integerParam(params, 'limit', MESSAGES.default, 1, MESSAGES.max);
      if (limit === null) return noStore('Invalid limit.', 400);
      const before = params.get('before');
      if (before !== null && (!ISO_TIME.test(before) || Number.isNaN(Date.parse(before)))) return noStore('Invalid before.', 400);
      // Optional tie-breaker: the id of the message whose createdAt is `before` (same-timestamp rows).
      const beforeId = params.get('beforeId');
      if (beforeId !== null && before === null) return noStore('beforeId needs before.', 400);
      if (beforeId !== null && !UUID.test(beforeId)) return noStore('Invalid beforeId.', 400);
      const conversation = await visibleConversation();
      // Every message of a conversation carries its owner's id (composite foreign key), so the explicit
      // owner filter is the conversation owner's, which for a group is not the caller.
      const messageOwnerFilter = `owner_id=eq.${encodeURIComponent(conversation.owner_id)}`;
      const cursor = before === null ? ''
        : beforeId === null ? `&created_at=lt.${encodeURIComponent(before)}`
        // Matches order=created_at.desc,id.desc: older rows, or same-time rows with a smaller id.
        : `&or=${encodeURIComponent(`(created_at.lt."${before}",and(created_at.eq."${before}",id.lt.${beforeId.toLowerCase()}))`)}`;
      const response = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS}&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${messageOwnerFilter}${cursor}&order=created_at.desc,id.desc&limit=${limit + 1}`,
        { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      // Newest page first from the database, returned oldest-first for display.
      return ok({ messages: rows.slice(0, limit).reverse().map(presentMessage), hasMore: rows.length > limit });
    }

    if (action === 'agents') {
      const found = await db('dua_conversations', `?select=id,kind&${conversationFilter}&limit=1`, { method: 'GET' });
      if (!found.ok) return upstreamFailure(found.status);
      const conversation = await rowsOf(found);
      if (!conversation) return noStore(`${FEATURE} returned an invalid list.`, 502);
      if (!conversation.length) return noStore('That conversation was not found.', 404);
      if (conversation[0].kind === 'dm' && request.method === 'POST') return noStore('Agents cannot be added to a DM.', 409);

      if (parts.length === 4 && request.method === 'GET') {
        const response = await db('dua_conversation_agents',
          `?select=conversation_id,agent_id,added_at&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}&order=added_at.asc`,
          { method: 'GET' });
        if (!response.ok) return upstreamFailure(response.status);
        const rows = await rowsOf(response);
        if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
        return ok({ agents: rows.map(r => ({ conversationId: r.conversation_id, agentId: r.agent_id, addedAt: r.added_at })) });
      }

      if (parts.length === 4 && request.method === 'POST') {
        const { data, response: invalid } = await readBody(request);
        if (invalid) return invalid;
        if (!isObject(data) || typeof data.agentId !== 'string' || !AGENT_ID.test(data.agentId)) {
          return noStore('Invalid agentId.', 400);
        }
        const agentId = data.agentId;
        const isOfficial = OFFICIAL_AGENTS.some(a => a.id === agentId);
        if (!isOfficial) {
          const agentCheck = await db('dua_agents', `?select=id&id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
          if (!agentCheck.ok) return upstreamFailure(agentCheck.status);
          const checked = await rowsOf(agentCheck);
          if ((!checked || !checked.length) && !await isTeamAgentId(agentId, { env, fetcher, signal: request.signal })) {
            return noStore('Agent not found.', 404);
          }
        }

        const insertRow = {
          conversation_id: id.toLowerCase(),
          agent_id: agentId,
          owner_id: owner.user.id,
        };
        // No on_conflict list: PostgREST upserts on the primary key, which is (conversation_id, agent_id)
        // before 202612180001 and (conversation_id, agent_id, owner_id) after, so either deploy order works.
        const response = await db('dua_conversation_agents', '', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=ignore-duplicates,return=representation' },
          body: JSON.stringify(insertRow),
        });
        if (!response.ok) return upstreamFailure(response.status);
        let stored = (await rowsOf(response))?.[0];
        if (!stored) {
          const existing = await db('dua_conversation_agents',
            `?select=conversation_id,agent_id,added_at&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`,
            { method: 'GET' });
          if (existing.ok) stored = (await rowsOf(existing))?.[0];
        }
        if (!stored) return noStore(`${FEATURE} did not confirm the save.`, 502);
        return ok({ agent: { conversationId: stored.conversation_id, agentId: stored.agent_id, addedAt: stored.added_at } }, 201);
      }

      if (parts.length === 5 && request.method === 'DELETE') {
        const response = await db('dua_conversation_agents',
          `?conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&agent_id=eq.${encodeURIComponent(subId)}&${ownerFilter}`,
          {
            method: 'DELETE',
            headers: { Prefer: 'return=representation' },
          });
        if (!response.ok) return upstreamFailure(response.status);
        const removed = await rowsOf(response);
        if (!removed || removed.length === 0) return noStore('That agent was not in this conversation.', 404);
        return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
      }
    }

    if (action === 'pin') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      if (!isObject(data) || typeof data.pinned !== 'boolean') return noStore('Invalid pinned.', 400);
      const response = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&${conversationFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ pinned: data.pinned }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That conversation was not found.', 404);
      return ok({ conversation: presentConversation(rows[0], owner.user.id) });
    }

    if (parts.length === 3 && request.method === 'PUT') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      if (!isObject(data) || Object.keys(data).some(k => k !== 'title') || typeof data.title !== 'string') {
        return noStore('Invalid title.', 400);
      }
      const title = data.title.trim();
      if (!title || title.length > 200) return noStore('Invalid title.', 400);
      const response = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&${conversationFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ title }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That conversation was not found.', 404);
      return ok({ conversation: presentConversation(rows[0], owner.user.id) });
    }

    // DELETE: messages are removed by the database cascade.
    const response = await db('dua_conversations', `?${conversationFilter}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' },
    });
    if (!response.ok) return upstreamFailure(response.status);
    const removed = await rowsOf(response);
    if (!removed || removed.length === 0) return noStore('That conversation was not found.', 404);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
  }
}

/**
 * Phase 4A: Parses @mention tags from user turn and matches against candidate agents.
 * E.g. "@FrontendDeveloper check this and @devops-automator deploy"
 * Matches against either agent id or agent name case-insensitively, ignoring hyphens/spaces.
 */
export function parseMentions(text, candidates = []) {
  if (typeof text !== 'string' || !text.includes('@')) return [];
  const regex = /(?:^|[\s,.;:!?()[\]{}'"`])@([a-zA-Z0-9][a-zA-Z0-9_-]*)/g;
  const rawTags = [];
  let match;
  while ((match = regex.exec(text)) !== null) {
    rawTags.push(match[1]);
  }
  if (rawTags.length === 0) return [];

  const normalize = str => (str || '').toLowerCase().replace(/[-_\s]/g, '');
  const matched = [];
  const seen = new Set();

  for (const tag of rawTags) {
    const normTag = normalize(tag);
    const candidate = candidates.find(c =>
      normalize(c.id) === normTag || normalize(c.name) === normTag
    );
    if (candidate && !seen.has(candidate.id)) {
      seen.add(candidate.id);
      matched.push(candidate);
    }
  }
  return matched;
}

/**
 * Phase 4A: Loads all agents available to this owner (official + custom from dua_agents).
 * When the custom list cannot be read, the official list is returned with `customUnavailable` set.
 */
export async function loadAvailableAgents({ base, headers, ownerId, aiOwnerId = null, teamAgents = [], fetcher = fetch, signal = null }) {
  // Team agents (rows from loadTeamAgents) join every list; the owner's own agent with the same id wins.
  const team = (Array.isArray(teamAgents) ? teamAgents : [])
    .filter(r => r && r.id && r.id !== OFFICIAL_AGENT_ID)
    .map(r => ({ id: r.id, name: r.name, mode: r.mode || 'auto', systemPrompt: r.system_prompt || '', kind: 'team' }));
  const withTeam = list => {
    for (const t of team) if (!list.some(a => a.id === t.id)) list.push(t);
    return list;
  };
  const official = [
    { id: OFFICIAL_AGENT_ID, name: OFFICIAL_AGENT_NAME, mode: 'agent', systemPrompt: '' },
  ];
  const officialOnly = () => Object.defineProperty(withTeam([...official]), 'customUnavailable', { value: true });
  if (!base || !headers || !ownerId) return officialOnly();

  try {
    const res = await fetcher(`${base}/rest/v1/dua_agents?select=id,name,mode,system_prompt&owner_id=eq.${encodeURIComponent(ownerId)}`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (!res.ok) return officialOnly();
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return officialOnly();
    const custom = rows.map(r => ({
      id: r.id,
      name: r.name,
      mode: r.mode || 'auto',
      systemPrompt: r.system_prompt || '',
    }));
    const merged = [...official];
    // Dua AI is customized only by its owner (DUA_AI_OWNER_USER_ID); anyone else's dua-ai row is ignored.
    const customizesOfficial = !!aiOwnerId && String(ownerId).toLowerCase() === aiOwnerId;
    for (const c of custom) {
      const idx = merged.findIndex(o => o.id === c.id);
      if (idx >= 0) { if (customizesOfficial) merged[idx] = { ...merged[idx], ...c }; }
      else merged.push(c);
    }
    return withTeam(merged);
  } catch {
    return officialOnly();
  }
}

export const SUGGESTION_AGENTS_MAX = 20;
const SUGGESTION_ABOUT_MAX = 200;

/**
 * The agents Dua AI may suggest in its own chat: the caller's personal agents plus the team agents,
 * as { id, name, about } only (never a system prompt). Dua AI itself is left out. Fails open to [].
 */
export async function loadSuggestionAgents({ env = process.env, fetcher = fetch, token, userId, signal = null }) {
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  const user = String(userId || '').toLowerCase();
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_') || !token || !UUID.test(user)) return [];
  const about = text => String(text || '').replace(/\s+/g, ' ').trim().slice(0, SUGGESTION_ABOUT_MAX);
  const list = [];
  const add = row => {
    if (!row || typeof row.id !== 'string' || !AGENT_ID.test(row.id) || row.id === OFFICIAL_AGENT_ID) return;
    if (list.some(a => a.id === row.id) || typeof row.name !== 'string' || !row.name.trim()) return;
    list.push({ id: row.id, name: row.name.trim().slice(0, 100), about: about(row.description) });
  };
  try {
    const res = await fetcher(`${base}/rest/v1/dua_agents?select=id,name,description&owner_id=eq.${encodeURIComponent(user)}&is_official=eq.false&order=pinned.desc,updated_at.desc,id.asc&limit=${SUGGESTION_AGENTS_MAX}`, {
      method: 'GET',
      headers: { apikey: key, Authorization: `Bearer ${token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    const rows = res.ok ? await res.json().catch(() => null) : null;
    if (Array.isArray(rows)) rows.forEach(add);
  } catch {}
  // Team agents (A3): every member may use them. The Dua AI owner's own rows already hold them.
  const aiOwnerId = duaAiOwnerId(env);
  if (aiOwnerId && aiOwnerId !== user) (await loadTeamAgents({ env, fetcher, signal })).forEach(add);
  return list.slice(0, SUGGESTION_AGENTS_MAX);
}

/** One token count for dua_messages.token_count: totalTokens, else input + output, else null. */
export function usageTokenCount(usage) {
  if (!usage || typeof usage !== 'object') return null;
  if (Number.isInteger(usage.totalTokens) && usage.totalTokens >= 0) return usage.totalTokens;
  const input = Number.isInteger(usage.inputTokens) && usage.inputTokens >= 0 ? usage.inputTokens : 0;
  const output = Number.isInteger(usage.outputTokens) && usage.outputTokens >= 0 ? usage.outputTokens : 0;
  return input + output || null;
}

/** Best-effort alert for other members of a shared group or DM (never notifies the sender or private chats). */
async function notifyConversationMessage({
  readMembers,
  conversation,
  conversationId,
  owner,
  content,
  messageId = null,
  agentId = null,
  agentName = '',
  env,
  fetcher,
  signal,
}) {
  try {
    const res = await readMembers();
    if (!res?.ok) return 0;
    const rows = await res.json().catch(() => null);
    if (!Array.isArray(rows)) return 0;
    const memberIds = rows.map(r => r?.user_id).filter(Boolean);
    if (!memberIds.length && conversation.kind !== 'dm') return 0;
    const recipients = [conversation.owner_id, ...memberIds];
    const isDm = conversation.kind === 'dm';
    const convTitle = typeof conversation.title === 'string' && conversation.title.trim()
      ? conversation.title.trim().slice(0, 80)
      : 'Group chat';
    const senderName = agentId
      ? (agentName || agentId)
      : (owner.user.displayName || 'Someone');
    const title = isDm ? senderName : `${senderName} in ${convTitle}`;
    const type = agentId ? 'group_agent_reply' : isDm ? 'dm_message' : 'group_message';
    return await notifyCircleRecipients({
      env,
      fetcher,
      recipients,
      me: owner.user.id,
      title,
      body: String(content || '').slice(0, 300),
      data: {
        type,
        conversationId,
        ...(messageId ? { messageId: String(messageId) } : {}),
        ...(agentId ? { agentId } : { senderId: owner.user.id.toLowerCase() }),
      },
      conversationId,
      agentId,
      signal,
    });
  } catch {
    return 0;
  }
}

/**
 * True when the conversation has at least one member besides its owner (a shared group), so other
 * people read its AI replies. Read with the caller's token: the owner policy lets the owner see the
 * member rows. Fails closed: an unreadable answer counts as shared, so private memories stay out.
 */
export async function conversationHasMembers({ base, headers, conversationId, fetcher = fetch, signal = null }) {
  try {
    const res = await fetcher(`${base}/rest/v1/dua_conversation_members?select=user_id&conversation_id=eq.${encodeURIComponent(conversationId)}&limit=1`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (!res.ok) return true;
    const rows = await res.json().catch(() => null);
    return !Array.isArray(rows) || rows.length > 0;
  } catch {
    return true;
  }
}

/**
 * PR D + PR G: Chat persistence and multi-agent group chat orchestration for relational conversations.
 * Verifies the owner session, conversation ownership and agent_id, and resolves target agents
 * (@mention or group members). Nothing is written here: the caller runs its remaining checks, then
 * calls saveUserMessage() just before generation, and commitAssistantMessage() after the reply.
 */
export async function prepareConversationChat(request, data, { env = process.env, fetcher = fetch } = {}) {
  const conversationId = (data.conversation_id || data.conversationId)?.toLowerCase();
  if (!conversationId || !UUID.test(conversationId)) {
    throw Object.assign(new Error('Invalid conversation_id.'), { status: 400 });
  }

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: FEATURE , allowFriends: true });
  } catch (error) {
    throw Object.assign(
      new Error(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.'),
      { status: error.status || 503 }
    );
  }

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) {
    throw Object.assign(new Error(`${FEATURE} storage is not configured.`), { status: 503 });
  }

  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' };

  const found = await fetcher(`${base}/rest/v1/dua_conversations?select=id,owner_id,agent_id,kind,title&id=eq.${encodeURIComponent(conversationId)}&limit=1`, {
    method: 'GET',
    headers,
    redirect: 'error',
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  if (!found.ok) {
    const failure = upstreamFailure(found.status);
    const body = await failure.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
  }
  const convRows = await found.json().catch(() => null);
  if (!Array.isArray(convRows) || convRows.length === 0) {
    throw Object.assign(new Error('That conversation was not found.'), { status: 404 });
  }
  const conv = convRows[0];
  // A DM is between two people only; AI replies there wait for the Phase 5 quota decision.
  if (conv.kind === 'dm') throw Object.assign(new Error('AI replies are not available in a DM.'), { status: 409 });
  const convOwnerId = String(conv.owner_id || owner.user.id).toLowerCase();
  const isGroupMember = convOwnerId !== owner.user.id.toLowerCase();
  const adminStore = isGroupMember ? memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher }) : null;
  if (isGroupMember && !adminStore) {
    throw Object.assign(new Error('Group AI replies need SUPABASE_SERVICE_ROLE_KEY on the server.'), { status: 503 });
  }
  const ownerFilter = `owner_id=eq.${encodeURIComponent(convOwnerId)}`;
  const requestedAgentId = data.agent_id || data.agentId || null;
  const primaryFallbackAgentId = requestedAgentId || conv.agent_id || OFFICIAL_AGENT_ID;

  // A group with members (people read every reply) gets only its own group memories: the owner's
  // global memories are private and stay out of a reply friends can read.
  const sharedGroup = isGroupMember || await conversationHasMembers({ base, headers, conversationId, fetcher, signal: request.signal });

  const lastUserTurn = data.messages?.at(-1);
  const userContent = lastUserTurn?.text || '';

  // Phase 3: inject privacy-safe memories into data.memory for context using topic/tag graph relevance.
  // Loads 'global' + 'group:<conversationId>' memories (only the group's in a shared group); never leaks other threads.
  // Group members never read the group owner's private/group memory store.
  if (base && key && !isGroupMember) {
    const memRows = await loadPrivacySafeMemories({
      base, headers, ownerId: convOwnerId, conversationId, fetcher,
      signal: request.signal, limit: 10, groupOnly: sharedGroup, query: userContent,
    });
    const memText = formatMemories(memRows);
    if (memText) {
      data.memory = data.memory ? `${data.memory}\n\n${memText}` : memText;
    }
  }

  // Phase 4A + Phase 5: Multi-Agent Group Chat — resolve assigned group agents & candidate agents
  let assignedAgentIds = [];
  try {
    const membershipFilter = `conversation_id=eq.${encodeURIComponent(conversationId)}&${ownerFilter}`;
    const agentPath = `/rest/v1/dua_conversation_agents?select=agent_id&${membershipFilter}&order=added_at.asc`;
    let gRows = null;
    if (adminStore) {
      const { response, data: rows } = await storeCall(adminStore, agentPath, { fetcher, signal: request.signal });
      if (response.ok) gRows = rows;
    } else {
      const groupRes = await fetcher(`${base}${agentPath}`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
      });
      if (groupRes.ok) gRows = await groupRes.json().catch(() => []);
    }
    if (Array.isArray(gRows)) assignedAgentIds = gRows.map(r => r.agent_id);
  } catch {}

  const agentHeaders = adminStore ? { apikey: adminStore.key, Authorization: `Bearer ${adminStore.key}`, Accept: 'application/json' } : headers;
  // Team agents (A3): every member may use and @mention them. Only the Dua AI owner in their own chat
  // skips the read: their own rows already hold them, and nothing filters their list.
  const aiOwnerId = duaAiOwnerId(env);
  const teamAgents = aiOwnerId && (isGroupMember || aiOwnerId !== convOwnerId) ? await loadTeamAgents({ env, fetcher, signal: request.signal }) : [];
  const loadedAgents = await loadAvailableAgents({ base, headers: agentHeaders, ownerId: convOwnerId, aiOwnerId, teamAgents, fetcher, signal: request.signal });
  // A non-owner group member can only invoke the official agent, team agents, or agents explicitly assigned to this group.
  const allowedGroupAgentIds = new Set([...OFFICIAL_AGENTS.map(a => a.id), ...teamAgents.map(a => a.id), ...assignedAgentIds]);
  const availableAgents = isGroupMember
    ? Object.assign(loadedAgents.filter(a => allowedGroupAgentIds.has(a.id)), loadedAgents.customUnavailable ? { customUnavailable: true } : {})
    : loadedAgents;
  if (requestedAgentId && !availableAgents.some(agent => agent.id === requestedAgentId)) {
    // A custom agent cannot be confirmed while dua_agents is unreadable: retryable, not the caller's fault.
    if (availableAgents.customUnavailable) {
      throw Object.assign(new Error(`${FEATURE} are temporarily unavailable. Retry.`), { status: 503 });
    }
    throw Object.assign(new Error('Unknown agent_id.'), { status: 400 });
  }

  // Parse @mentions
  const mentionedAgents = parseMentions(userContent, availableAgents);

  let targetAgents = [];
  if (mentionedAgents.length > 0) {
    targetAgents = mentionedAgents;
  } else if (assignedAgentIds.length > 1) {
    // Multi-agent group thread without explicit @mention:
    // Dispatch assigned agents (up to 3)
    targetAgents = assignedAgentIds
      .map(id => availableAgents.find(a => a.id === id) || { id, name: id, systemPrompt: '' })
      .slice(0, 3);
  } else if (assignedAgentIds.length === 1) {
    const id = assignedAgentIds[0];
    targetAgents = [availableAgents.find(a => a.id === id) || { id, name: id, systemPrompt: '' }];
  } else {
    targetAgents = [availableAgents.find(a => a.id === primaryFallbackAgentId) || { id: primaryFallbackAgentId, name: primaryFallbackAgentId, systemPrompt: '' }];
  }

  const isMultiAgent = targetAgents.length > 1;
  const agentId = targetAgents[0]?.id || primaryFallbackAgentId;

  const userRow = {
    conversation_id: conversationId,
    owner_id: convOwnerId,
    agent_id: null,
    role: 'user',
    content: userContent,
    ...(isGroupMember ? { sender_id: owner.user.id } : {}),
  };
  let userSaved = null;
  // Writes the user's turn once; later calls reuse the same result.
  const saveUserMessage = signal => {
    userSaved ??= (async () => {
      const saveUserRes = await fetcher(`${base}/rest/v1/dua_messages`, {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          Prefer: 'return=representation',
        },
        body: JSON.stringify(userRow),
        redirect: 'error',
        signal: AbortSignal.any([signal || request.signal, AbortSignal.timeout(15000)]),
      });
      if (!saveUserRes.ok) {
        const failure = upstreamFailure(saveUserRes.status);
        const body = await failure.json().catch(() => ({}));
        throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
      }
    })();
    return userSaved;
  };

  return {
    owner,
    conversationId,
    agentId,
    targetAgents,
    isMultiAgent,
    isGroupMember,
    // An @mentioned agent's reply carries its name, so a mention inside a Dua AI chat shows who answered.
    labelReplies: mentionedAgents.length > 0,
    saveUserMessage,
    async commitAssistantMessage({ text, model, usage = null, agentId: messageAgentId = null }, signal) {
      await saveUserMessage(signal);
      const rowAgentId = messageAgentId || agentId;
      const tokenCount = usageTokenCount(usage);
      const assistantRow = {
        conversation_id: conversationId,
        owner_id: convOwnerId,
        agent_id: rowAgentId,
        role: 'assistant',
        content: text,
        model: model ? String(model).slice(0, 120) : null,
        token_count: tokenCount,
        usage: usage && typeof usage === 'object' ? usage : null,
      };
      let saved = null;
      if (adminStore) {
        const { response, data: stored } = await storeCall(adminStore, '/rest/v1/dua_messages', {
          method: 'POST',
          body: assistantRow,
          prefer: 'return=representation',
          fetcher,
          signal,
        });
        if (!response.ok) {
          const failure = upstreamFailure(response.status);
          const body = await failure.json().catch(() => ({}));
          throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
        }
        saved = stored;
      } else {
        const saveRes = await fetcher(`${base}/rest/v1/dua_messages`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify(assistantRow),
          redirect: 'error',
          signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
        });
        if (!saveRes.ok) {
          const failure = upstreamFailure(saveRes.status);
          const body = await failure.json().catch(() => ({}));
          throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
        }
        saved = await saveRes.json().catch(() => null);
      }
      if (!isGroupMember) {
        // Phase 3: trigger background auto-extraction of durable facts from this turn.
        triggerMemoryAutoExtraction({
          userText: userContent,
          assistantText: text,
          conversationId,
          groupOnly: sharedGroup,
          sourceType: 'chat',
          sourceLabel: typeof conv.title === 'string' ? conv.title : '',
          owner,
          env,
          fetcher,
        });
        // Artifacts v2: a page, image or long document in this reply goes into the owner's library.
        triggerArtifactAutoSave({
          assistantText: text,
          userText: userContent,
          conversationId,
          agentId: rowAgentId,
          owner,
          env,
          fetcher,
        });
      }
      if (sharedGroup) {
        const agentName = availableAgents.find(a => a.id === rowAgentId)?.name || rowAgentId;
        await notifyConversationMessage({
          readMembers: () => fetcher(`${base}/rest/v1/dua_conversation_members?select=user_id&conversation_id=eq.${encodeURIComponent(conversationId)}&limit=100`, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(5000)]),
          }),
          conversation: { ...conv, owner_id: convOwnerId },
          conversationId,
          owner,
          content: text,
          messageId: Array.isArray(saved) ? saved[0]?.id : null,
          agentId: rowAgentId,
          agentName,
          env,
          fetcher,
          signal,
        });
      }
      return Array.isArray(saved) ? saved[0] : null;
    },
  };
}
