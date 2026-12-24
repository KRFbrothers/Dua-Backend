// Conversations and messages: the owner's relational chat history (dua_conversations, dua_messages).
//
// AUTH: every request goes through resolveOwner, which verifies the Supabase access token and
// admits only the owner (DUA_ALLOWED_EMAIL). Reads and writes use the USER's token with the anon key,
// so row level security decides every row (docs/MASTER_PLAN.md, owner decision 1), and every query
// also carries an explicit owner filter: a conversation the caller does not own is simply 404.
// The friends part (shared groups with people, DMs, group message alerts) was removed by owner
// decision on 2026-12-15. Old apps still read kind, peerId, mine and senderId, so they are returned
// as constants ('chat', null, true, null); the database columns behind them are no longer read.
//
// Messages are only read here. PR D saves them from /api/chat; an insert trigger keeps each
// conversation's last_message_at and last_message_preview current.
//
//   GET    /api/conversations?q=&kind=&archived=&limit=&offset=   -> { conversations, limit, offset, hasMore }
//   GET    /api/conversations/search?q=&includeArchived=&limit=&offset= -> { results, query, includeArchived, limit, offset, hasMore }
//   POST   /api/conversations  { id?, title?, agentId? } -> 201 { conversation }
//   GET    /api/conversations/:id/messages?limit=&before= -> { messages, hasMore }
//   POST   /api/conversations/:id/messages  { content }  -> 201 { message }
//   PATCH  /api/conversations/:id/messages/:msgId { content, truncateFollowing? } -> { message, truncatedCount }
//   DELETE /api/conversations/:id/messages/:msgId        -> 204
//   PUT    /api/conversations/:id/messages/:msgId/pin { pinned } -> { message }
//   GET    /api/conversations/:id/messages/:msgId/versions -> { versions }
//   PUT    /api/conversations/:id/messages/:msgId/versions/:versionId/select -> { message, version }
//   GET    /api/conversations/:id/pins                   -> { messages }
//   PUT    /api/conversations/:id/pin  { pinned }        -> { conversation }
//   PUT    /api/conversations/:id/archive  { archived }  -> { conversation }
//   POST   /api/conversations/:id/stop  { runId }       -> { stopped: true }
//   GET    /api/conversations/:id/export?format=markdown|json -> attachment
//   DELETE /api/conversations/:id                        -> 204
import { createUpstreamFailure, initOwnerSupabase, isPlainObject, readJsonBody } from './supabase-handler.mjs';
import { loadPrivacySafeMemories, formatMemories, triggerMemoryAutoExtraction } from './artifacts-memories.mjs';
import { triggerArtifactAutoSave } from './artifact-autosave.mjs';
import { API_ERRORS, logConfigError } from './error-catalog.mjs';
import { OFFICIAL_AGENT_ID, OFFICIAL_AGENT_NAME, OFFICIAL_AGENTS, duaAiOwnerId, isTeamAgentId, loadTeamAgents } from './agents-skills.mjs';
import { mentionsDisabled } from './kill-switches.mjs';
import { normalizeStoredSources } from './native-search.mjs';

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MENTION_MAX = 3;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const MAX_BODY = 16 * 1024;
const MAX_QUERY = 100;
const LIST = { default: 50, max: 100, maxOffset: 10000 };
const SEARCH = { default: 20, max: 100, maxOffset: 10000 };
const MESSAGES = { default: 200, max: 500 };
const PINS_LIMIT = 100;
const AVAILABLE_AGENTS_LIMIT = 200;
const ARCHIVED_FILTERS = ['false', 'true', 'all'];
const EXPORT_FORMATS = ['markdown', 'json'];
export const EXPORT_PAGE_SIZE = 500;
export const EXPORT_MAX_PAGES = 20;
export const EXPORT_MAX_BYTES = 10 * 1024 * 1024;
const SEARCH_ARCHIVE_MIGRATION = '202701080002_dua_conversation_search_archive';
const STOP_MIGRATION = '202701090003_dua_conversation_stopped_run';
// How often a running reply checks whether the owner pressed Stop (the engine's STOP_POLL_SECONDS).
export const STOP_POLL_MS = 2000;
export const CONVERSATION_COLUMNS = 'id,owner_id,agent_id,title,pinned,archived_at,last_message_preview,last_message_at,created_at';
export const MESSAGE_COLUMNS = 'id,conversation_id,agent_id,role,content,model,token_count,usage,status,sources,created_at';
export const MAX_MESSAGE_VERSIONS = 20;
const MESSAGE_VERSION_COLUMNS = 'id,message_id,version_number,content,model,token_count,usage,created_at';
const MAX_GROUP_MESSAGE = 4000;
// Only 'chat' is valid when kind is provided (DMs were removed on 2026-12-15).
const KINDS = ['chat'];
const FEATURE = 'Conversations';

// The second argument (the caller's id) is kept for callers; every row read here is the caller's own.
export const presentConversation = (row, _me) => ({
  id: row.id,
  // Constants for old apps: DMs and shared groups were removed (2026-12-15).
  kind: 'chat',
  peerId: null,
  ownerId: row.owner_id ?? null,
  mine: true,
  agentId: row.agent_id,
  title: row.title,
  pinned: row.pinned === true,
  archived: Boolean(row.archived_at),
  archivedAt: row.archived_at ?? null,
  lastMessagePreview: row.last_message_preview || '',
  lastMessageAt: row.last_message_at,
  createdAt: row.created_at,
});
const presentSearchResult = row => ({
  messageId: row.message_id,
  conversationId: row.conversation_id,
  conversationTitle: row.conversation_title || '',
  conversationAgentId: row.conversation_agent_id || OFFICIAL_AGENT_ID,
  archived: Boolean(row.conversation_archived_at),
  archivedAt: row.conversation_archived_at ?? null,
  role: row.role,
  agentId: row.agent_id ?? null,
  snippet: row.snippet || '',
  rank: typeof row.rank === 'number' && Number.isFinite(row.rank) ? row.rank : 0,
  createdAt: row.created_at,
});

