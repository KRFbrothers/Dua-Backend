// Artifacts and Memory: the two owner-scoped lists the Android app reads.
//
// Both resources are the same shape of problem — a small, owner-scoped list with
// list / create / delete — so they share ONE handler and differ only in a
// resource descriptor (table, id column, field rules). Two copies of the same
// validation would drift; one table of rules cannot.
//
// AUTH: every request goes through resolveOwner, which verifies the Supabase
// access token and refuses any account other than DUA_ALLOWED_EMAIL. The
// database call then uses the USER's token, never a service key, so row level
// security is the second line of defence rather than the only one.
//
// Phase 3 Memory upgrades:
// - Scope boundary: 'global' (cross-chat) vs 'group:<conversation_id>' (thread-specific).
// - Privacy-safe retrieval: loads memories for 'global' OR current 'group:<conversation_id>' only.
// - Scope toggle: PUT /api/memories/:id to modify scope or properties.
// - Background auto-extraction: extracts durable facts from chat turns non-blockingly.
//
// Memory pages (202612080001): a memory also carries a markdown `body`, up to 10 `tags` and one
// `topic`. GET /api/memories/topics counts the owner's memories per topic for the topic chips.
//
// Space Phase 1 (202612240001):
// - Owner-only: resolveOwner (no friends) then isAiOwner, the same check behind `ai_access` and
//   guardChatAccess. guardChatAccess itself is not called here: it would spend the owner's AI
//   per-minute and daily request budget on every list scroll.
// - Soft delete: DELETE sets `deleted_at`; every read and update here skips such rows (LIVE).
// - Keyset pages: ?cursor= or ?limit= on a list returns { items, has_more, next_cursor } ordered by
//   created_at desc, id desc. Without either the old list (updated_at_ms desc, 200) is unchanged.
// - GET /:id, PATCH /api/artifacts/:id, POST /api/memories/:id/read, POST /api/memories/read-all.
import { readJsonLimited } from './limited-json.mjs';
import { isAiOwner } from './account.mjs';
import { resolveOwner, StorageError, storageConfig, signDownload, signDownloads } from './storage.mjs';
import { guardChatAccess } from './access-policy.mjs';
import { ownsPath, storedType } from './file-types.mjs';
import { searchPattern } from './conversations.mjs';
import { ARTIFACT_KINDS, kindFromType, artifactPreview } from './artifact-autosave.mjs';
import { prepareSlidesHtml } from './slides-html.mjs';
import { geminiModel } from './gemini.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// The app's ids are opaque strings it generates; keep them to a safe path segment
// so an id can never change the URL's structure or reach another row.
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SCOPE_REGEX = /^(global|group:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
export const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MAX_BODY = 16 * 1024;
const ARTIFACT_EDIT_MAX_REQUEST = 256 * 1024;
const ARTIFACT_EDIT_MAX_CHARS = 200_000;
// One website page is capped here, under the model's 8192 output tokens in page.py.
export const WEBSITE_HTML_MAX_BYTES = 60 * 1024;
const PAGE_ERROR = 'The page could not be made. Nothing was saved.';
// A memory page body is up to MEMORY_BODY_MAX characters, so its request may be larger than MAX_BODY.
const MEMORY_MAX_REQUEST = 96 * 1024;
export const MEMORY_BODY_MAX = 20000;
export const MEMORY_TAGS_MAX = 10;
export const MEMORY_TOPIC_MAX = 40;
// One tag: 1 to 30 characters, starting with a letter or digit; then letters (with their combining
// marks, so Hindi and other Indic scripts work), digits, space, `_`, `.`, `-`.
const TAG = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _.-]{0,29}$/u;
const LIST_LIMIT = 200;
// Space Phase 1 keyset pages: default and largest page, and the shortest q that searches.
export const SPACE_PAGE_DEFAULT = 20;
export const SPACE_PAGE_MAX = 50;
const SPACE_QUERY_MIN = 2;
// ?source=: the stored values are 'chat' and 'manual'; 'agent' and 'user' are the Space names for them.
const SPACE_SOURCES = Object.freeze({ chat: 'chat', agent: 'chat', manual: 'manual', user: 'manual' });
// Every read and update skips a soft-deleted row (202612240001).
const LIVE = '&deleted_at=is.null';
// Active memory reads also skip forgotten rows (202612290001).
const ACTIVE_MEMORY = '&forgotten=not.is.true';
const SOURCE_TYPES = new Set(['chat', 'task']);

