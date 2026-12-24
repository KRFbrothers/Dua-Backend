// Focused HTTP sub-handler for /api/memories/* routes (CRUD, topics, read-all, read, forget, versions, restore).
import { readJsonLimited } from './limited-json.mjs';
import { searchPattern } from './conversations.mjs';
import {
  ACTIVE_MEMORY,
  CURSOR_TIME,
  ID,
  LIST_LIMIT,
  LIVE,
  MAX_BODY,
  MEMORY_BODY_MAX,
  MEMORY_MAX_REQUEST,
  MEMORY_TOPIC_MAX,
  SCOPE_REGEX,
  SOURCE_TYPES,
  SPACE_QUERY_MIN,
  TAG,
  UUID_REGEX,
  decodeCursor,
  encodeCursor,
  invalidCursor,
  link,
  memoryTags,
  memoryTopic,
  noStore,
  ok,
  quoted,
  spaceLimit,
  text,
  upstreamFailure,
} from './memory-safety.mjs';

/** Earlier memory page versions (202612120001): the trigger keeps the newest 30 per memory. */
const MEMORY_VERSIONS_MAX = 30;
const MEMORY_VERSION_COLUMNS = 'id,memory_id,title,summary,body,tags,topic,edited_at_ms,recorded_at';
const MEMORY_LIST_COLUMNS = 'memory_id,title,summary,timestamp,category,url,scope,source_conversation_id,source_type,source_label,body,tags,topic,created_at_ms,updated_at_ms,importance,read_at,created_at,updated_at,forgotten,forgotten_at';
const MEMORY_SUMMARY_COLUMNS = 'memory_id,title,summary,timestamp,category,url,scope,source_conversation_id,source_type,source_label,tags,topic,created_at_ms,updated_at_ms,importance,read_at,created_at,updated_at,forgotten,forgotten_at';

const presentMemoryVersion = row => ({
  id: Number(row.id) || 0,
  memoryId: row.memory_id,
  title: row.title || '',
  summary: row.summary || '',
  body: typeof row.body === 'string' ? row.body : '',
  tags: Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string') : [],
  topic: typeof row.topic === 'string' ? row.topic : '',
  editedAtMs: Number(row.edited_at_ms) || 0,
  recordedAt: row.recorded_at || null,
});

/** The app's shape of one dua_memories row, shared with the reorganize job. */
export const presentMemory = (row, { summary = false } = {}) => {
  const rawTitle = typeof row.title === 'string' ? row.title.trim() : '';
  const rawSummary = typeof row.summary === 'string' ? row.summary.trim() : '';
  const memoryText = typeof row.text === 'string' && row.text.trim()
    ? row.text.trim()
    : (rawSummary && rawSummary !== rawTitle ? (rawTitle ? `${rawTitle}: ${rawSummary}` : rawSummary) : rawTitle);
  const createdAt = row.created_at || null;
  const sourceConversationId = row.source_conversation_id || null;
  const sourceType = SOURCE_TYPES.has(row.source_type)
    ? row.source_type
    : (sourceConversationId ? 'chat' : null);
  const sourceLabel = typeof row.source_label === 'string' ? row.source_label : '';
  return {
    id: row.memory_id,
    text: memoryText,
    title: row.title,
    summary: row.summary || '',
    timestamp: row.timestamp || '',
    category: row.category || '',
    url: row.url || null,
    scope: row.scope || 'global',
    sourceConversationId,
    source_type: sourceType,
    source_label: sourceLabel,
    // Memory pages (202612080001). A row read before that migration has none of these columns.
    ...(summary ? {} : { body: typeof row.body === 'string' ? row.body : '' }),
    tags: Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string') : [],
    topic: typeof row.topic === 'string' ? row.topic : '',
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    // Space Phase 1 (202612240001). A row read before that migration has none of these columns.
    importance: Number.isInteger(row.importance) ? row.importance : 50,
    readAt: row.read_at || null,
    is_new: !row.read_at,
    createdAt,
    created_at: createdAt,
    updatedAt: row.updated_at || null,
    forgotten: row.forgotten === true,
    forgotten_at: row.forgotten_at || null,
  };
};