/** Produces an ASCII-safe attachment filename for conversation exports. */
export function exportFilename(title, id, ext) {
  const slug = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const base = slug || `conversation-${String(id || '').slice(0, 8).toLowerCase()}`;
  return `${base}.${ext}`;
}

function formatConversationMarkdown(conversation, messages, exportedAt) {
  const lines = [
    `# ${conversation.title}`,
    '',
    `- Conversation ID: ${conversation.id}`,
    `- Agent: ${conversation.agentId}`,
    `- Created: ${conversation.createdAt}`,
    `- Archived: ${conversation.archivedAt || 'No'}`,
    `- Exported: ${exportedAt}`,
    '',
  ];
  for (const msg of messages) {
    const roleLabel = msg.role ? msg.role.charAt(0).toUpperCase() + msg.role.slice(1) : 'Message';
    const meta = [msg.agentId, msg.model].filter(Boolean).join(', ');
    const heading = meta ? `## ${roleLabel} (${meta}) — ${msg.createdAt}` : `## ${roleLabel} — ${msg.createdAt}`;
    lines.push('---', '', heading, '', msg.content || '', '');
  }
  return lines.join('\n');
}
const presentMessage = row => ({
  id: row.id,
  conversationId: row.conversation_id,
  agentId: row.agent_id ?? null,
  role: row.role,
  content: row.content,
  model: row.model ?? null,
  tokenCount: row.token_count ?? null,
  usage: row.usage ?? null,
  status: row.status === 'partial' ? 'partial' : 'completed',
  sources: row.sources ?? null,
  createdAt: row.created_at,
  // Constant for old apps: every message is the owner's or an agent's (shared groups were removed).
  senderId: null,
});
const presentPinnedMessage = row => ({
  ...presentMessage(row),
  pinned: row.pinned === true,
  pinnedAt: row.pinned_at ?? null,
});
const presentEditedMessage = row => ({
  ...presentMessage(row),
  editedAt: row.edited_at ?? null,
});
const presentMessageVersion = row => ({
  id: row.id,
  messageId: row.message_id,
  versionNumber: row.version_number,
  content: row.content,
  model: row.model ?? null,
  tokenCount: row.token_count ?? null,
  usage: row.usage ?? null,
  createdAt: row.created_at,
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
export const upstreamFailure = createUpstreamFailure({
  forbidden: 'This account cannot use conversations.',
  conflict: 'That conversation id is already used.',
  notFound: 'Conversations are not set up. Apply the dua-conversations-messages migration (see SUPABASE.md).',
  fallback: 'Conversations are temporarily unavailable. Retry.',
});

/** Builds the conversation row to insert from the request body, or returns an error message. */
function conversationRow(data, ownerId) {
  if (!isPlainObject(data)) return { error: 'Invalid request.' };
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
  if (parts[0] !== 'api' || parts[1] !== 'conversations' || parts.length > 8 || parts.length === 7) return noStore('Not found.', 404);
  const id = parts[2] || '';
  const action = parts[3] || '';
  const subId = parts[4] || '';
  const tailAction = parts[5] || '';
  const versionId = parts[6] || '';
  const versionAction = parts[7] || '';
  const isSearchRoute = parts.length === 3 && id === 'search';
  if (parts.length >= 3 && !isSearchRoute && !UUID.test(id)) return noStore('Not found.', 404);
  if (parts.length === 4 && !['messages', 'pin', 'pins', 'agents', 'archive', 'export', 'stop'].includes(action)) return noStore('Not found.', 404);
  if (parts.length === 5 && !((action === 'agents' && AGENT_ID.test(subId)) || (action === 'messages' && UUID.test(subId)))) return noStore('Not found.', 404);
  if (parts.length === 6 && !(action === 'messages' && UUID.test(subId) && ['pin', 'versions'].includes(tailAction))) return noStore('Not found.', 404);
  if (parts.length === 8 && !(action === 'messages' && UUID.test(subId) && tailAction === 'versions' && UUID.test(versionId) && versionAction === 'select')) return noStore('Not found.', 404);
  const allowed = parts.length === 2 ? ['GET', 'POST'] :
    isSearchRoute ? ['GET'] :
    parts.length === 3 ? ['PUT', 'DELETE'] :
    parts.length === 4 ? (
      action === 'messages' ? ['GET', 'POST', 'DELETE'] :
      action === 'pin' || action === 'archive' ? ['PUT'] :
      action === 'pins' || action === 'export' ? ['GET'] :
      action === 'stop' ? ['POST'] :
      ['GET', 'POST']
    ) :
    parts.length === 5 ? (action === 'messages' ? ['DELETE', 'PATCH'] : ['DELETE']) :
    parts.length === 6 ? (tailAction === 'pin' ? ['PUT'] : ['GET']) :
    ['PUT'];
  if (!allowed.includes(request.method)) return noStore('Method not allowed.', 405);

  const ctx = await initOwnerSupabase(request, { env, fetcher, feature: FEATURE });
  if (ctx.response) return ctx.response;
  const { owner, db, rest, ownerFilter, rowsOf } = ctx;
  const conversationFilter = `id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`;

  try {
    if (isSearchRoute) {
      const params = url.searchParams;
      const rawQuery = params.get('q');
      const q = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      if (!q || q.length > MAX_QUERY) return noStore('Invalid q.', 400);
      const rawIncludeArchived = params.get('includeArchived');
      if (rawIncludeArchived !== null && rawIncludeArchived !== '' && rawIncludeArchived !== 'true' && rawIncludeArchived !== 'false') {
        return noStore('Invalid includeArchived.', 400);
      }
      const includeArchived = rawIncludeArchived === 'true';
      const limit = integerParam(params, 'limit', SEARCH.default, 1, SEARCH.max);
      if (limit === null) return noStore('Invalid limit.', 400);
      const offset = integerParam(params, 'offset', 0, 0, SEARCH.maxOffset);
      if (offset === null) return noStore('Invalid offset.', 400);
      const response = await rest('rpc/dua_search_messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          p_query: q,
          p_include_archived: includeArchived,
          p_limit: limit + 1,
          p_offset: offset,
        }),
      });
      if (response.status === 400 || response.status === 404) {
        return noStore(`Conversation search is not set up. Apply the ${SEARCH_ARCHIVE_MIGRATION} migration.`, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid search result.`, 502);
      return ok({
        results: rows.slice(0, limit).map(presentSearchResult),
        query: q,
        includeArchived,
        limit,
        offset,
        hasMore: rows.length > limit,
      });
    }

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
      const rawArchived = params.get('archived');
      const archived = rawArchived === null || rawArchived === '' ? 'false' : rawArchived;
      if (!ARCHIVED_FILTERS.includes(archived)) return noStore('Invalid archived.', 400);
      const search = pattern ? `&title=ilike.${encodeURIComponent(pattern)}` : '';
      const archivedFilter = archived === 'false' ? '&archived_at=is.null'
        : archived === 'true' ? '&archived_at=not.is.null' : '';
      const response = await db('dua_conversations',
        `?select=${CONVERSATION_COLUMNS}&${ownerFilter}${archivedFilter}${search}&order=pinned.desc,last_message_at.desc,id.desc&limit=${limit + 1}&offset=${offset}`,
        { method: 'GET' });
      if (response.status === 400) {
        return noStore(`Conversation archiving is not set up. Apply the ${SEARCH_ARCHIVE_MIGRATION} migration.`, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      return ok({ conversations: rows.slice(0, limit).map(conversation => presentConversation(conversation, owner.user.id)), limit, offset, hasMore: rows.length > limit });
    }

    if (parts.length === 2) {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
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

    // A conversation this account owns; anything else is 404.
    const visibleConversation = async () => {
      const found = await db('dua_conversations', `?select=id,owner_id,title&${conversationFilter}&limit=1`, { method: 'GET' });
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
        `?select=${MESSAGE_COLUMNS},pinned,pinned_at&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${messageOwnerFilter}&pinned=eq.true&order=pinned_at.desc,created_at.desc&limit=${PINS_LIMIT}`,
        { method: 'GET' });
      if (response.status === 400 || response.status === 404) {
        logConfigError({ code: 'MESSAGE_PINNING_UNAVAILABLE', migration: 'dua-messages-pin-delete' });
        return noStore(API_ERRORS.messagePinningUnavailable, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      return ok({ messages: rows.map(presentPinnedMessage) });
    }

    if (action === 'messages' && parts.length === 8 && tailAction === 'versions' && versionAction === 'select' && request.method === 'PUT') {
      const convId = id.toLowerCase();
      const msgId = subId.toLowerCase();
      const verId = versionId.toLowerCase();
      const targetRes = await db('dua_messages',
        `?select=id,role&id=eq.${encodeURIComponent(msgId)}&conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}&limit=1`,
        { method: 'GET' });
      if (!targetRes.ok) return upstreamFailure(targetRes.status);
      const targetRows = await rowsOf(targetRes);
      if (!targetRows || !targetRows.length) return noStore('That message was not found.', 404);
      if (targetRows[0].role !== 'assistant') return noStore('Only assistant messages have reply versions.', 400);

      const verRes = await db('dua_message_versions',
        `?select=${MESSAGE_VERSION_COLUMNS}&id=eq.${encodeURIComponent(verId)}&message_id=eq.${encodeURIComponent(msgId)}&${ownerFilter}&limit=1`,
        { method: 'GET' });
      if (verRes.status === 404) {
        return noStore('Message versions are not set up. Apply the 202701080001_dua_message_versions_edit migration.', 503);
      }
      if (!verRes.ok) return upstreamFailure(verRes.status);
      const verRows = await rowsOf(verRes);
      if (!verRows || !verRows.length) return noStore('That message version was not found.', 404);
      const selected = verRows[0];

      const patchRes = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},edited_at&id=eq.${encodeURIComponent(msgId)}&conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({
            content: selected.content,
            model: selected.model ?? null,
            token_count: selected.token_count ?? null,
            usage: selected.usage ?? null,
          }),
        });
      if (patchRes.status === 400 || patchRes.status === 404) {
        return noStore('Message versions are not set up. Apply the 202701080001_dua_message_versions_edit migration.', 503);
      }
      if (!patchRes.ok) return upstreamFailure(patchRes.status);
      const updatedRows = await rowsOf(patchRes);
      if (!updatedRows || !updatedRows.length) return noStore('That message was not found.', 404);
      return ok({ message: presentEditedMessage(updatedRows[0]), version: presentMessageVersion(selected) });
    }

    if (action === 'messages' && parts.length === 6 && tailAction === 'versions' && request.method === 'GET') {
      const convId = id.toLowerCase();
      const msgId = subId.toLowerCase();
      const targetRes = await db('dua_messages',
        `?select=id,role&id=eq.${encodeURIComponent(msgId)}&conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}&limit=1`,
        { method: 'GET' });
      if (!targetRes.ok) return upstreamFailure(targetRes.status);
      const targetRows = await rowsOf(targetRes);
      if (!targetRows || !targetRows.length) return noStore('That message was not found.', 404);

      const verRes = await db('dua_message_versions',
        `?select=${MESSAGE_VERSION_COLUMNS}&message_id=eq.${encodeURIComponent(msgId)}&${ownerFilter}&order=version_number.asc&limit=${MAX_MESSAGE_VERSIONS}`,
        { method: 'GET' });
      if (verRes.status === 404) {
        return noStore('Message versions are not set up. Apply the 202701080001_dua_message_versions_edit migration.', 503);
      }
      if (!verRes.ok) return upstreamFailure(verRes.status);
      const verRows = await rowsOf(verRes);
      if (!verRows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      return ok({ versions: verRows.map(presentMessageVersion) });
    }

    if (action === 'messages' && parts.length === 6 && tailAction === 'pin' && request.method === 'PUT') {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || typeof data.pinned !== 'boolean') return noStore('Invalid pinned.', 400);
      const response = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},pinned,pinned_at&id=eq.${encodeURIComponent(subId.toLowerCase())}&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${ownerFilter}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ pinned: data.pinned, pinned_at: data.pinned ? new Date().toISOString() : null }),
        });
      if (response.status === 400 || response.status === 404) {
        logConfigError({ code: 'MESSAGE_PINNING_UNAVAILABLE', migration: 'dua-messages-pin-delete' });
        return noStore(API_ERRORS.messagePinningUnavailable, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That message was not found.', 404);
      return ok({ message: presentPinnedMessage(rows[0]) });
    }

    if (action === 'messages' && parts.length === 5 && request.method === 'PATCH') {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || Object.keys(data).some(key => key !== 'content' && key !== 'truncateFollowing')) {
        return noStore('Invalid request.', 400);
      }
      const content = typeof data.content === 'string' ? data.content.trim() : '';
      if (!content || content.length > MAX_GROUP_MESSAGE) {
        return noStore(`Write a message of 1 to ${MAX_GROUP_MESSAGE} characters.`, 400);
      }
      if (data.truncateFollowing !== undefined && typeof data.truncateFollowing !== 'boolean') {
        return noStore('Invalid truncateFollowing.', 400);
      }
      const truncateFollowing = data.truncateFollowing === true;
      const convId = id.toLowerCase();
      const msgId = subId.toLowerCase();

      const targetRes = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},edited_at&id=eq.${encodeURIComponent(msgId)}&conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}&limit=1`,
        { method: 'GET' });
      if (targetRes.status === 400 || targetRes.status === 404) {
        return noStore('Message editing is not set up. Apply the 202701080001_dua_message_versions_edit migration.', 503);
      }
      if (!targetRes.ok) return upstreamFailure(targetRes.status);
      const targetRows = await rowsOf(targetRes);
      if (!targetRows || !targetRows.length) return noStore('That message was not found.', 404);
      const target = targetRows[0];
      if (target.role !== 'user') return noStore('Only user messages can be edited.', 400);

      const editedAt = new Date().toISOString();
      const updateRes = await db('dua_messages',
        `?select=${MESSAGE_COLUMNS},edited_at&id=eq.${encodeURIComponent(msgId)}&conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({ content, edited_at: editedAt }),
        });
      if (updateRes.status === 400 || updateRes.status === 404) {
        return noStore('Message editing is not set up. Apply the 202701080001_dua_message_versions_edit migration.', 503);
      }
      if (!updateRes.ok) return upstreamFailure(updateRes.status);
      const updatedRows = await rowsOf(updateRes);
      if (!updatedRows || !updatedRows.length) return noStore('That message was not found.', 404);

      let truncatedCount = 0;
      if (truncateFollowing) {
        const newerFilter = `(created_at.gt."${target.created_at}",and(created_at.eq."${target.created_at}",id.gt.${msgId}))`;
        const delRes = await db('dua_messages',
          `?conversation_id=eq.${encodeURIComponent(convId)}&${ownerFilter}&or=${encodeURIComponent(newerFilter)}`,
          {
            method: 'DELETE',
            headers: { Prefer: 'return=representation' },
          });
        if (!delRes.ok) return upstreamFailure(delRes.status);
        const removed = await rowsOf(delRes);
        truncatedCount = Array.isArray(removed) ? removed.length : 0;
      }

      return ok({ message: presentEditedMessage(updatedRows[0]), truncatedCount });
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
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      const content = isPlainObject(data) && typeof data.content === 'string' ? data.content.trim() : '';
      if (!content || content.length > MAX_GROUP_MESSAGE || (isPlainObject(data) && Object.keys(data).some(key => key !== 'content'))) {
        return noStore(`Write a message of 1 to ${MAX_GROUP_MESSAGE} characters.`, 400);
      }
      const conversation = await visibleConversation();
      const response = await db('dua_messages', `?select=${MESSAGE_COLUMNS}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ conversation_id: id.toLowerCase(), owner_id: conversation.owner_id, role: 'user', content }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const stored = (await rowsOf(response))?.[0];
      if (!stored) return noStore(`${FEATURE} did not confirm the save.`, 502);
      return ok({ message: presentMessage(stored) }, 201);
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
      // Every message of a conversation carries its owner's id (composite foreign key): the caller's.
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
      const found = await db('dua_conversations', `?select=id&${conversationFilter}&limit=1`, { method: 'GET' });
      if (!found.ok) return upstreamFailure(found.status);
      const conversation = await rowsOf(found);
      if (!conversation) return noStore(`${FEATURE} returned an invalid list.`, 502);
      if (!conversation.length) return noStore('That conversation was not found.', 404);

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
        const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
        if (invalid) return invalid;
        if (!isPlainObject(data) || typeof data.agentId !== 'string' || !AGENT_ID.test(data.agentId)) {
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

    if (action === 'archive') {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || Object.keys(data).some(k => k !== 'archived') || typeof data.archived !== 'boolean') {
        return noStore('Invalid archived.', 400);
      }
      const response = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&${conversationFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ archived_at: data.archived ? new Date().toISOString() : null }),
      });
      if (response.status === 400 || response.status === 404) {
        return noStore(`Conversation archiving is not set up. Apply the ${SEARCH_ARCHIVE_MIGRATION} migration.`, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That conversation was not found.', 404);
      return ok({ conversation: presentConversation(rows[0], owner.user.id) });
    }

    // Stop: names the run to end. The process writing that reply polls this value (watchStoppedRun here,
    // agent_context.run_stopped in the engine), because it may be another instance than this one.
    if (action === 'stop') {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || Object.keys(data).some(k => k !== 'runId') || typeof data.runId !== 'string' || !UUID.test(data.runId)) {
        return noStore('Invalid runId.', 400);
      }
      const response = await db('dua_conversations', `?select=id&${conversationFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ stopped_run_id: data.runId.toLowerCase() }),
      });
      if (response.status === 400 || response.status === 404) {
        return noStore(`Stopping a reply is not set up. Apply the ${STOP_MIGRATION} migration.`, 503);
      }
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That conversation was not found.', 404);
      return ok({ stopped: true });
    }

    if (action === 'export') {
      const rawFormat = url.searchParams.get('format');
      const format = rawFormat === null || rawFormat === '' ? 'markdown' : rawFormat.toLowerCase();
      if (!EXPORT_FORMATS.includes(format)) return noStore('Invalid format.', 400);
      const found = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&${conversationFilter}&limit=1`, { method: 'GET' });
      if (found.status === 400) {
        return noStore(`Conversation archiving is not set up. Apply the ${SEARCH_ARCHIVE_MIGRATION} migration.`, 503);
      }
      if (!found.ok) return upstreamFailure(found.status);
      const convRows = await rowsOf(found);
      if (!convRows) return noStore(`${FEATURE} returned an invalid list.`, 502);
      if (!convRows.length) return noStore('That conversation was not found.', 404);
      const conversation = presentConversation(convRows[0], owner.user.id);
      const messageOwnerFilter = `owner_id=eq.${encodeURIComponent(convRows[0].owner_id)}`;
      const allMessages = [];
      let approxBytes = 0;
      for (let page = 0; page < EXPORT_MAX_PAGES; page++) {
        const pageLimit = page === EXPORT_MAX_PAGES - 1 ? EXPORT_PAGE_SIZE + 1 : EXPORT_PAGE_SIZE;
        const pageOffset = page * EXPORT_PAGE_SIZE;
        const msgRes = await db('dua_messages',
          `?select=${MESSAGE_COLUMNS}&conversation_id=eq.${encodeURIComponent(id.toLowerCase())}&${messageOwnerFilter}&order=created_at.asc,id.asc&limit=${pageLimit}&offset=${pageOffset}`,
          { method: 'GET' });
        if (!msgRes.ok) return upstreamFailure(msgRes.status);
        const msgRows = await rowsOf(msgRes);
        if (!msgRows) return noStore(`${FEATURE} returned an invalid list.`, 502);
        if (msgRows.length > EXPORT_PAGE_SIZE) {
          return noStore('Conversation export exceeds the maximum message limit.', 413);
        }
        for (const row of msgRows) {
          approxBytes += Buffer.byteLength(row.content || '', 'utf8') + 256;
          if (approxBytes > EXPORT_MAX_BYTES) {
            return noStore('Conversation export exceeds the maximum size limit.', 413);
          }
          allMessages.push(presentMessage(row));
        }
        if (msgRows.length < EXPORT_PAGE_SIZE) break;
      }
      const exportedAt = new Date().toISOString();
      const isJson = format === 'json';
      const body = isJson
        ? JSON.stringify({ exportedAt, conversation, messages: allMessages }, null, 2)
        : formatConversationMarkdown(conversation, allMessages, exportedAt);
      if (Buffer.byteLength(body, 'utf8') > EXPORT_MAX_BYTES) {
        return noStore('Conversation export exceeds the maximum size limit.', 413);
      }
      const filename = exportFilename(conversation.title, conversation.id, isJson ? 'json' : 'md');
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
        },
      });
    }

    if (action === 'pin') {
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || typeof data.pinned !== 'boolean') return noStore('Invalid pinned.', 400);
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
      const { data, response: invalid } = await readJsonBody(request, MAX_BODY);
      if (invalid) return invalid;
      if (!isPlainObject(data) || Object.keys(data).some(k => k !== 'title') || typeof data.title !== 'string') {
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
 * Aborts `signal` once the owner stops run `runId` of this conversation (POST /api/conversations/:id/stop).
 * A closed connection is not enough: it does not reliably reach this process. A failed read means "not
 * stopped"; a 400 (column not migrated yet) ends the watch. Call end() when the reply is finished.
 */
export function watchStoppedRun({ db, conversationId, ownerFilter, runId, pollMs = STOP_POLL_MS }) {
  const stop = new AbortController();
  let ended = false;
  let timer;
  const check = async () => {
    try {
      const response = await db('dua_conversations',
        `?select=stopped_run_id&id=eq.${encodeURIComponent(conversationId)}&${ownerFilter}&limit=1`, { method: 'GET' });
      if (response.status === 400) return;
      const rows = response.ok ? await response.json() : null;
      if (ended) return;
      if (Array.isArray(rows) && rows[0]?.stopped_run_id === runId) { stop.abort(); return; }
    } catch { /* A read that failed says nothing about Stop: try again. */ }
    if (!ended) schedule();
  };
  const schedule = () => { timer = setTimeout(check, pollMs); timer.unref?.(); };
  schedule();
  return { signal: stop.signal, end() { ended = true; clearTimeout(timer); } };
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
export async function loadAvailableAgents({ base, headers, ownerId, aiOwnerId = null, teamAgents = [], includePrompt = true, fetcher = fetch, signal = null }) {
  // Team agents (rows from loadTeamAgents) join every list; the owner's own agent with the same id wins.
  // Await teamAgents only when merging so callers can run loadTeamAgents and dua_agents concurrently.
  const withTeam = async list => {
    const resolved = await Promise.resolve(teamAgents).catch(() => []);
    const team = (Array.isArray(resolved) ? resolved : [])
      .filter(r => r && r.id && r.id !== OFFICIAL_AGENT_ID)
      .map(r => ({ id: r.id, name: r.name, mode: r.mode || 'auto', systemPrompt: r.system_prompt || '', kind: 'team' }));
    for (const t of team) if (!list.some(a => a.id === t.id)) list.push(t);
    return list;
  };
  const official = [
    { id: OFFICIAL_AGENT_ID, name: OFFICIAL_AGENT_NAME, mode: 'agent', systemPrompt: '' },
  ];
  const officialOnly = async () => Object.defineProperty(await withTeam([...official]), 'customUnavailable', { value: true });
  if (!base || !headers || !ownerId) return officialOnly();

  const select = includePrompt ? 'id,name,mode,system_prompt' : 'id,name,mode';
  try {
    const res = await fetcher(`${base}/rest/v1/dua_agents?select=${select}&owner_id=eq.${encodeURIComponent(ownerId)}&order=pinned.desc,updated_at.desc,id.asc&limit=${AVAILABLE_AGENTS_LIMIT}`, {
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
      systemPrompt: includePrompt ? (r.system_prompt || '') : '',
    }));
    const merged = [...official];
    // Dua AI is customized only by its owner (DUA_AI_OWNER_USER_ID); anyone else's dua-ai row is ignored.
    const customizesOfficial = !!aiOwnerId && String(ownerId).toLowerCase() === aiOwnerId;
    for (const c of custom) {
      const idx = merged.findIndex(o => o.id === c.id);
      if (idx >= 0) { if (customizesOfficial) merged[idx] = { ...merged[idx], ...c }; }
      else merged.push(c);
    }
    return await withTeam(merged);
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

/**
 * PR D + PR G: Chat persistence and multi-agent group chat orchestration for relational conversations.
 * Verifies the owner session, conversation ownership and agent_id, and resolves target agents
 * (@mention or group members). Nothing is written here: the caller runs its remaining checks, then
 * calls saveUserMessage() just before generation, and commitAssistantMessage() after the reply.
 */
export async function prepareConversationChat(request, data, { env = process.env, fetcher = fetch, auth = null } = {}) {
  const conversationId = (data.conversation_id || data.conversationId)?.toLowerCase();
  if (!conversationId || !UUID.test(conversationId)) {
    throw Object.assign(new Error('Invalid conversation_id.'), { status: 400 });
  }
  const rawRerun = data.rerun_message_id ?? data.rerunMessageId;
  const rawRegenerate = data.regenerate_message_id ?? data.regenerateMessageId;
  const rerunMessageId = typeof rawRerun === 'string' && rawRerun ? rawRerun.toLowerCase() : null;
  const regenerateMessageId = typeof rawRegenerate === 'string' && rawRegenerate ? rawRegenerate.toLowerCase() : null;
  if (rawRerun !== undefined && (!rerunMessageId || !UUID.test(rerunMessageId))) {
    throw Object.assign(new Error('Invalid rerun_message_id.'), { status: 400 });
  }
  if (rawRegenerate !== undefined && (!regenerateMessageId || !UUID.test(regenerateMessageId))) {
    throw Object.assign(new Error('Invalid regenerate_message_id.'), { status: 400 });
  }
  if (rerunMessageId && regenerateMessageId) {
    throw Object.assign(new Error('Choose rerun_message_id or regenerate_message_id, not both.'), { status: 400 });
  }

  const ctx = await initOwnerSupabase(request, { env, fetcher, feature: FEATURE, auth });
  if (ctx.response) {
    throw Object.assign(new Error(ctx.error.message), { status: ctx.error.status });
  }
  const { owner, base, headers, db } = ctx;

  const me = owner.user.id.toLowerCase();
  // Every read and write below is the caller's own (owner filter, caller's token).
  const convOwnerId = me;
  const ownerFilter = `owner_id=eq.${encodeURIComponent(convOwnerId)}`;
  const lastUserTurn = data.messages?.at(-1);
  const userContent = lastUserTurn?.text || '';
  const aiOwnerId = duaAiOwnerId(env);
  const secondaryController = new AbortController();
  const secondarySignal = request.signal
    ? AbortSignal.any([request.signal, secondaryController.signal])
    : secondaryController.signal;

  const temporary = data.temporary === true;
  const useMemory = data.useMemory !== false && !temporary;

  // Start all independent PostgREST reads concurrently after owner verification succeeds.
  // Only the caller's own conversation: anything else is 404 (shared groups were removed on 2026-12-15).
  const convPromise = db('dua_conversations', `?select=id,owner_id,agent_id,title&id=eq.${encodeURIComponent(conversationId)}&owner_id=eq.${encodeURIComponent(me)}&limit=1`, {
    method: 'GET',
  });
  // Phase 3: privacy-safe memories ('global' + 'group:<conversationId>' only; never leaks other threads).
  const memoriesPromise = useMemory
    ? loadPrivacySafeMemories({
        base, headers, ownerId: convOwnerId, conversationId, fetcher,
        signal: secondarySignal, limit: 10, query: userContent,
      })
    : Promise.resolve([]);
  // Phase 4A + Phase 5: assigned group agents for this conversation.
  const assignedAgentsPromise = (async () => {
    try {
      const membershipFilter = `conversation_id=eq.${encodeURIComponent(conversationId)}&${ownerFilter}`;
      const agentPath = `/rest/v1/dua_conversation_agents?select=agent_id&${membershipFilter}&order=added_at.asc`;
      const groupRes = await fetcher(`${base}${agentPath}`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.any([secondarySignal, AbortSignal.timeout(5000)]),
      });
      if (!groupRes.ok) return [];
      const gRows = await groupRes.json().catch(() => []);
      return Array.isArray(gRows) ? gRows.map(r => r.agent_id) : [];
    } catch {
      return [];
    }
  })();
  // Team agents (A3): only the Dua AI owner skips the read: their own rows already hold them.
  const teamAgentsPromise = aiOwnerId && aiOwnerId !== convOwnerId
    ? loadTeamAgents({ env, fetcher, signal: secondarySignal })
    : [];
  const availableAgentsPromise = loadAvailableAgents({
    base, headers, ownerId: convOwnerId, aiOwnerId, teamAgents: teamAgentsPromise, includePrompt: false, fetcher, signal: secondarySignal,
  });

  // Fail closed on conversation lookup first; discard and cancel secondary reads on failure or 404.
  let found;
  try {
    found = await convPromise;
  } catch (error) {
    secondaryController.abort();
    throw error;
  }
  if (!found.ok) {
    secondaryController.abort();
    const failure = upstreamFailure(found.status);
    const body = await failure.json().catch(() => ({}));
    throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
  }
  const convRows = await found.json().catch(() => null);
  if (!Array.isArray(convRows) || convRows.length === 0) {
    secondaryController.abort();
    throw Object.assign(new Error('That conversation was not found.'), { status: 404 });
  }
  const conv = convRows[0];
  let regenerateTarget = null;
  const targetMessageId = rerunMessageId || regenerateMessageId;
  if (targetMessageId) {
    const selectCols = regenerateMessageId ? `${MESSAGE_COLUMNS},trace_id` : 'id,role';
    const msgRes = await db('dua_messages',
      `?select=${selectCols}&id=eq.${encodeURIComponent(targetMessageId)}&conversation_id=eq.${encodeURIComponent(conversationId)}&${ownerFilter}&limit=1`,
      { method: 'GET' });
    if (!msgRes.ok) {
      secondaryController.abort();
      const failure = upstreamFailure(msgRes.status);
      const body = await failure.json().catch(() => ({}));
      throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
    }
    const msgRows = await msgRes.json().catch(() => null);
    if (!Array.isArray(msgRows) || msgRows.length === 0) {
      secondaryController.abort();
      throw Object.assign(new Error('That message was not found.'), { status: 404 });
    }
    const targetRow = msgRows[0];
    if (rerunMessageId && targetRow.role !== 'user') {
      secondaryController.abort();
      throw Object.assign(new Error('rerun_message_id must refer to a user message.'), { status: 400 });
    }
    if (regenerateMessageId && targetRow.role !== 'assistant') {
      secondaryController.abort();
      throw Object.assign(new Error('regenerate_message_id must refer to an assistant message.'), { status: 400 });
    }
    if (regenerateMessageId) regenerateTarget = targetRow;
  }
  const requestedAgentId = data.agent_id || data.agentId || null;
  const primaryFallbackAgentId = requestedAgentId || regenerateTarget?.agent_id || conv.agent_id || OFFICIAL_AGENT_ID;

  const [memRows, assignedAgentIds, availableAgents] = await Promise.all([
    memoriesPromise,
    assignedAgentsPromise,
    availableAgentsPromise,
  ]);
  const memText = formatMemories(memRows);
  if (memText) {
    data.memory = data.memory ? `${data.memory}\n\n${memText}` : memText;
  }
  if (requestedAgentId && !availableAgents.some(agent => agent.id === requestedAgentId)) {
    // A custom agent cannot be confirmed while dua_agents is unreadable: retryable, not the caller's fault.
    if (availableAgents.customUnavailable) {
      throw Object.assign(new Error(`${FEATURE} are temporarily unavailable. Retry.`), { status: 503 });
    }
    throw Object.assign(new Error('Unknown agent_id.'), { status: 400 });
  }

  // Parse @mentions unless disabled, and cap them in the order they appear in the turn.
  const mentionedAgents = (mentionsDisabled(env) ? [] : parseMentions(userContent, availableAgents)).slice(0, MENTION_MAX);

  let targetAgents = [];
  if (regenerateTarget) {
    const regenAgentId = requestedAgentId || regenerateTarget.agent_id || primaryFallbackAgentId;
    targetAgents = [availableAgents.find(a => a.id === regenAgentId) || { id: regenAgentId, name: regenAgentId, systemPrompt: '' }];
  } else if (mentionedAgents.length > 0) {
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

  // Lazy-load system_prompt only for resolved non-team target agents (at most 3 rows).
  const customizesOfficial = !!aiOwnerId && convOwnerId === aiOwnerId;
  const promptIds = [...new Set(
    targetAgents
      .filter(a => a && a.kind !== 'team' && AGENT_ID.test(a.id) && (a.id !== OFFICIAL_AGENT_ID || customizesOfficial))
      .map(a => a.id)
  )].slice(0, MENTION_MAX);
  if (promptIds.length > 0 && !availableAgents.customUnavailable) {
    // The target agents' instructions must be read: a failed read is retryable, never a reply without them.
    const promptUnavailable = reason => {
      console.error('[dua-chat] agent system_prompt load failed', reason);
      return Object.assign(new Error(`${FEATURE} are temporarily unavailable. Retry.`), { status: 503 });
    };
    let promptRes;
    try {
      const idList = promptIds.map(encodeURIComponent).join(',');
      promptRes = await fetcher(
        `${base}/rest/v1/dua_agents?select=id,system_prompt&owner_id=eq.${encodeURIComponent(convOwnerId)}&id=in.(${idList})&limit=${MENTION_MAX}`,
        {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: request.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
        }
      );
    } catch (error) {
      throw promptUnavailable(error?.name || 'Error');
    }
    if (!promptRes.ok) throw promptUnavailable(promptRes.status);
    const promptRows = await promptRes.json().catch(() => null);
    if (!Array.isArray(promptRows)) throw promptUnavailable('invalid response');
    const promptMap = new Map(promptRows.map(r => [r.id, r.system_prompt || '']));
    targetAgents = targetAgents.map(a => (
      a && a.kind !== 'team' && promptMap.has(a.id)
        ? { ...a, systemPrompt: promptMap.get(a.id) }
        : a
    ));
  }

  const isMultiAgent = targetAgents.length > 1;
  const agentId = targetAgents[0]?.id || primaryFallbackAgentId;

  const skipUserSave = Boolean(rerunMessageId || regenerateMessageId);
  const userRow = {
    conversation_id: conversationId,
    owner_id: convOwnerId,
    agent_id: null,
    role: 'user',
    content: userContent,
  };
  let userSaved = null;
  // Writes the user's turn once; later calls reuse the same result. Skipped for rerun/regenerate.
  const saveUserMessage = signal => {
    if (skipUserSave) return Promise.resolve();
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
    // An @mentioned agent's reply carries its name, so a mention inside a Dua AI chat shows who answered.
    labelReplies: !regenerateTarget && mentionedAgents.length > 0,
    watchStop: (runId, pollMs) => watchStoppedRun({ db, conversationId, ownerFilter, runId, pollMs }),
    saveUserMessage,
    async commitAssistantMessage({ text, model, usage = null, agentId: messageAgentId = null, status = 'completed', sources = null }, signal) {
      const messageStatus = status === 'partial' ? 'partial' : 'completed';
      // Partial commits happen after a client abort or stream failure, so use a fresh bounded timeout
      // signal instead of composing with an already-aborted request signal.
      const buildCommitSignal = () => (
        messageStatus === 'partial'
          ? AbortSignal.timeout(15000)
          : AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)])
      );
      await saveUserMessage(buildCommitSignal());
      const rowAgentId = messageAgentId || agentId;
      const tokenCount = usageTokenCount(usage);
      const modelStr = model ? String(model).slice(0, 120) : null;
      const usageObj = usage && typeof usage === 'object' ? usage : null;
      const storedSources = normalizeStoredSources(sources);
      const writeSignal = buildCommitSignal();

      let saved = null;
      if (regenerateTarget) {
        const verListRes = await fetcher(
          `${base}/rest/v1/dua_message_versions?select=id,version_number,content&message_id=eq.${encodeURIComponent(regenerateMessageId)}&${ownerFilter}&order=version_number.asc&limit=${MAX_MESSAGE_VERSIONS + 1}`,
          { method: 'GET', headers, redirect: 'error', signal: writeSignal },
        );
        if (!verListRes.ok) {
          const failure = upstreamFailure(verListRes.status);
          const body = await failure.json().catch(() => ({}));
          throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
        }
        const existingVersions = await verListRes.json().catch(() => null);
        if (!Array.isArray(existingVersions)) {
          throw Object.assign(new Error(`${FEATURE} returned an invalid list.`), { status: 502 });
        }

        let nextVersionNumber = existingVersions.length ? existingVersions.at(-1).version_number + 1 : 1;
        const alreadyArchived = existingVersions.some(v => v.content === regenerateTarget.content);
        const insertedVersions = [...existingVersions];

        const insertVersion = async versionRow => {
          const res = await fetcher(`${base}/rest/v1/dua_message_versions`, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
            body: JSON.stringify(versionRow),
            redirect: 'error',
            signal: writeSignal,
          });
          if (!res.ok) {
            const failure = upstreamFailure(res.status);
            const body = await failure.json().catch(() => ({}));
            throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
          }
          const rows = await res.json().catch(() => null);
          if (Array.isArray(rows) && rows[0]) insertedVersions.push(rows[0]);
        };

        if (!alreadyArchived) {
          await insertVersion({
            owner_id: convOwnerId,
            message_id: regenerateMessageId,
            version_number: nextVersionNumber,
            content: regenerateTarget.content,
            model: regenerateTarget.model ?? null,
            token_count: regenerateTarget.token_count ?? null,
            usage: regenerateTarget.usage ?? null,
            trace_id: regenerateTarget.trace_id ?? null,
          });
          nextVersionNumber += 1;
        }

        await insertVersion({
          owner_id: convOwnerId,
          message_id: regenerateMessageId,
          version_number: nextVersionNumber,
          content: text,
          model: modelStr,
          token_count: tokenCount,
          usage: usageObj,
          trace_id: null,
        });

        // Cap stored versions per assistant message to prevent unbounded growth.
        if (insertedVersions.length > MAX_MESSAGE_VERSIONS) {
          const overflowIds = insertedVersions
            .sort((a, b) => a.version_number - b.version_number)
            .slice(0, insertedVersions.length - MAX_MESSAGE_VERSIONS)
            .map(v => v.id)
            .filter(Boolean);
          if (overflowIds.length > 0) {
            await fetcher(
              `${base}/rest/v1/dua_message_versions?id=in.(${overflowIds.map(encodeURIComponent).join(',')})&message_id=eq.${encodeURIComponent(regenerateMessageId)}&${ownerFilter}`,
              { method: 'DELETE', headers: { ...headers, Prefer: 'return=minimal' }, redirect: 'error', signal: writeSignal },
            ).catch(() => {});
          }
        }

        const patchRes = await fetcher(
          `${base}/rest/v1/dua_messages?select=${MESSAGE_COLUMNS},edited_at&id=eq.${encodeURIComponent(regenerateMessageId)}&conversation_id=eq.${encodeURIComponent(conversationId)}&${ownerFilter}`,
          {
            method: 'PATCH',
            headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
            body: JSON.stringify({
              content: text,
              model: modelStr,
              token_count: tokenCount,
              usage: usageObj,
              edited_at: new Date().toISOString(),
            }),
            redirect: 'error',
            signal: writeSignal,
          },
        );
        if (!patchRes.ok) {
          const failure = upstreamFailure(patchRes.status);
          const body = await failure.json().catch(() => ({}));
          throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
        }
        saved = await patchRes.json().catch(() => null);
      } else {
        const assistantRow = {
          conversation_id: conversationId,
          owner_id: convOwnerId,
          agent_id: rowAgentId,
          role: 'assistant',
          content: text,
          model: modelStr,
          token_count: tokenCount,
          usage: usageObj,
          status: messageStatus,
          ...(storedSources ? { sources: storedSources } : {}),
        };
        const postAssistantRow = row => fetcher(`${base}/rest/v1/dua_messages`, {
          method: 'POST',
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify(row),
          redirect: 'error',
          signal: writeSignal,
        });
        let currentRow = assistantRow;
        let saveRes = await postAssistantRow(currentRow);
        // Pre-migration fallback: drop optional columns one by one (`sources` then `status`) on
        // HTTP 400 (unknown column) or 403 (missing insert grant) so replies are never dropped.
        for (const optionalCol of ['sources', 'status']) {
          if (saveRes.ok || (saveRes.status !== 400 && saveRes.status !== 403)) break;
          if (!(optionalCol in currentRow)) continue;
          const { [optionalCol]: _omitted, ...nextRow } = currentRow;
          currentRow = nextRow;
          saveRes = await postAssistantRow(currentRow);
        }
        if (!saveRes.ok) {
          const failure = upstreamFailure(saveRes.status);
          const body = await failure.json().catch(() => ({}));
          throw Object.assign(new Error(body.error || `${FEATURE} are temporarily unavailable. Retry.`), { status: failure.status });
        }
        saved = await saveRes.json().catch(() => null);
      }
      if (messageStatus !== 'partial') {
        // Phase 3: trigger background auto-extraction of durable facts from this turn. New memories
        // default to scope 'global' (no shared groups any more, 2026-12-15).
        if (useMemory) {
        triggerMemoryAutoExtraction({
          userText: userContent,
          assistantText: text,
          conversationId,
          sourceType: 'chat',
          sourceLabel: typeof conv.title === 'string' ? conv.title : '',
          owner,
          env,
          fetcher,
        });
        }
        // Artifacts v2: a page, image or long document in this reply goes into the owner's library.
        if (!temporary) {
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
      }
      return Array.isArray(saved) ? saved[0] : null;
    },
  };
}