/** Normalizes a memory fact string for duplicate/forgotten comparisons without any model call. */
export function normalizeMemoryFact(value) {
  return String(value || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** True when a candidate memory matches any forgotten memory row by normalized text/title/summary. */
export function isForgottenFactMatch(candidate, forgottenRows) {
  if (!candidate || !Array.isArray(forgottenRows) || forgottenRows.length === 0) return false;
  const candTitle = normalizeMemoryFact(candidate.title);
  const candSummary = normalizeMemoryFact(candidate.summary);
  const candCombined = normalizeMemoryFact([candidate.title, candidate.summary].filter(Boolean).join(' '));
  const candText = normalizeMemoryFact(candidate.text);
  const candKeys = new Set([candTitle, candCombined, candText].filter(Boolean));
  if (candSummary && candSummary.length >= 8) candKeys.add(candSummary);
  if (candKeys.size === 0) return false;
  for (const row of forgottenRows) {
    if (!row || typeof row !== 'object') continue;
    for (const field of [row.title, row.text, [row.title, row.summary].filter(Boolean).join(' ')]) {
      const key = normalizeMemoryFact(field);
      if (key && candKeys.has(key)) return true;
    }
    const sumKey = normalizeMemoryFact(row.summary);
    if (sumKey && sumKey.length >= 8 && candKeys.has(sumKey)) return true;
  }
  return false;
}
// A PostgREST timestamptz as the cursor carries it: up to microseconds, with its offset.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

/** The keyset cursor: base64url of { ca: created_at, id }. */
export function encodeCursor(ca, id) {
  return Buffer.from(JSON.stringify({ ca, id }), 'utf8').toString('base64url');
}

/** Decodes a cursor from encodeCursor, or returns null when it is not one. */
export function decodeCursor(value) {
  if (typeof value !== 'string' || value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const { ca, id } = data;
  if (typeof ca !== 'string' || !CURSOR_TIME.test(ca) || !Number.isFinite(Date.parse(ca.replace(' ', 'T')))) return null;
  if (typeof id !== 'string' || !ID.test(id)) return null;
  return { ca, id };
}

const invalidCursor = () => Response.json({ error: 'Invalid cursor.', code: 'INVALID_CURSOR' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });

/** ?limit= for a keyset page: blank is the default, above the max is clamped, anything else is null. */
function spaceLimit(raw) {
  if (raw === null || raw === '') return SPACE_PAGE_DEFAULT;
  if (!/^[0-9]{1,4}$/.test(raw) || Number(raw) < 1) return null;
  return Math.min(Number(raw), SPACE_PAGE_MAX);
}

/** A value double-quoted for a PostgREST or=() / and=() group; `\` and `"` are escaped. */
const quoted = value => `"${value.replace(/[\\"]/g, match => '\\' + match)}"`;

/** An ISO timestamp for opened_at, or null. Returns undefined when the value is unusable. */
function timestampOrNull(value) {
  if (value === null) return null;
  if (typeof value !== 'string' || !CURSOR_TIME.test(value) || !Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

const SECRET_PATTERNS = [
  /[^\s@]+@[^\s@]+\.[^\s@]+/i,                         // email
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/i,        // JWT
  /\b(sk|pk|rk|xai|sb|ghp|gho|ghs|ghu|github_pat|glpat|AIza|AKIA|ya29)[-_]?[A-Za-z0-9_\-]{10,}/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY/i,
  /\bbearer\s+\S{8,}/i,
  /\b(password|passwd|secret|api[_ -]?key|token|private[_ -]?key)\b\s*[:=]\s*\S+/i,
  /\b[A-Fa-f0-9]{32,}\b/,                             // long hex
  /\b[A-Za-z0-9+/_-]{40,}={0,2}/,                     // base64 blob
];

export function isUnsafeMemory(text) {
  if (!text || typeof text !== 'string') return true;
  return SECRET_PATTERNS.some(p => p.test(text));
}

const RESOURCES = {
  artifacts: {
    table: 'dua_artifacts',
    idColumn: 'artifact_id',
    // The key the app reads the single saved item from: { artifact: {...} }.
    itemKey: 'artifact',
    feature: 'Artifacts',
    // [field, maxLength, required]
    text: [['title', 200, true], ['type', 40, true], ['timestamp', 60, false]],
    // [field, column, min, max] — the app's camelCase name maps to a snake_case column.
    number: [['sizeBytes', 'size_bytes', 0, Number.MAX_SAFE_INTEGER]],
    url: true,
    present: row => ({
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
    }),
  },
  memories: {
    table: 'dua_memories',
    idColumn: 'memory_id',
    itemKey: 'memory',
    feature: 'Memory',
    text: [['title', 200, true], ['summary', 2000, false], ['timestamp', 60, false], ['category', 40, false],
      ['body', MEMORY_BODY_MAX, false], ['topic', MEMORY_TOPIC_MAX, false]],
    number: [],
    url: true,
    present: row => {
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
        body: typeof row.body === 'string' ? row.body : '',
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
    },
  },
};

/** Earlier memory page versions (202612120001): the trigger keeps the newest 30 per memory. */
const MEMORY_VERSIONS_MAX = 30;
const MEMORY_VERSION_COLUMNS = 'id,memory_id,title,summary,body,tags,topic,edited_at_ms,recorded_at';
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

/** The app's shape of one dua_artifacts row, shared with artifact sharing (artifact-shares.mjs). */
export const presentArtifact = row => RESOURCES.artifacts.present(row);

/** The app's shape of one dua_memories row, shared with the reorganize job. */
export const presentMemory = row => RESOURCES.memories.present(row);

/** Trims a value and enforces its length. Returns null when the value is unusable. */
function text(value, max, required) {
  if (value === undefined || value === null) return required ? null : '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (required && !trimmed) return null;
  if (trimmed.length > max) return null;
  return trimmed;
}

/** Only http(s) links are stored: the app hands them to UrlOpener, which refuses other schemes. */
function link(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  let parsed;
  try { parsed = new URL(value); } catch { return undefined; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  return parsed.toString();
}

const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * A memory's tags from a request: an array of strings, each trimmed to 1 to 30 characters of
 * letters, digits, space, `_`, `.` or `-`, with case-insensitive duplicates dropped (the first
 * spelling wins), at most MEMORY_TAGS_MAX. Returns null when the value is unusable.
 */
export function memoryTags(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const tags = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') return null;
    const tag = raw.trim().replace(/\s+/g, ' ');
    if (!TAG.test(tag)) return null;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags.length > MEMORY_TAGS_MAX ? null : tags;
}

/** A topic as stored: trimmed, inner whitespace collapsed, at most MEMORY_TOPIC_MAX characters. */
export function memoryTopic(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\s+/g, ' ').slice(0, MEMORY_TOPIC_MAX).trim();
}

/**
 * The Artifacts v2 fields of a create request: kind (defaults from `type`), saved, conversationId,
 * agentId. Source is always 'manual' here; only the chat auto-save writes 'chat'.
 */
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
  // A stored file (202612110001). Sent only when present, so an older database without the columns
  // still takes a plain create.
  if (data.filePath !== undefined && data.filePath !== null && data.filePath !== '') {
    if (!ownsPath(data.filePath, ownerId)) return { error: 'Invalid filePath.' };
    const mime = storedType(data.mimeType, data.filePath);
    if (!mime || mime !== data.mimeType) return { error: 'Invalid mimeType.' };
    fields.file_path = data.filePath;
    fields.mime_type = mime;
  }
  return { fields };
}

/** Builds the row to insert from the request body, or returns an error message. */
function rowFrom(resource, data, ownerId, now) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'Invalid request.' };
  const input = (resource.table === 'dua_memories' && (data.title === undefined || data.title === null || data.title === '')
    && typeof data.text === 'string' && data.text.trim())
    ? { ...data, title: data.text.trim().slice(0, 200), summary: data.summary ?? (data.text.trim().length > 200 ? data.text.trim() : '') }
    : data;
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!ID.test(id)) return { error: 'Invalid id.' };
  // deleted_at: null, so the undo path's re-add brings back a soft-deleted item (202612240001).
  const row = { owner_id: ownerId, [resource.idColumn]: id, created_at_ms: now, updated_at_ms: now, deleted_at: null };
  for (const [field, max, required] of resource.text) {
    const value = text(input[field], max, required);
    if (value === null) return { error: `Invalid ${field}.` };
    row[field] = value;
  }
  for (const [field, column, min, max] of resource.number) {
    const value = input[field] === undefined || input[field] === null ? 0 : input[field];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return { error: `Invalid ${field}.` };
    row[column] = Math.trunc(value);
  }
  if (resource.url) {
    const value = link(input.url);
    if (value === undefined) return { error: 'Invalid url.' };
    row.url = value;
  }
  if (resource.table === 'dua_artifacts') {
    const extras = artifactExtras(input, row.type, ownerId);
    if (extras.error) return extras;
    Object.assign(row, extras.fields);
    // Artifact tags (202612240001), same rule as memory tags. Sent only when the request has them.
    if (input.tags !== undefined && input.tags !== null) {
      const tags = memoryTags(input.tags);
      if (tags === null) return { error: 'Invalid tags.' };
      row.tags = tags;
    }
  }
  if (resource.table === 'dua_memories') {
    const tags = memoryTags(input.tags);
    if (tags === null) return { error: 'Invalid tags.' };
    row.tags = tags;
    row.topic = memoryTopic(row.topic);
    // importance 0-100 (202612240001). Sent only when the request has it; the column defaults to 50.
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
  }
  return { row };
}

const FILE_URL_SECONDS = 600;
const THUMBNAIL_URL_SECONDS = 3600;

/**
 * The owner's list with `thumbnailUrl` filled: one batch of signed links for stored images, and an
 * image artifact's own http(s) url. A Storage failure leaves thumbnails null; the list still loads.
 */
async function withThumbnails(rows, owner, env, fetcher, signal) {
  const items = rows.map(RESOURCES.artifacts.present);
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

/** Maps an upstream Supabase failure to a safe message; raw upstream text is never returned. */
function upstreamFailure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 403) return noStore('This account cannot use this list.', 403);
  if (status === 409) return noStore('That item already exists.', 409);
  if (status === 404) return noStore('This list is not set up. Apply the dua-artifacts-memories migration (see SUPABASE.md).', 503);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('The list is temporarily unavailable. Retry.', 502);
}

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** True when this opening tag loads a file (`src=`), not an inline script. */
function scriptTagLoadsFile(openTag) {
  return /\bsrc\s*=/i.test(openTag);
}

