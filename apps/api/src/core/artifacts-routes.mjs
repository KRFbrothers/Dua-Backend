// Focused HTTP sub-handler for /api/artifacts and /api/artifacts/:id CRUD and list pagination.
import { readJsonLimited } from './limited-json.mjs';
import { storageConfig, signDownloads } from './storage.mjs';
import { ownsPath, storedType } from './file-types.mjs';
import { searchPattern } from './conversations.mjs';
import { ARTIFACT_KINDS, artifactPreview, kindFromType } from './artifact-autosave.mjs';
import { isInlineSvg, prepareSlidesHtml, prepareSvgContent } from './slides-html.mjs';
import { prepareWebsiteHtml } from './website-html.mjs';
import {
  AGENT_ID,
  CURSOR_TIME,
  ID,
  LIST_LIMIT,
  LIVE,
  MAX_BODY,
  SPACE_QUERY_MIN,
  UUID_REGEX,
  decodeCursor,
  encodeCursor,
  invalidCursor,
  link,
  memoryTags,
  noStore,
  ok,
  quoted,
  spaceLimit,
  text,
  timestampOrNull,
  upstreamFailure,
} from './memory-safety.mjs';
import { handleArtifactSubAction } from './artifact-versions-routes.mjs';

const THUMBNAIL_URL_SECONDS = 3600;
const ARTIFACT_LIST_COLUMNS = 'artifact_id,title,type,timestamp,size_bytes,url,kind,saved,source,conversation_id,agent_id,file_path,mime_type,preview,tags,opened_at,created_at,updated_at';
// ?source=: the stored values are 'chat' and 'manual'; 'agent' and 'user' are the Space names for them.
const SPACE_SOURCES = Object.freeze({ chat: 'chat', agent: 'chat', manual: 'manual', user: 'manual' });

/** The app's shape of one dua_artifacts row. */
const presentArtifact = row => ({
  id: row.artifact_id,
  title: row.title,
  type: row.type,
  timestamp: row.timestamp || '',
  sizeBytes: Number(row.size_bytes) || 0,
  url: row.url || null,
  // Artifacts v2 (202612070001). A row read before that migration has none of these columns.
  kind: ARTIFACT_KINDS.includes(row.kind) ? row.kind : kindFromType(row.type),
  saved: row.saved === true,
  source: row.source === 'chat' ? 'chat' : 'manual',
  conversationId: row.conversation_id || null,
  agentId: row.agent_id || null,
  // Artifact files (202612110001). A row read before that migration has none of these columns.
  filePath: row.file_path || null,
  mimeType: row.mime_type || null,
  preview: typeof row.preview === 'string' ? row.preview : '',
  // Filled on the owner's list only: a signed link for a stored image, or the image's own url.
  thumbnailUrl: null,
  // Space Phase 1 (202612240001). A row read before that migration has none of these columns.
  tags: Array.isArray(row.tags) ? row.tags.filter(tag => typeof tag === 'string') : [],
  openedAt: row.opened_at || null,
  createdAt: row.created_at || null,
  updatedAt: row.updated_at || null,
});

function artifactExtras(data, type, ownerId) {
  const fields = { source: 'manual' };
  if (data.kind === undefined || data.kind === null || data.kind === '') fields.kind = kindFromType(type);
  else if (typeof data.kind === 'string' && ARTIFACT_KINDS.includes(data.kind)) fields.kind = data.kind;
  else return { error: 'Invalid kind.' };
  if (data.saved === undefined || data.saved === null) fields.saved = false;
  else if (typeof data.saved === 'boolean') fields.saved = data.saved;
  else return { error: 'Invalid saved.' };
  if (data.conversationId === undefined || data.conversationId === null || data.conversationId === '') fields.conversation_id = null;
  else if (typeof data.conversationId === 'string' && UUID_REGEX.test(data.conversationId)) fields.conversation_id = data.conversationId;
  else return { error: 'Invalid conversationId.' };
  if (data.agentId === undefined || data.agentId === null || data.agentId === '') fields.agent_id = null;
  else if (typeof data.agentId === 'string' && AGENT_ID.test(data.agentId)) fields.agent_id = data.agentId;
  else return { error: 'Invalid agentId.' };
  if (data.filePath !== undefined && data.filePath !== null && data.filePath !== '') {
    if (!ownsPath(data.filePath, ownerId)) return { error: 'Invalid filePath.' };
    const mime = storedType(data.mimeType, data.filePath);
    if (!mime || mime !== data.mimeType) return { error: 'Invalid mimeType.' };
    fields.file_path = data.filePath;
    fields.mime_type = mime;
  }
  return { fields };
}