function memoryRowFrom(data, ownerId, now) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Invalid request.' };
  const input = ((data.title === undefined || data.title === null || data.title === '')
    && typeof data.text === 'string' && data.text.trim())
    ? { ...data, title: data.text.trim().slice(0, 200), summary: data.summary ?? (data.text.trim().length > 200 ? data.text.trim() : '') }
    : data;
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!ID.test(id)) return { error: 'Invalid id.' };
  const row = { owner_id: ownerId, memory_id: id, created_at_ms: now, updated_at_ms: now, deleted_at: null };
  for (const [field, max, required] of [
    ['title', 200, true], ['summary', 2000, false], ['timestamp', 60, false],
    ['category', 40, false], ['body', MEMORY_BODY_MAX, false], ['topic', MEMORY_TOPIC_MAX, false],
  ]) {
    const value = text(input[field], max, required);
    if (value === null) return { error: `Invalid ${field}.` };
    row[field] = value;
  }
  const urlVal = link(input.url);
  if (urlVal === undefined) return { error: 'Invalid url.' };
  row.url = urlVal;
  const tags = memoryTags(input.tags);
  if (tags === null) return { error: 'Invalid tags.' };
  row.tags = tags;
  row.topic = memoryTopic(row.topic);
  if (input.importance !== undefined && input.importance !== null) {
    if (!Number.isInteger(input.importance) || input.importance < 0 || input.importance > 100) return { error: 'Invalid importance.' };
    row.importance = input.importance;
  }
  if (input.scope !== undefined && input.scope !== null) {
    if (typeof input.scope !== 'string' || !SCOPE_REGEX.test(input.scope)) return { error: 'Invalid scope.' };
    row.scope = input.scope;
  } else {
    row.scope = 'global';
  }
  if (input.sourceConversationId !== undefined && input.sourceConversationId !== null && input.sourceConversationId !== '') {
    if (typeof input.sourceConversationId !== 'string' || !UUID_REGEX.test(input.sourceConversationId)) return { error: 'Invalid sourceConversationId.' };
    row.source_conversation_id = input.sourceConversationId;
  } else if (row.scope.startsWith('group:')) {
    row.source_conversation_id = row.scope.slice('group:'.length);
  } else {
    row.source_conversation_id = null;
  }
  const rawSourceType = input.source_type !== undefined ? input.source_type : input.sourceType;
  if (rawSourceType !== undefined && rawSourceType !== null && rawSourceType !== '') {
    if (typeof rawSourceType !== 'string' || !SOURCE_TYPES.has(rawSourceType)) return { error: 'Invalid source_type.' };
    row.source_type = rawSourceType;
  } else {
    row.source_type = row.source_conversation_id ? 'chat' : null;
  }
  const rawSourceLabel = input.source_label !== undefined ? input.source_label : input.sourceLabel;
  const sourceLabel = text(rawSourceLabel, 200, false);
  if (sourceLabel === null) return { error: 'Invalid source_label.' };
  row.source_label = sourceLabel;
  row.forgotten = false;
  row.forgotten_at = null;
  return { row };
}

/**
 * The caller's live unread memories, counted by PostgREST (Prefer: count=exact, Content-Range
 * "0-0/N"). Null when the count is missing; an upstream failure is thrown as its safe Response.
 */