/**
 * One pass: copy the page, skipping every `<script` that has `src=`.
 * A closed tag drops through `</script>`. A tag that never closes drops the opening tag only.
 * Inline scripts stay. This does not use `replace`, because deleting the letters `<script`
 * in one substitution can assemble a new script tag from the pieces around it.
 */
function stripOutsideScriptsOnce(source) {
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    const start = lower.indexOf('<script', i);
    if (start < 0) return out + source.slice(i);
    out += source.slice(i, start);
    const openEnd = source.indexOf('>', start);
    if (openEnd < 0) {
      if (scriptTagLoadsFile(source.slice(start))) return out;
      return out + source.slice(start);
    }
    const openTag = source.slice(start, openEnd + 1);
    if (!scriptTagLoadsFile(openTag)) {
      out += openTag;
      i = openEnd + 1;
      continue;
    }
    const close = lower.indexOf('</script', openEnd + 1);
    if (close < 0) {
      i = openEnd + 1;
      continue;
    }
    const closeEnd = source.indexOf('>', close);
    i = closeEnd < 0 ? source.length : closeEnd + 1;
  }
  return out;
}

/**
 * Drop every script tag that loads a file.
 * Repeat until the text stops changing: `<scrip` + a removed tag + `t src="…">` is a new
 * script tag, and one pass would leave it behind. A page that is still changing after
 * 32 passes is refused (empty), so a leftover outside script is never saved.
 */
export function stripOutsideScripts(html) {
  let source = String(html || '');
  for (let pass = 0; pass < 32; pass += 1) {
    const next = stripOutsideScriptsOnce(source);
    if (next === source) return source;
    source = next;
  }
  return '';
}

function capUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const cut = text.slice(0, low);
  const last = cut.lastIndexOf('>');
  return last > 0 ? cut.slice(0, last + 1) : cut;
}

/** Fence off, outside scripts off, then at most WEBSITE_HTML_MAX_BYTES. Empty when it is not an HTML page. */
export function prepareWebsiteHtml(raw) {
  const stripped = stripOutsideScripts(unwrapHtmlFence(raw)).trim();
  if (!/<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(stripped)) return '';
  const capped = capUtf8(stripped, WEBSITE_HTML_MAX_BYTES).trim();
  return /<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(capped) ? capped : '';
}

function artifactKind(row) {
  return ARTIFACT_KINDS.includes(row?.kind) ? row.kind : kindFromType(row?.type);
}

function withAccessHeaders(response, access) {
  if (!access?.headers) return response;
  for (const [name, value] of access.headers) {
    if (!['set-cookie', 'content-type', 'cache-control'].includes(name)) response.headers.set(name, value);
  }
  for (const cookie of access.headers.getSetCookie?.() || []) response.headers.append('Set-Cookie', cookie);
  return response;
}

/**
 * One engine call for the first version of a website or slides artifact (`kind`, the same POST /api/page).
 * A failure returns an error response and the caller saves nothing. There is no second call and no Gemini fallback.
 */