function artifactRowFrom(data, ownerId, now) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Invalid request.' };
  const id = typeof data.id === 'string' ? data.id.trim() : '';
  if (!ID.test(id)) return { error: 'Invalid id.' };
  const row = { owner_id: ownerId, artifact_id: id, created_at_ms: now, updated_at_ms: now, deleted_at: null };
  for (const [field, max, required] of [['title', 200, true], ['type', 40, true], ['timestamp', 60, false]]) {
    const value = text(data[field], max, required);
    if (value === null) return { error: `Invalid ${field}.` };
    row[field] = value;
  }
  const sizeValue = data.sizeBytes === undefined || data.sizeBytes === null ? 0 : data.sizeBytes;
  if (typeof sizeValue !== 'number' || !Number.isFinite(sizeValue) || sizeValue < 0 || sizeValue > Number.MAX_SAFE_INTEGER) {
    return { error: 'Invalid sizeBytes.' };
  }
  row.size_bytes = Math.trunc(sizeValue);
  const urlVal = link(data.url);
  if (urlVal === undefined) return { error: 'Invalid url.' };
  row.url = urlVal;
  const extras = artifactExtras(data, row.type, ownerId);
  if (extras.error) return extras;
  Object.assign(row, extras.fields);
  if (data.tags !== undefined && data.tags !== null) {
    const tags = memoryTags(data.tags);
    if (tags === null) return { error: 'Invalid tags.' };
    row.tags = tags;
  }
  return { row };
}

/**
 * The owner's list with `thumbnailUrl` filled: one batch of signed links for stored images, and an
 * image artifact's own http(s) url. A Storage failure leaves thumbnails null; the list still loads.
 */