async function unreadCount(db, ownerFilter) {
  const response = await db(`?select=memory_id&${ownerFilter}${LIVE}${ACTIVE_MEMORY}&read_at=is.null&limit=1`, { method: 'GET', headers: { Prefer: 'count=exact' } });
  if (!response.ok) throw upstreamFailure(response.status);
  const total = Number(String(response.headers.get('content-range') || '').split('/')[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/** GET /api/memories/topics: { topics: [{ topic, count }] }, most memories first, then by name. */
async function memoryTopics(db, ownerId) {
  const response = await db(`?select=topic&owner_id=eq.${encodeURIComponent(ownerId)}${LIVE}${ACTIVE_MEMORY}&limit=1000`, { method: 'GET' });
  if (!response.ok) return upstreamFailure(response.status);
  const rows = await response.json().catch(() => null);
  if (!Array.isArray(rows)) return noStore('Memory returned an invalid list.', 502);
  const counts = new Map();
  for (const row of rows) {
    if (row?.forgotten === true) continue;
    const topic = typeof row?.topic === 'string' ? row.topic : '';
    counts.set(topic, (counts.get(topic) || 0) + 1);
  }
  const topics = [...counts].map(([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
  return ok({ topics });
}

async function handleMemorySubAction(request, { id, action, base, headers, db, owner, ownerFilter, fetcher }) {
  if (action === 'forget') {
    const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ forgotten: true, forgotten_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const updated = await response.json().catch(() => []);
    if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
    return ok({ memory: presentMemory(updated[0]) });
  }

  if (action === 'read') {
    const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}${ACTIVE_MEMORY}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ read_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const updated = await response.json().catch(() => []);
    if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
    return ok({ memory: presentMemory(updated[0]) });
  }

  const versions = query => fetcher(`${base}/rest/v1/dua_memory_versions?${query}&memory_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}`, {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  if (action === 'versions') {
    const vRes = await versions(`select=${MEMORY_VERSION_COLUMNS}&order=id.desc&limit=${MEMORY_VERSIONS_MAX}`);
    if (vRes.status === 404) return noStore('Memory history is not set up. Apply the dua-memory-versions migration (see SUPABASE.md).', 503);
    if (!vRes.ok) return upstreamFailure(vRes.status);
    const vRows = await vRes.json().catch(() => null);
    if (!Array.isArray(vRows)) return noStore('Memory history returned an invalid list.', 502);
    return ok({ versions: vRows.map(presentMemoryVersion) });
  }

  // POST /api/memories/:id/restore { versionId }
  let data;
  try { data = await readJsonLimited(request, MAX_BODY); }
  catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
  const versionId = data && typeof data === 'object' && !Array.isArray(data) ? data.versionId : undefined;
  if (!Number.isSafeInteger(versionId) || versionId < 1) return noStore('Invalid versionId.', 400);
  const vRes = await versions(`select=${MEMORY_VERSION_COLUMNS}&id=eq.${versionId}&limit=1`);
  if (vRes.status === 404) return noStore('Memory history is not set up. Apply the dua-memory-versions migration (see SUPABASE.md).', 503);
  if (!vRes.ok) return upstreamFailure(vRes.status);
  const vRows = await vRes.json().catch(() => []);
  if (!Array.isArray(vRows) || vRows.length === 0) return noStore('That version was not found.', 404);
  const version = vRows[0];
  const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({
      title: version.title,
      summary: version.summary || '',
      body: version.body || '',
      tags: Array.isArray(version.tags) ? version.tags : [],
      topic: version.topic || '',
      updated_at_ms: Date.now(),
    }),
  });
  if (!response.ok) return upstreamFailure(response.status);
  const updated = await response.json().catch(() => []);
  if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
  return ok({ memory: presentMemory(updated[0]) });
}

const BULK_MEMORY_KEYS = new Set(['scope', 'topic', 'conversation_id', 'conversationId', 'confirm']);

async function parseBulkMemoryFilter(request) {
  let data = {};
  const contentLength = request.headers.get('content-length');
  if (request.body !== null && contentLength !== '0') {
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return { response: noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400) }; }
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).some(key => !BULK_MEMORY_KEYS.has(key))) {
      return { response: noStore('Invalid request.', 400) };
    }
  }
  const params = new URL(request.url).searchParams;
  const scope = data.scope !== undefined ? data.scope : (params.has('scope') ? params.get('scope') : undefined);
  const topic = data.topic !== undefined ? data.topic : (params.has('topic') ? params.get('topic') : undefined);
  const bodyConvSnake = data.conversation_id;
  const bodyConvCamel = data.conversationId;
  if (bodyConvSnake !== undefined && bodyConvCamel !== undefined && bodyConvSnake !== bodyConvCamel) {
    return { response: noStore('Invalid conversation_id.', 400) };
  }
  const queryConvSnake = params.has('conversation_id') ? params.get('conversation_id') : undefined;
  const queryConvCamel = params.has('conversationId') ? params.get('conversationId') : undefined;
  if (queryConvSnake !== undefined && queryConvCamel !== undefined && queryConvSnake !== queryConvCamel) {
    return { response: noStore('Invalid conversation_id.', 400) };
  }
  const convId = bodyConvSnake !== undefined ? bodyConvSnake
    : bodyConvCamel !== undefined ? bodyConvCamel
    : queryConvSnake !== undefined ? queryConvSnake
    : queryConvCamel;

  let confirm = data.confirm;
  if (confirm === undefined && params.has('confirm')) {
    const rawConfirm = params.get('confirm');
    if (rawConfirm === 'true') confirm = true;
    else if (rawConfirm === 'false') confirm = false;
    else return { response: noStore('Invalid confirm.', 400) };
  }
  if (confirm !== undefined && typeof confirm !== 'boolean') {
    return { response: noStore('Invalid confirm.', 400) };
  }

  let extraFilter = '';
  let hasFilter = false;
  if (scope !== undefined) {
    if (typeof scope !== 'string' || !SCOPE_REGEX.test(scope)) return { response: noStore('Invalid scope.', 400) };
    extraFilter += `&scope=eq.${encodeURIComponent(scope)}`;
    hasFilter = true;
  }
  if (topic !== undefined) {
    if (typeof topic !== 'string' || topic.length > MEMORY_TOPIC_MAX || topic !== memoryTopic(topic)) {
      return { response: noStore('Invalid topic.', 400) };
    }
    extraFilter += `&topic=eq.${encodeURIComponent(topic)}`;
    hasFilter = true;
  }
  if (convId !== undefined) {
    if (typeof convId !== 'string' || !UUID_REGEX.test(convId)) return { response: noStore('Invalid conversation_id.', 400) };
    extraFilter += `&or=${encodeURIComponent(`(source_conversation_id.eq.${convId},scope.eq.group:${convId})`)}`;
    hasFilter = true;
  }
  if (!hasFilter && confirm !== true) {
    return { response: noStore('confirm: true is required when no filter is provided.', 400) };
  }
  return { extraFilter };
}

export async function handleMemoriesRoute(request, { parts, id, action, topicsRoute, readAllRoute, forgetAllRoute, base, headers, db, owner, ownerFilter, fetcher }) {
  if (topicsRoute) return memoryTopics(db, owner.user.id);

  if (readAllRoute) {
    const response = await db(`?select=memory_id&${ownerFilter}${LIVE}${ACTIVE_MEMORY}&read_at=is.null`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ read_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const updated = await response.json().catch(() => null);
    if (!Array.isArray(updated)) return noStore('Memory returned an invalid list.', 502);
    return ok({ updated: updated.length, unread_count: 0 });
  }

  if (forgetAllRoute) {
    const parsed = await parseBulkMemoryFilter(request);
    if (parsed.response) return parsed.response;
    const response = await db(`?select=memory_id&${ownerFilter}${LIVE}${ACTIVE_MEMORY}${parsed.extraFilter}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ forgotten: true, forgotten_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const updated = await response.json().catch(() => null);
    if (!Array.isArray(updated)) return noStore('Memory returned an invalid list.', 502);
    return ok({ updated: updated.length });
  }

  if (request.method === 'DELETE' && parts.length === 2) {
    const parsed = await parseBulkMemoryFilter(request);
    if (parsed.response) return parsed.response;
    const response = await db(`?select=memory_id&${ownerFilter}${LIVE}${parsed.extraFilter}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ deleted_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const removed = await response.json().catch(() => null);
    if (!Array.isArray(removed)) return noStore('Memory returned an invalid list.', 502);
    return ok({ deleted: removed.length });
  }

  if (parts.length === 4) {
    return handleMemorySubAction(request, { id, action, base, headers, db, owner, ownerFilter, fetcher });
  }

  if (request.method === 'GET' && parts.length === 3) {
    const response = await db(`?select=*&memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}${ACTIVE_MEMORY}&limit=1`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status);
    const found = await response.json().catch(() => null);
    if (!Array.isArray(found) || found.length === 0 || found[0]?.forgotten === true) return noStore('That item was not found.', 404);
    return ok({ memory: presentMemory(found[0]) });
  }

  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    const fieldsParam = params.get('fields');
    if (fieldsParam !== null && fieldsParam !== '' && fieldsParam !== 'summary') {
      return noStore('Invalid fields.', 400);
    }
    const summaryOnly = fieldsParam === 'summary';
    const paged = params.has('cursor') || params.has('limit');
    let limit = 0;
    let cursor = null;
    if (paged) {
      limit = spaceLimit(params.get('limit'));
      if (limit === null) return noStore('Invalid limit.', 400);
      const rawCursor = params.get('cursor');
      if (rawCursor) {
        cursor = decodeCursor(rawCursor);
        if (!cursor) return invalidCursor();
      }
    }
    const rawQuery = params.get('q');
    const pattern = searchPattern(paged && (rawQuery || '').trim().length < SPACE_QUERY_MIN ? null : rawQuery);
    if (pattern === null) return noStore('Invalid q.', 400);
    let filter = `${ownerFilter}${LIVE}${ACTIVE_MEMORY}`;
    const groups = [];
    const scopeParam = params.get('scope');
    const convParam = params.get('conversation_id') || params.get('conversationId');
    const unreadParam = params.get('unread');
    if (convParam) {
      if (!UUID_REGEX.test(convParam)) return noStore('Invalid conversation_id.', 400);
      filter += `&scope=in.(global,group:${convParam})`;
    } else if (scopeParam) {
      if (!SCOPE_REGEX.test(scopeParam)) return noStore('Invalid scope.', 400);
      filter += `&scope=eq.${encodeURIComponent(scopeParam)}`;
    }
    if (params.has('topic')) {
      const topicParam = params.get('topic');
      if (topicParam.length > MEMORY_TOPIC_MAX || topicParam !== memoryTopic(topicParam)) return noStore('Invalid topic.', 400);
      filter += `&topic=eq.${encodeURIComponent(topicParam)}`;
    }
    const tagParam = params.get('tag');
    if (tagParam !== null && tagParam !== '') {
      if (!TAG.test(tagParam)) return noStore('Invalid tag.', 400);
      filter += `&tags=cs.${encodeURIComponent(`{"${tagParam}"}`)}`;
    }
    if (unreadParam !== null && unreadParam !== '') {
      if (unreadParam !== 'true' && unreadParam !== 'false') return noStore('Invalid unread.', 400);
      filter += unreadParam === 'true' ? '&read_at=is.null' : '&read_at=not.is.null';
    }
    if (pattern && paged) {
      groups.push(['title', 'topic', 'summary', 'tags_text'].map(column => `${column}.ilike.${quoted(pattern)}`).join(','));
    } else if (pattern) {
      groups.push(`title.ilike.${quoted(pattern)},summary.ilike.${quoted(pattern)}`);
    }
    if (cursor) groups.push(`created_at.lt.${quoted(cursor.ca)},and(created_at.eq.${quoted(cursor.ca)},memory_id.lt.${quoted(cursor.id)})`);
    if (groups.length === 1) filter += `&or=${encodeURIComponent(`(${groups[0]})`)}`;
    else if (groups.length > 1) filter += `&and=${encodeURIComponent(`(${groups.map(group => `or(${group})`).join(',')})`)}`;
    filter += paged ? `&order=created_at.desc,memory_id.desc&limit=${limit + 1}` : `&order=updated_at_ms.desc&limit=${LIST_LIMIT}`;

    const selectColumns = summaryOnly ? MEMORY_SUMMARY_COLUMNS : MEMORY_LIST_COLUMNS;
    const listPromise = db(`?select=${selectColumns}&${filter}`, { method: 'GET' });
    const unreadPromise = paged
      ? unreadCount(db, ownerFilter).then(
          value => ({ ok: true, value }),
          error => ({ ok: false, error }),
        )
      : null;
    const response = await listPromise;
    if (!response.ok) return upstreamFailure(response.status);
    const rows = await response.json();
    if (!Array.isArray(rows)) return noStore('Memory returned an invalid list.', 502);
    const visibleRows = rows.filter(row => row?.forgotten !== true);
    const pageRows = paged ? visibleRows.slice(0, limit) : visibleRows;
    const items = pageRows.map(row => presentMemory(row, { summary: summaryOnly }));
    if (!paged) return ok({ memories: items });
    const hasMore = visibleRows.length > limit;
    let nextCursor = null;
    if (hasMore) {
      const last = pageRows[pageRows.length - 1];
      if (!last || typeof last.created_at !== 'string' || !CURSOR_TIME.test(last.created_at) || !ID.test(String(last.memory_id ?? ''))) {
        return noStore('Memory returned an invalid list.', 502);
      }
      nextCursor = encodeCursor(last.created_at, last.memory_id);
    }
    const unread = await unreadPromise;
    if (!unread.ok) throw unread.error;
    return ok({ memories: items, has_more: hasMore, next_cursor: nextCursor, unread_count: unread.value });
  }

  if (request.method === 'POST') {
    let data;
    try { data = await readJsonLimited(request, MEMORY_MAX_REQUEST); }
    catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
    const { row, error } = memoryRowFrom(data, owner.user.id, Date.now());
    if (error) return noStore(error, 400);
    const response = await db('?on_conflict=owner_id,memory_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const saved = await response.json().catch(() => null);
    const stored = Array.isArray(saved) ? saved[0] : saved;
    if (!stored) return noStore('Memory did not confirm the save.', 502);
    return ok({ memory: presentMemory(stored) }, 201);
  }

  if (request.method === 'PUT') {
    let data;
    try { data = await readJsonLimited(request, MEMORY_MAX_REQUEST); }
    catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
    const patch = { updated_at_ms: Date.now() };
    if (data.scope !== undefined) {
      if (typeof data.scope !== 'string' || !SCOPE_REGEX.test(data.scope)) return noStore('Invalid scope.', 400);
      patch.scope = data.scope;
      if (data.scope.startsWith('group:')) patch.source_conversation_id = data.scope.slice('group:'.length);
      else if (data.scope === 'global' && data.sourceConversationId === null) patch.source_conversation_id = null;
    }
    if (data.sourceConversationId !== undefined) {
      if (data.sourceConversationId !== null && (typeof data.sourceConversationId !== 'string' || !UUID_REGEX.test(data.sourceConversationId))) {
        return noStore('Invalid sourceConversationId.', 400);
      }
      patch.source_conversation_id = data.sourceConversationId;
    }
    if (data.title !== undefined) {
      const titleVal = text(data.title, 200, true);
      if (titleVal === null) return noStore('Invalid title.', 400);
      patch.title = titleVal;
    }
    if (data.summary !== undefined) {
      const summaryVal = text(data.summary, 2000, false);
      if (summaryVal === null) return noStore('Invalid summary.', 400);
      patch.summary = summaryVal;
    }
    if (data.category !== undefined) {
      const catVal = text(data.category, 40, false);
      if (catVal === null) return noStore('Invalid category.', 400);
      patch.category = catVal;
    }
    if (data.url !== undefined) {
      const linkVal = link(data.url);
      if (linkVal === undefined) return noStore('Invalid url.', 400);
      patch.url = linkVal;
    }
    if (data.body !== undefined) {
      const bodyVal = text(data.body, MEMORY_BODY_MAX, false);
      if (bodyVal === null) return noStore('Invalid body.', 400);
      patch.body = bodyVal;
    }
    if (data.tags !== undefined) {
      const tagsVal = data.tags === null ? null : memoryTags(data.tags);
      if (tagsVal === null) return noStore('Invalid tags.', 400);
      patch.tags = tagsVal;
    }
    if (data.topic !== undefined) {
      const topicVal = text(data.topic, MEMORY_TOPIC_MAX, false);
      if (topicVal === null) return noStore('Invalid topic.', 400);
      patch.topic = memoryTopic(topicVal);
    }
    const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(patch),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const updated = await response.json().catch(() => []);
    if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
    return ok({ memory: presentMemory(updated[0]) });
  }

  const response = await db(`?select=memory_id&memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ deleted_at: new Date().toISOString() }),
  });
  if (!response.ok) return upstreamFailure(response.status);
  const removed = await response.json().catch(() => []);
  if (!Array.isArray(removed) || removed.length === 0) return noStore('That item was not found.', 404);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