async function generateWebsitePage(topic, ownerToken, { env, fetcher, signal, incoming, kind = 'website' }) {
  const target = engineEndpoint(env, '/api/page');
  if (!target) return { error: noStore('The page engine is not configured on this server.', 503) };
  let headers;
  try {
    headers = await resolveEngineHeaders(env, ownerToken, { native: true, fetcher, incoming });
  } catch (error) {
    const message = error instanceof EngineAuthError ? error.message : 'The page engine is not configured on this server.';
    return { error: noStore(message, 503) };
  }
  let response;
  try {
    response = await fetcher(target, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(kind === 'slides' ? { topic, kind } : { topic }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
  } catch {
    return { error: noStore(PAGE_ERROR, 502) };
  }
  const body = await response.json().catch(() => null);
  if (response.status === 429 && body?.code === 'token_limit') {
    const message = typeof body.error === 'string' && body.error.trim() ? body.error : 'Daily agent token limit reached.';
    return { error: noStore(message, 429) };
  }
  const prepare = kind === 'slides' ? prepareSlidesHtml : prepareWebsiteHtml;
  const html = response.ok && typeof body?.html === 'string' ? prepare(body.html) : '';
  if (!response.ok || !html) {
    if (response.status === 503 && typeof body?.error === 'string' && body.error.trim() && body.error.length <= 300) {
      return { error: noStore(body.error, 503) };
    }
    return { error: noStore(PAGE_ERROR, 502) };
  }
  return { html };
}

/**
 * Handles /api/artifacts and /api/memories.
 *
 *   GET    /api/artifacts            -> { artifacts: [...] }
 *          ?cursor= or ?limit=       -> { artifacts, has_more, next_cursor }  (keyset page, ?q= ?type= ?source= ?bookmarked=)
 *   POST   /api/artifacts            -> { artifact: {...} }   (201)
 *   GET    /api/artifacts/:id        -> { artifact: {...} }   (404 when not the caller's or soft-deleted)
 *   PUT    /api/artifacts/:id        -> { artifact: {...} }   (200, rename / saved / kind)
 *   PATCH  /api/artifacts/:id        -> { artifact: {...} }   (200, title / tags / saved (is_bookmarked) / opened_at; never created_at)
 *   DELETE /api/artifacts/:id        -> 204                   (soft delete: sets deleted_at)
 *   GET    /api/artifacts/:id/file   -> { url, mimeType, expiresIn }  (a stored file, signed for 10 minutes)
 *   GET    /api/memories             -> { memories: [...] }   (?scope=, ?conversation_id=, ?topic=, ?tag=, ?q=, ?unread=)
 *          ?cursor= or ?limit=       -> { memories, has_more, next_cursor, unread_count }  (keyset page)
 *   GET    /api/memories/topics      -> { topics: [{ topic, count }] }
 *   POST   /api/memories/read-all    -> { updated, unread_count: 0 }  (the caller's unread memories)
 *   POST   /api/memories             -> { memory: {...} }     (201)
 *   GET    /api/memories/:id         -> { memory: {...} }     (404 when not the caller's or soft-deleted)
 *   PUT    /api/memories/:id         -> { memory: {...} }     (200, scope toggle / edit, body, tags, topic)
 *   POST   /api/memories/:id/read    -> { memory: {...} }     (sets read_at)
 *   DELETE /api/memories/:id         -> 204                   (soft delete: sets deleted_at)
 *   GET    /api/memories/:id/versions -> { versions: [...] } (earlier versions of the page, newest first)
 *   POST   /api/memories/:id/restore  -> { memory: {...} }   ({ versionId }: puts that version back)
 */
export async function handleArtifactsMemories(request, { env = process.env, fetcher = fetch } = {}) {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean);
  const resource = RESOURCES[parts[1]];
  if (parts[0] !== 'api' || !resource || parts.length > 4) return noStore('Not found.', 404);
  const id = parts[2] || '';
  const action = parts[3] || '';
  if (parts.length >= 3 && !ID.test(id)) return noStore('Not found.', 404);
  const subActions = parts[1] === 'artifacts' ? ['versions', 'revise', 'edit', 'restore', 'file'] : ['versions', 'restore', 'read', 'forget'];
  if (parts.length === 4 && !subActions.includes(action)) return noStore('Not found.', 404);
  // GET /api/memories/topics: the topic chips. PUT and DELETE on that path still reach a memory with that id.
  const topicsRoute = parts.length === 3 && parts[1] === 'memories' && id === 'topics' && request.method === 'GET';
  // POST /api/memories/read-all is matched before /:id, so "read-all" is never taken as a memory id.
  // PUT and DELETE on that path still reach a memory with that id, as with topics.
  const readAllRoute = parts.length === 3 && parts[1] === 'memories' && id === 'read-all' && request.method === 'POST';

  const allowed = parts.length === 2 ? ['GET', 'POST'] :
    topicsRoute ? ['GET'] :
    readAllRoute ? ['POST'] :
    parts.length === 3 ? (parts[1] === 'artifacts' ? ['DELETE', 'GET', 'PATCH', 'PUT'] : ['DELETE', 'GET', 'PUT']) :
    (action === 'versions' || action === 'file' ? ['GET'] : ['POST']);
  if (!allowed.includes(request.method)) return noStore('Method not allowed.', 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: resource.feature });
  } catch (error) {
    return noStore(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.', error.status || 503);
  }
  // Space Phase 1: owner-only, the same check as ai_access (isAiOwner, DUA_AI_OWNER_USER_ID when set).
  if (!isAiOwner(owner.user, env)) return noStore(`${resource.feature} is only for the owner account.`, 403);

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return noStore(`${resource.feature} storage is not configured.`, 503);
  const endpoint = `${base}/rest/v1/${resource.table}`;
  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' };
  const db = (path, init = {}) => fetcher(endpoint + path, {
    redirect: 'error',
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });

  try {
    if (topicsRoute) return await memoryTopics(db, owner.user.id);

    const ownerFilter = `owner_id=eq.${encodeURIComponent(owner.user.id)}`;

    // POST /api/memories/read-all: marks only the caller's own unread, live active memories as read.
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

    // POST /api/memories/:id/forget: marks forgotten=true + forgotten_at so prompts and lists hide it immediately
    // and auto-extraction never re-saves the same fact.
    if (parts.length === 4 && parts[1] === 'memories' && action === 'forget') {
      const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ forgotten: true, forgotten_at: new Date().toISOString() }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const updated = await response.json().catch(() => []);
      if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
      return ok({ memory: resource.present(updated[0]) });
    }

    // POST /api/memories/:id/read: sets read_at on the caller's own live memory.
    if (parts.length === 4 && parts[1] === 'memories' && action === 'read') {
      const response = await db(`?memory_id=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}${ACTIVE_MEMORY}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ read_at: new Date().toISOString() }),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const updated = await response.json().catch(() => []);
      if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
      return ok({ memory: resource.present(updated[0]) });
    }

    if (parts.length === 4 && parts[1] === 'memories') {
      const versions = (query) => fetcher(`${base}/rest/v1/dua_memory_versions?${query}&memory_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}`, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
      });
      if (action === 'versions') {
        const vRes = await versions(`select=${MEMORY_VERSION_COLUMNS}&order=id.desc&limit=${MEMORY_VERSIONS_MAX}`);
        if (vRes.status === 404) return noStore('Memory history is not set up. Apply the dua-memory-versions migration (see SUPABASE.md).', 503);
        if (!vRes.ok) return upstreamFailure(vRes.status);
        const vRows = await vRes.json().catch(() => null);
        if (!Array.isArray(vRows)) return noStore('Memory history returned an invalid list.', 502);
        return ok({ versions: vRows.map(presentMemoryVersion) });
      }

      // POST /api/memories/:id/restore { versionId }: the version's page is written back to the memory.
      // The recorder trigger keeps the page it replaces, so a restore can itself be undone.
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
      return ok({ memory: resource.present(updated[0]) });
    }

    if (parts.length === 4 && parts[1] === 'artifacts') {
      // 1. Verify artifact exists
      const artRes = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}&limit=1`, { method: 'GET' });
      if (!artRes.ok) return upstreamFailure(artRes.status);
      const artRows = await artRes.json().catch(() => []);
      if (!Array.isArray(artRows) || artRows.length === 0) return noStore('That item was not found.', 404);
      const currentArtifact = artRows[0];

      if (action === 'file') {
        if (!currentArtifact.file_path) return noStore('This artifact has no stored file.', 404);
        const storage = storageConfig(env);
        if (!storage.enabled) return noStore('File storage is not configured.', 503);
        try {
          const signed = await signDownload(storage, owner.token, currentArtifact.file_path, FILE_URL_SECONDS, { fetcher, signal: request.signal });
          return ok({ url: signed, mimeType: currentArtifact.mime_type, expiresIn: FILE_URL_SECONDS });
        } catch (error) {
          return noStore(error instanceof StorageError ? error.message : 'File storage is temporarily unavailable. Retry.', error.status || 502);
        }
      }

      if (action === 'versions' && request.method === 'GET') {
        const vRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=id,artifact_id,version_num,content,prompt_note,created_at&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
        });
        if (!vRes.ok) return upstreamFailure(vRes.status);
        const vRows = await vRes.json().catch(() => []);
        if (!Array.isArray(vRows)) return noStore('Artifact versions returned an invalid list.', 502);
        return ok({
          versions: vRows.map(r => ({
            id: r.id,
            artifactId: r.artifact_id,
            versionNum: r.version_num,
            content: r.content,
            promptNote: r.prompt_note,
            createdAt: r.created_at,
          })),
        });
      }

      const saveArtifactVersion = async (contentText, promptNoteText) => {
        const versionUrl = `${base}/rest/v1/dua_artifact_versions?select=version_num&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc&limit=1`;
        const insertNextVersion = async () => {
          const freshRes = await fetcher(versionUrl, {
            method: 'GET',
            headers,
            redirect: 'error',
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
          });
          const freshRows = freshRes.ok ? await freshRes.json().catch(() => []) : [];
          const freshVersion = Array.isArray(freshRows) && freshRows.length > 0 ? Number(freshRows[0].version_num) || 0 : 0;
          return fetcher(`${base}/rest/v1/dua_artifact_versions`, {
            method: 'POST',
            headers: {
              ...headers,
              'Content-Type': 'application/json',
              Prefer: 'return=representation',
            },
            body: JSON.stringify({
              artifact_id: id,
              owner_id: owner.user.id,
              version_num: freshVersion + 1,
              content: contentText,
              prompt_note: promptNoteText,
            }),
            redirect: 'error',
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
          });
        };
        let saveVRes = await insertNextVersion();
        if (saveVRes.status === 409) saveVRes = await insertNextVersion();
        if (saveVRes.status === 409) return { errorResponse: noStore('Failed to save artifact version.', 409) };
        if (!saveVRes.ok) return { errorResponse: upstreamFailure(saveVRes.status) };
        const savedV = (await saveVRes.json().catch(() => []))?.[0] || null;
        if (!savedV) return { errorResponse: noStore('Failed to save artifact version.', 502) };

        const patchArtRes = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
          body: JSON.stringify({
            updated_at_ms: Date.now(),
            size_bytes: Buffer.byteLength(contentText, 'utf8'),
            preview: artifactPreview(contentText) || null,
          }),
        });
        const updatedArt = (await patchArtRes.json().catch(() => []))?.[0] || currentArtifact;
        return {
          body: {
            artifact: resource.present(updatedArt),
            version: {
              id: savedV.id,
              artifactId: savedV.artifact_id,
              versionNum: savedV.version_num,
              content: savedV.content,
              promptNote: savedV.prompt_note,
              createdAt: savedV.created_at,
            },
          },
        };
      };

      if (action === 'edit' && request.method === 'POST') {
        let data;
        try { data = await readJsonLimited(request, ARTIFACT_EDIT_MAX_REQUEST); }
        catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
        const contentText = typeof data.content === 'string' ? data.content : '';
        if (!contentText.trim() || contentText.length > ARTIFACT_EDIT_MAX_CHARS) return noStore('Invalid content.', 400);
        const rawNote = typeof data.promptNote === 'string' ? data.promptNote.trim().slice(0, 200) : '';
        const saved = await saveArtifactVersion(contentText, rawNote || 'Manual edit');
        if (saved.errorResponse) return saved.errorResponse;
        return ok(saved.body, 201);
      }

      if (action === 'restore' && request.method === 'POST') {
        let data;
        try { data = await readJsonLimited(request, MAX_BODY); }
        catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
        const rawVid = data.versionId;
        const trimmedVid = typeof rawVid === 'string' ? rawVid.trim() : '';
        const vidFilter = UUID_REGEX.test(trimmedVid)
          ? encodeURIComponent(trimmedVid.toLowerCase())
          : (typeof rawVid === 'number' && Number.isSafeInteger(rawVid) && rawVid >= 1)
            ? String(rawVid)
            : (/^[1-9]\d{0,15}$/.test(trimmedVid) ? trimmedVid : '');
        if (!vidFilter) return noStore('Invalid versionId.', 400);
        const vRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=id,artifact_id,version_num,content&id=eq.${vidFilter}&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&limit=1`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
        });
        if (!vRes.ok) return upstreamFailure(vRes.status);
        const vRows = await vRes.json().catch(() => []);
        if (!Array.isArray(vRows) || vRows.length === 0) return noStore('That version was not found.', 404);
        const targetVersion = vRows[0];
        const saved = await saveArtifactVersion(String(targetVersion.content || ''), `Restored v${targetVersion.version_num}`);
        if (saved.errorResponse) return saved.errorResponse;
        return ok(saved.body, 201);
      }

      if (action === 'revise' && request.method === 'POST') {
        let data;
        try { data = await readJsonLimited(request, MAX_BODY); }
        catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);
        const instruction = typeof data.instruction === 'string' ? data.instruction.trim() : '';
        if (!instruction || instruction.length > 5000) return noStore('Invalid instruction.', 400);

        // Fetch latest version
        const latestRes = await fetcher(`${base}/rest/v1/dua_artifact_versions?select=version_num,content&artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=version_num.desc&limit=1`, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
        });
        const latestRows = latestRes.ok ? await latestRes.json().catch(() => []) : [];
        const latestRow = Array.isArray(latestRows) && latestRows.length > 0 ? latestRows[0] : null;
        const currentContent = latestRow ? latestRow.content : `${currentArtifact.title}\n${currentArtifact.url || ''}`;
        const kind = artifactKind(currentArtifact);

        // A website or slides artifact with no version yet is the page itself: one engine call, then save.
        // A later edit of that page stays on the document editor below. Neither path retries the model.
        if ((kind === 'website' || kind === 'slides') && !latestRow) {
          const access = await guardChatAccess(request, { env, fetcher });
          if (!access.allowed) return access.response;
          const page = await generateWebsitePage(instruction, owner.token, {
            env, fetcher, signal: request.signal, incoming: request.headers, kind,
          });
          if (page.error) return page.error;
          const saved = await saveArtifactVersion(page.html, instruction);
          if (saved.errorResponse) return saved.errorResponse;
          return withAccessHeaders(ok(saved.body, 201), access);
        }

        // A missing key is a server configuration error, not an empty revision.
        if (!env.GEMINI_API_KEY) return noStore('AI revision is not configured on this server.', 503);

        const access = await guardChatAccess(request, { env, fetcher });
        if (!access.allowed) return access.response;

        let revisedContent = '';
        const model = geminiModel(env);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
        const prompt = `You are an AI artifact editor in a collaborative studio.\n\nCurrent Content:\n${currentContent}\n\nRevision Instruction: ${instruction}\n\nGenerate the complete revised content for this artifact. Return ONLY the revised content without any introductory or conversational remarks.`;
        try {
          // The key goes in a header, never in the URL, so it cannot leak through logged URLs.
          const geminiRes = await fetcher(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
            body: JSON.stringify({
              contents: [{ role: 'user', parts: [{ text: prompt }] }],
              generationConfig: { maxOutputTokens: 8192, temperature: 0.3 },
            }),
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
          });
          if (geminiRes.ok) {
            const gJson = await geminiRes.json().catch(() => null);
            revisedContent = gJson?.candidates?.[0]?.content?.parts?.[0]?.text || '';
          }
        } catch {}
        if (kind === 'website') revisedContent = prepareWebsiteHtml(revisedContent);
        if (kind === 'slides') revisedContent = prepareSlidesHtml(revisedContent);
        if (!revisedContent.trim()) return noStore('Artifact revision failed. Retry.', 502);

        const saved = await saveArtifactVersion(revisedContent, instruction);
        if (saved.errorResponse) return saved.errorResponse;
        return withAccessHeaders(ok(saved.body, 201), access);
      }
    }

    if (request.method === 'GET' && parts.length === 3) {
      // GET /api/artifacts/:id and /api/memories/:id: the caller's own live row, else 404.
      const extraActive = resource.table === 'dua_memories' ? ACTIVE_MEMORY : '';
      const response = await db(`?select=*&${resource.idColumn}=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}${extraActive}&limit=1`, { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status);
      const found = await response.json().catch(() => null);
      if (!Array.isArray(found) || found.length === 0) return noStore('That item was not found.', 404);
      if (resource.table === 'dua_artifacts') return ok({ artifact: (await withThumbnails(found.slice(0, 1), owner, env, fetcher, request.signal))[0] });
      if (found[0]?.forgotten === true) return noStore('That item was not found.', 404);
      return ok({ memory: resource.present(found[0]) });
    }

    if (request.method === 'GET') {
      const url = new URL(request.url);
      const params = url.searchParams;
      // ?cursor= or ?limit= asks for a keyset page (Space Phase 1). Without either the list keeps its
      // old shape and order (updated_at_ms desc, at most LIST_LIMIT), so older app builds see no change.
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
      // A keyset page searches only from SPACE_QUERY_MIN characters; the old list keeps its own rule.
      const rawQuery = params.get('q');
      const pattern = searchPattern(paged && (rawQuery || '').trim().length < SPACE_QUERY_MIN ? null : rawQuery);
      if (pattern === null) return noStore('Invalid q.', 400);
      let filter = `${ownerFilter}${LIVE}${resource.table === 'dua_memories' ? ACTIVE_MEMORY : ''}`;
      // PostgREST logic groups (one or= each), ANDed together when there is more than one.
      const groups = [];
      if (resource.table === 'dua_artifacts') {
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
        // The old list matches the title only; a page matches the title or a tag (tags_text).
        // A plain (not or=) filter takes the value literally, so it is only URL-encoded.
        if (pattern && paged) groups.push(`title.ilike.${quoted(pattern)},tags_text.ilike.${quoted(pattern)}`);
        else if (pattern) filter += `&title=ilike.${encodeURIComponent(pattern)}`;
      }
      if (resource.table === 'dua_memories') {
        const scopeParam = params.get('scope');
        const convParam = params.get('conversation_id') || params.get('conversationId');
        const unreadParam = params.get('unread');
        if (convParam) {
          if (!UUID_REGEX.test(convParam)) return noStore('Invalid conversation_id.', 400);
          // Privacy boundary: retrieve global + current thread memories only
          filter += `&scope=in.(global,group:${convParam})`;
        } else if (scopeParam) {
          if (!SCOPE_REGEX.test(scopeParam)) return noStore('Invalid scope.', 400);
          filter += `&scope=eq.${encodeURIComponent(scopeParam)}`;
        }
        if (params.has('topic')) {
          // An empty topic lists the memories that have none yet.
          const topicParam = params.get('topic');
          if (topicParam.length > MEMORY_TOPIC_MAX || topicParam !== memoryTopic(topicParam)) return noStore('Invalid topic.', 400);
          filter += `&topic=eq.${encodeURIComponent(topicParam)}`;
        }
        const tagParam = params.get('tag');
        if (tagParam !== null && tagParam !== '') {
          if (!TAG.test(tagParam)) return noStore('Invalid tag.', 400);
          // tags=cs.{"x"}: the array contains this tag. The tag rule allows no `"`, `\`, `,` or braces.
          filter += `&tags=cs.${encodeURIComponent(`{"${tagParam}"}`)}`;
        }
        if (unreadParam !== null && unreadParam !== '') {
          if (unreadParam !== 'true' && unreadParam !== 'false') return noStore('Invalid unread.', 400);
          filter += unreadParam === 'true' ? '&read_at=is.null' : '&read_at=not.is.null';
        }
        // Title or summary, matched literally (a page also matches topic and tags). The value is
        // double-quoted for PostgREST's or=(), so commas and parentheses are safe.
        if (pattern && paged) {
          groups.push(['title', 'topic', 'summary', 'tags_text'].map(column => `${column}.ilike.${quoted(pattern)}`).join(','));
        } else if (pattern) {
          groups.push(`title.ilike.${quoted(pattern)},summary.ilike.${quoted(pattern)}`);
        }
      }
      const idColumn = resource.idColumn;
      // Keyset: rows strictly after the cursor in (created_at desc, id desc) order.
      if (cursor) groups.push(`created_at.lt.${quoted(cursor.ca)},and(created_at.eq.${quoted(cursor.ca)},${idColumn}.lt.${quoted(cursor.id)})`);
      if (groups.length === 1) filter += `&or=${encodeURIComponent(`(${groups[0]})`)}`;
      else if (groups.length > 1) filter += `&and=${encodeURIComponent(`(${groups.map(group => `or(${group})`).join(',')})`)}`;
      // One row past the page tells whether there is a next page.
      filter += paged ? `&order=created_at.desc,${idColumn}.desc&limit=${limit + 1}` : `&order=updated_at_ms.desc&limit=${LIST_LIMIT}`;

      const response = await db(`?select=*&${filter}`, { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status);
      const rows = await response.json();
      if (!Array.isArray(rows)) return noStore(`${resource.feature} returned an invalid list.`, 502);
      const visibleRows = resource.table === 'dua_memories' ? rows.filter(row => row?.forgotten !== true) : rows;
      const pageRows = paged ? visibleRows.slice(0, limit) : visibleRows;
      const items = resource.table === 'dua_artifacts'
        ? await withThumbnails(pageRows, owner, env, fetcher, request.signal)
        : pageRows.map(resource.present);
      if (!paged) return ok({ [parts[1]]: items });
      const hasMore = visibleRows.length > limit;
      let nextCursor = null;
      if (hasMore) {
        const last = pageRows[pageRows.length - 1];
        if (!last || typeof last.created_at !== 'string' || !CURSOR_TIME.test(last.created_at) || !ID.test(String(last[idColumn] ?? ''))) {
          return noStore(`${resource.feature} returned an invalid list.`, 502);
        }
        nextCursor = encodeCursor(last.created_at, last[idColumn]);
      }
      const body = { [parts[1]]: items, has_more: hasMore, next_cursor: nextCursor };
      if (resource.table === 'dua_memories') body.unread_count = await unreadCount(db, ownerFilter);
      return ok(body);
    }

    const maxRequest = resource.table === 'dua_memories' ? MEMORY_MAX_REQUEST : MAX_BODY;

    if (request.method === 'POST') {
      let data;
      try { data = await readJsonLimited(request, maxRequest); }
      catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
      const { row, error } = rowFrom(resource, data, owner.user.id, Date.now());
      if (error) return noStore(error, 400);
      // Upsert on the owner+id key: the app's undo path re-adds a deleted item,
      // and a retried POST must not fail with a duplicate-key error.
      const response = await db('?on_conflict=owner_id,' + resource.idColumn, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify(row),
      });
      if (!response.ok) return upstreamFailure(response.status);
      const saved = await response.json().catch(() => null);
      const stored = Array.isArray(saved) ? saved[0] : saved;
      if (!stored) return noStore(`${resource.feature} did not confirm the save.`, 502);
      return Response.json({ [resource.itemKey]: resource.present(stored) }, { status: 201, headers: { 'Cache-Control': 'no-store' } });
    }

    if (request.method === 'PUT' || request.method === 'PATCH') {
      let data;
      try { data = await readJsonLimited(request, maxRequest); }
      catch (error) { return noStore(error.status === 413 ? 'This item is too large.' : 'Invalid request.', error.status || 400); }
      if (!data || typeof data !== 'object' || Array.isArray(data)) return noStore('Invalid request.', 400);

      // PATCH reaches here for artifacts only (the allowed methods above).
      if (resource.table === 'dua_artifacts') return await updateArtifact(db, resource, id, owner.user.id, data, { patch: request.method === 'PATCH' });

      const patch = { updated_at_ms: Date.now() };
      if (data.scope !== undefined) {
        if (typeof data.scope !== 'string' || !SCOPE_REGEX.test(data.scope)) return noStore('Invalid scope.', 400);
        patch.scope = data.scope;
        if (data.scope.startsWith('group:')) {
          patch.source_conversation_id = data.scope.slice('group:'.length);
        } else if (data.scope === 'global' && data.sourceConversationId === null) {
          patch.source_conversation_id = null;
        }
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
      return ok({ memory: resource.present(updated[0]) });
    }

    // DELETE is a soft delete (202612240001): it sets deleted_at, and every read skips the row. The
    // owner filter is explicit as well as enforced by RLS, so a missing policy can never turn this
    // into a cross-account change. A second DELETE of the same item is 404.
    const response = await db(`?select=${resource.idColumn}&${resource.idColumn}=eq.${encodeURIComponent(id)}&${ownerFilter}${LIVE}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ deleted_at: new Date().toISOString() }),
    });
    if (!response.ok) return upstreamFailure(response.status);
    const removed = await response.json().catch(() => []);
    if (!Array.isArray(removed) || removed.length === 0) return noStore('That item was not found.', 404);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore(`${resource.feature} is temporarily unavailable. Retry.`, 502);
  }
}

/**
 * PUT /api/artifacts/:id: rename, bookmark (saved) or change kind. At least one field is required.
 * Renaming or re-kinding moves the artifact to the top (updated_at_ms); toggling saved does not.
 *
 * PATCH /api/artifacts/:id (Space Phase 1) also takes tags and opened_at, and is_bookmarked as the
 * Space name for saved (saved is the bookmark column; there is no second one). created_at can never
 * change: a request naming it is 400, and the database guard (space_guard_created_at) refuses it too.
 * Re-tagging moves the artifact to the top like a rename; opening it does not.
 */
async function updateArtifact(db, resource, id, ownerId, data, { patch: isPatch = false } = {}) {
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
  if (patch.title !== undefined || patch.kind !== undefined || patch.tags !== undefined) patch.updated_at_ms = Date.now();
  const response = await db(`?artifact_id=eq.${encodeURIComponent(id)}&owner_id=eq.${encodeURIComponent(ownerId)}${LIVE}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(patch),
  });
  if (!response.ok) return upstreamFailure(response.status);
  const updated = await response.json().catch(() => []);
  if (!Array.isArray(updated) || updated.length === 0) return noStore('That item was not found.', 404);
  return ok({ artifact: resource.present(updated[0]) });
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