async function withThumbnails(rows, owner, env, fetcher, signal) {
  const items = rows.map(presentArtifact);
  const paths = [...new Set(rows
    .filter(row => row.file_path && /^image\//.test(row.mime_type || '') && ownsPath(row.file_path, owner.user.id))
    .map(row => row.file_path))];
  let signed = new Map();
  const storage = storageConfig(env);
  if (paths.length && storage.enabled) {
    try { signed = await signDownloads(storage, owner.token, paths, THUMBNAIL_URL_SECONDS, { fetcher, signal }); } catch {}
  }
  return items.map(item => ({
    ...item,
    thumbnailUrl: (item.filePath && signed.get(item.filePath)) || (item.kind === 'image' && item.url ? item.url : null),
  }));
}

const SANITIZED_KINDS = new Set(['website', 'slides', 'image']);

function sanitizeVersionForKind(kind, content) {
  const raw = String(content || '');
  if (kind === 'website') return prepareWebsiteHtml(raw);
  if (kind === 'slides') return prepareSlidesHtml(raw);
  if (kind === 'image' && isInlineSvg(raw)) return prepareSvgContent(raw);
  return raw;
}

async function validateAndSanitizeStoredVersions(kind, { id, ownerId, base, headers, fetcher, signal }) {
  const vRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=id,version_num,content&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}&order=version_num.desc&limit=50`, {
    method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!vRes.ok) return { errorResponse: upstreamFailure(vRes.status) };
  const vRows = await vRes.json().catch(() => []);
  if (!Array.isArray(vRows) || vRows.length === 0) return { latest: null };

  const updates = [];
  for (const row of vRows) {
    const raw = String(row.content || '');
    const sanitized = sanitizeVersionForKind(kind, raw);
    if (!sanitized) return { errorResponse: noStore('Stored versions are not valid for this artifact kind.', 400) };
    updates.push({ id: row.id, changed: sanitized !== raw, content: sanitized });
  }
  for (const item of updates) {
    if (!item.changed) continue;
    const pRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?id=eq.${encodeURIComponent(String(item.id))}&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ content: item.content }),
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (!pRes.ok) return { errorResponse: upstreamFailure(pRes.status) };
  }
  return { latest: updates.some(item => item.changed) ? updates[0].content : null };
}

async function updateArtifact(db, id, ownerId, data, { patch: isPatch = false, base, headers, fetcher, signal } = {}) {
  if (isPatch && ['created_at', 'createdAt', 'created_at_ms', 'createdAtMs'].some(key => data[key] !== undefined)) {
    return noStore('created_at cannot be changed.', 400);
  }
  const patch = {};
  if (data.title !== undefined) {
    const titleVal = text(data.title, 200, true);
    if (titleVal === null) return noStore('Invalid title.', 400);
    patch.title = titleVal;
  }
  if (data.kind !== undefined) {
    if (typeof data.kind !== 'string' || !ARTIFACT_KINDS.includes(data.kind)) return noStore('Invalid kind.', 400);
    patch.kind = data.kind;
  }
  const saved = data.saved !== undefined || !isPatch ? data.saved : data.is_bookmarked;
  if (saved !== undefined) {
    if (typeof saved !== 'boolean') return noStore(data.saved !== undefined ? 'Invalid saved.' : 'Invalid is_bookmarked.', 400);
    patch.saved = saved;
  }
  if (isPatch && data.tags !== undefined) {
    const tags = data.tags === null ? null : memoryTags(data.tags);
    if (tags === null) return noStore('Invalid tags.', 400);
    patch.tags = tags;
  }
  const openedAt = isPatch ? (data.opened_at !== undefined ? data.opened_at : data.openedAt) : undefined;
  if (openedAt !== undefined) {
    const value = timestampOrNull(openedAt);
    if (value === undefined) return noStore('Invalid opened_at.', 400);
    patch.opened_at = value;
  }
  if (Object.keys(patch).length === 0) return noStore('Nothing to update.', 400);
  if (patch.kind && SANITIZED_KINDS.has(patch.kind)) {
    const checked = await validateAndSanitizeStoredVersions(patch.kind, { id, ownerId, base, headers, fetcher, signal });
    if (checked.errorResponse) return checked.errorResponse;
    if (checked.latest !== null) {
      patch.size_bytes = Buffer.byteLength(checked.latest, 'utf8');
      patch.preview = artifactPreview(checked.latest) || null;
    }
  }
  if (patch.title !== undefined || patch.kind !== undefined || patch.tags !== undefined) patch.updated_at_ms = Date.now();
  const response = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}${LIVE}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) return upstreamFailure(response.status);
  const updated = await response.json().catch(() => []);
  if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
  return ok({ artifact: presentArtifact(updated[0]) });
}

export async function handleArtifactsRoute(request, { parts, id, action, base, headers, db, owner, ownerFilter, env, fetcher }) {
  if (parts.length === 4) {
    return handleArtifactSubAction(request, { id, action, base, headers, db, owner, env, fetcher, presentArtifact });
  }

  if (request.method === 'GET' && parts.length === 3) {
    const response = await db(`?select=*&artifact_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}&limit=1`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status);
    const found = await response.json().catch(() => null);
    if (!Array.isArray(found) || found.length === 0) return noStore('That item was not found.', 404);
    return ok({ artifact: (await withThumbnails(found.slice(0, 1), owner, env, fetcher, request.signal))[0] });
  }

  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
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
    let filter = `${ownerFilter}${LIVE}`;
    const groups = [];
    const savedParam = params.get('saved') ?? params.get('bookmarked');
    const kindParam = params.get('kind') ?? params.get('type');
    const sourceParam = params.get('source');
    const convParam = params.get('conversation_id') || params.get('conversationId');
    if (savedParam !== null) {
      if (savedParam !== 'true' && savedParam !== 'false') return noStore(params.has('saved') ? 'Invalid saved.' : 'Invalid bookmarked.', 400);
      filter += `&saved=is.${savedParam}`;
    }
    if (kindParam !== null && kindParam !== '' && kindParam !== 'all') {
      if (!ARTIFACT_KINDS.includes(kindParam)) return noStore(params.has('kind') ? 'Invalid kind.' : 'Invalid type.', 400);
      filter += `&kind=eq.${kindParam}`;
    }
    if (sourceParam !== null && sourceParam !== '' && sourceParam !== 'all') {
      const source = Object.hasOwn(SPACE_SOURCES, sourceParam) ? SPACE_SOURCES[sourceParam] : null;
      if (!source) return noStore('Invalid source.', 400);
      filter += `&source=eq.${source}`;
    }
    if (convParam) {
      if (!UUID_REGEX.test(convParam)) return noStore('Invalid conversation_id.', 400);
      filter += `&conversation_id=eq.${convParam}`;
    }
    if (pattern && paged) groups.push(`title.ilike.${quoted(pattern)},tags_text.ilike.${quoted(pattern)}`);
    else if (pattern) filter += `&title=ilike.${encodeURIComponent(pattern)}`;

    if (cursor) groups.push(`created_at.lt.${quoted(cursor.ca)},and(created_at.eq.${quoted(cursor.ca)},artifact_id.lt.${quoted(cursor.id)})`);
    if (groups.length === 1) filter += `&or=${encodeURIComponent(`(${groups[0]})`)}`;
    else if (groups.length > 1) filter += `&and=${encodeURIComponent(`(${groups.map(group => `or(${group})`).join(',')})`)}`;
    filter += paged ? `&order=created_at.desc,artifact_id.desc&limit=${limit + 1}` : `&order=updated_at_ms.desc&limit=${LIST_LIMIT}`;

    const response = await db(`?select=${ARTIFACT_LIST_COLUMNS}&${filter}`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status);
    const rows = await response.json();
    if (!Array.isArray(rows)) return noStore('Artifacts returned an invalid list.', 502);
    const pageRows = paged ? rows.slice(0, limit) : rows;
    const items = await withThumbnails(pageRows, owner, env, fetcher, request.signal);
    if (!paged) return ok({ artifacts: items });
    const hasMore = rows.length > limit;
    let nextCursor = null;
    if (hasMore) {
      const last = pageRows[pageRows.length - 1];
      if (!last || typeof last.created_at !== 'string' || !CURSOR_TIME.test(last.created_at) || !ID.test(String(last.artifact_id ?? ''))) {
        return noStore('Artifacts returned an invalid list.', 502);
      }
      nextCursor = encodeCursor(last.created_at, last.artifact_id);
    }
    return ok({ artifacts: items, has_more: hasMore, next_cursor: nextCursor });
  }

  if (request.method === 'POST') {
    let data;
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
    const { row, error } = artifactRowFrom(data, owner.user.id, Date.now());
    if (error) return noStore(error, 400);
    const response = await db('?on_conflict=owner_id,artifact_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const saved = await response.json().catch(() => null);
    const stored = Array.isArray(saved) ? saved[0] : saved;
    if (!stored) return noStore('Artifacts did not confirm the save.', 502);
    return ok({ artifact: presentArtifact(stored) }, 201);
  }

  if (request.method === 'PUT' || request.method === 'PATCH') {
    let data;
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
    return updateArtifact(db, id, owner.user.id, data, {
      patch: request.method === 'PATCH', base, headers, fetcher, signal: request.signal,
    });
  }

  const response = await db(`?select=artifact_id&artifact_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ deleted_at: new Date().toISOString() }),
  });
  if (!response.ok) return upstreamFailure(response.status);
  const removed = await response.json().catch(() => []);
  if (!Array.isArray(removed) || removed.length === 0) return noStore('That item was not found.', 404);
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}