/**
 * GET /api/memories/topics: { topics: [{ topic, count }] }, most memories first, then by name.
 * The empty topic (memories with none yet) is listed too, as "". The prune keeps at most 200
 * memories without a body per owner, so one page of 1000 rows covers every memory in practice.
 */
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

/**
 * Loads privacy-safe memories for the owner:
 * - If conversationId is given: loads where scope is 'global' OR 'group:<conversationId>'.
 * - If no conversationId: loads where scope is 'global' only.
 * - groupOnly (a shared group with members): only 'group:<conversationId>', never 'global'.
 * - Never returns memories tagged with other group:<id> scopes.
 */
const GRAPH_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'this', 'that', 'with', 'from', 'have', 'was',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'can', 'could', 'would', 'should', 'please',
  'tell', 'show', 'about', 'into', 'mera', 'meri', 'mere', 'kya', 'hai', 'hain', 'kaise', 'mein', 'ko', 'ka', 'ki', 'ke',
]);

function graphTokens(value, max = 24) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const matches = value.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]{2,}/gu) || [];
  const tokens = [];
  const seen = new Set();
  for (const token of matches) {
    if (GRAPH_STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= max) break;
  }
  return tokens;
}

const normalizeGraphKey = value => String(value || '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();

/**
 * Ranks already-scoped memory rows for a query using direct field matches (title, topic, tags, summary)
 * plus 1-hop topic and tag neighbor propagation within the same privacy-fenced candidate list.
 */
export function rankMemoryGraph(rows, query, { limit = 10 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const qTokens = graphTokens(query, 24);
  if (!qTokens.length) return rows.slice(0, safeLimit);

  const normalizedQuery = normalizeGraphKey(query);
  const directScores = new Array(rows.length).fill(0);
  const topicIndex = new Map();
  const tagIndex = new Map();
  const rowTopics = new Array(rows.length).fill('');
  const rowTags = new Array(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const titleStr = normalizeGraphKey(row.title);
    const titleSet = new Set(graphTokens(row.title, 64));
    const topicStr = normalizeGraphKey(row.topic);
    const topicSet = new Set(graphTokens(row.topic, 32));
    const summarySet = new Set(graphTokens(row.summary, 128));
    const tagsList = Array.isArray(row.tags) ? row.tags.map(normalizeGraphKey).filter(Boolean) : [];
    const tagTokenSet = new Set();
    for (const tag of tagsList) {
      for (const tok of graphTokens(tag, 16)) tagTokenSet.add(tok);
    }

    rowTopics[i] = topicStr;
    rowTags[i] = tagsList;
    if (topicStr) {
      if (!topicIndex.has(topicStr)) topicIndex.set(topicStr, new Set());
      topicIndex.get(topicStr).add(i);
    }
    for (const tag of tagsList) {
      if (!tagIndex.has(tag)) tagIndex.set(tag, new Set());
      tagIndex.get(tag).add(i);
    }

    let score = 0;
    for (const token of qTokens) {
      if (titleSet.has(token)) score += 4;
      if (topicSet.has(token)) score += 3;
      if (tagTokenSet.has(token) || tagsList.includes(token)) score += 3;
      if (summarySet.has(token)) score += 1.5;
    }
    if (score > 0 && titleStr && normalizedQuery.includes(titleStr) && titleStr.length >= 3) score += 6;
    directScores[i] = score;
  }

  const seeds = rows
    .map((_, idx) => ({ idx, score: directScores[idx] }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, 5);
  if (!seeds.length) return rows.slice(0, safeLimit);

  // 1-hop graph propagation across shared topic and tag edges inside this privacy-fenced candidate pool.
  const graphScores = new Array(rows.length).fill(0);
  for (const seed of seeds) {
    const topicKey = rowTopics[seed.idx];
    if (topicKey && topicIndex.has(topicKey)) {
      for (const neighbor of topicIndex.get(topicKey)) {
        if (neighbor !== seed.idx) graphScores[neighbor] = Math.max(graphScores[neighbor], seed.score * 0.45);
      }
    }
    for (const tag of rowTags[seed.idx]) {
      const linked = tagIndex.get(tag);
      if (!linked) continue;
      for (const neighbor of linked) {
        if (neighbor !== seed.idx) graphScores[neighbor] += Math.min(seed.score * 0.35, 3.5);
      }
    }
  }

  const order = rows.map((row, idx) => ({ row, idx, total: directScores[idx] + Math.min(graphScores[idx], 7) }));
  order.sort((a, b) => (b.total > 0) - (a.total > 0) || b.total - a.total || a.idx - b.idx);
  return order.slice(0, safeLimit).map(entry => entry.row);
}

export async function loadPrivacySafeMemories({ base, headers, ownerId, conversationId = null, fetcher = fetch, signal = null, limit = 10, groupOnly = false, query = '' }) {
  if (!base || !headers || !ownerId) return [];
  const validConversation = conversationId && UUID_REGEX.test(conversationId);
  // A shared group (groupOnly) never gets the owner's global memories; without a valid id it gets none.
  if (groupOnly && !validConversation) return [];
  const scopeFilter = groupOnly ? `scope=eq.group:${conversationId}`
    : validConversation ? `scope=in.(global,group:${conversationId})`
    : 'scope=eq.global';
  const ownerFilter = `owner_id=eq.${encodeURIComponent(ownerId)}${LIVE}${ACTIVE_MEMORY}`;
  const hasQuery = typeof query === 'string' && query.trim().length > 0;
  const fetchLimit = hasQuery ? Math.min(80, Math.max((Number(limit) || 10) * 6, 40)) : limit;
  const fields = hasQuery
    ? 'memory_id,title,summary,category,scope,source_conversation_id,tags,topic'
    : 'memory_id,title,summary,category,scope,source_conversation_id';
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=${fields}&${ownerFilter}&${scopeFilter}&order=updated_at_ms.desc&limit=${fetchLimit}`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const active = rows.filter(r => r && !r.deleted_at && r.forgotten !== true);
    return hasQuery ? rankMemoryGraph(active, query, { limit }) : active;
  } catch {
    return [];
  }
}

/** Formats memory rows into a structured notes block for context injection. */
export function formatMemories(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  return rows.filter(r => r && !r.deleted_at && r.forgotten !== true).map(r => {
    const scopeLabel = r.scope === 'global' ? 'global' : 'thread';
    const cat = r.category ? ` (${r.category})` : '';
    const body = r.summary ? `${r.title}: ${r.summary}` : r.title;
    return `- [${scopeLabel}${cat}] ${body}`.trim();
  }).join('\n');
}

/**
 * Up to 20 of the owner's existing topics, most used first, so auto-capture reuses them instead of
 * inventing near-duplicates. Any failure returns [] and extraction goes on without the hint.
 */
async function knownTopics({ base, key, owner, fetcher }) {
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=topic&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}${ACTIVE_MEMORY}&topic=neq.&limit=1000`, {
      method: 'GET',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const counts = new Map();
    for (const row of rows) {
      const topic = memoryTopic(row?.topic);
      if (topic) counts.set(topic, (counts.get(topic) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([topic]) => topic);
  } catch {
    return [];
  }
}

async function loadForgottenFacts({ base, key, owner, fetcher }) {
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=title,summary,forgotten&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}&forgotten=is.true&limit=200`, {
      method: 'GET',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && row.forgotten === true && !row.deleted_at);
  } catch {
    return [];
  }
}

/**
 * Background auto-extraction: extracts durable facts/preferences from a chat or task turn.
 * Runs non-blockingly via queueMicrotask, never affects the ongoing chat stream/response.
 */
export function triggerMemoryAutoExtraction({ userText, assistantText, conversationId = null, groupOnly = false, sourceType = 'chat', sourceLabel = '', owner, env = process.env, fetcher = fetch }) {
  if (env.DISABLE_MEMORY_EXTRACTION === '1' || !owner?.user?.id || !owner?.token) return;
  // A shared group keeps what is said there inside the group: nothing from it becomes a global memory.
  if (groupOnly && !(conversationId && UUID_REGEX.test(conversationId))) return;
  if (!userText || typeof userText !== 'string' || userText.length < 5) return;
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  const geminiKey = env.GEMINI_API_KEY;
  if (!base || !key || !geminiKey) return;

  const model = geminiModel(env);
  const extractUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  queueMicrotask(async () => {
    try {
      const known = await knownTopics({ base, key, owner, fetcher });
      const topicHint = known.length
        ? `\n\nTopics this user already has (reuse one when it fits, otherwise make a new one): ${known.join(', ')}`
        : '';
      const prompt = `You are a memory extractor for an AI assistant. Analyze this single conversation turn and extract 0 to 2 durable facts or user preferences worth remembering for future sessions.\n\nClassification rules:\n- "global": General preferences (e.g. coding style, preferred framework, tone, language, domain) that apply to ANY future conversation.\n- "thread": Project-specific, architecture, or sensitive thread facts (e.g. project setup, current repo name, local ports) that apply ONLY to this specific thread.\n\nSkip transient Q&A, greetings, one-off bugs, and sensitive data (passwords, tokens, keys, emails, secrets).\n\nEvery memory also gets a "topic": the subject it belongs to, 1 to 3 words in Title Case (for example "Dua App", "Health", "Travel").${topicHint}\n\nUser: ${userText.slice(0, 1500)}\nAssistant: ${(assistantText || '').slice(0, 1500)}\n\nReply with JSON ONLY:\n{"memories": [{"title": "short title max 50 chars", "summary": "brief summary max 200 chars", "category": "preference|fact|project", "scope": "global|thread", "topic": "1 to 3 words"}]}`;

      const res = await fetcher(extractUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 512, temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      const textVal = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanJson = textVal.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      const parsed = JSON.parse(cleanJson);
      const items = Array.isArray(parsed?.memories) ? parsed.memories : [];
      const forgottenRows = items.length ? await loadForgottenFacts({ base, key, owner, fetcher }) : [];
      const cleanSourceType = sourceType === 'task' ? 'task' : 'chat';
      const cleanSourceLabel = typeof sourceLabel === 'string' ? sourceLabel.trim().slice(0, 200) : '';

      for (const item of items.slice(0, 2)) {
        if (!item || typeof item !== 'object') continue;
        const title = (typeof item.title === 'string' ? item.title.trim() : '').slice(0, 200);
        const summary = (typeof item.summary === 'string' ? item.summary.trim() : '').slice(0, 2000);
        if (!title || isUnsafeMemory(title) || isUnsafeMemory(summary)) continue;
        if (isForgottenFactMatch({ title, summary }, forgottenRows)) continue;
        const topicRaw = memoryTopic(item.topic);
        const topic = topicRaw && !isUnsafeMemory(topicRaw) ? topicRaw : '';

        const isThread = Boolean(conversationId) && (groupOnly || item.scope === 'thread');
        const scope = isThread ? `group:${conversationId}` : 'global';
        const now = Date.now();
        const memId = 'mem_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);

        const row = {
          owner_id: owner.user.id,
          memory_id: memId,
          title,
          summary,
          timestamp: 'Just now',
          category: (typeof item.category === 'string' ? item.category.trim() : 'fact').slice(0, 40),
          url: null,
          scope,
          source_conversation_id: isThread ? conversationId : null,
          source_type: cleanSourceType,
          source_label: cleanSourceLabel,
          topic,
          forgotten: false,
          forgotten_at: null,
          created_at_ms: now,
          updated_at_ms: now,
        };

        await fetcher(`${base}/rest/v1/dua_memories`, {
          method: 'POST',
          headers: {
            apikey: key,
            Authorization: `Bearer ${owner.token}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify(row),
          signal: AbortSignal.timeout(10000),
        }).catch(() => {});
      }
    } catch {
      // Non-blocking background extraction never throws
    }
  });
}
