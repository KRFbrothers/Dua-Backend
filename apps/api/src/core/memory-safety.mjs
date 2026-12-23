// Shared memory safety, normalization, validation, cursor pagination, and HTTP response helpers
// for /api/artifacts and /api/memories.

export const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
export const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// The app's ids are opaque strings it generates; keep them to a safe path segment
// so an id can never change the URL's structure or reach another row.
export const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const SCOPE_REGEX = /^(global|group:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;
export const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const MAX_BODY = 16 * 1024;
// A memory page body is up to MEMORY_BODY_MAX characters, so its request may be larger than MAX_BODY.
export const MEMORY_MAX_REQUEST = 96 * 1024;
export const MEMORY_BODY_MAX = 20000;
export const MEMORY_TAGS_MAX = 10;
export const MEMORY_TOPIC_MAX = 40;
// One tag: 1 to 30 characters, starting with a letter or digit; then letters (with their combining
// marks, so Hindi and other Indic scripts work), digits, space, `_`, `.`, `-`.
export const TAG = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} _.-]{0,29}$/u;
export const LIST_LIMIT = 200;

// Space Phase 1 keyset pages: default and largest page, and the shortest q that searches.
export const SPACE_PAGE_DEFAULT = 20;
export const SPACE_PAGE_MAX = 50;
export const SPACE_QUERY_MIN = 2;

// Every read and update skips a soft-deleted row (202612240001).
export const LIVE = '&deleted_at=is.null';
// Active memory reads also skip forgotten rows (202612290001).
export const ACTIVE_MEMORY = '&forgotten=not.is.true';
export const SOURCE_TYPES = new Set(['chat', 'task']);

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
export const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;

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

export const invalidCursor = () => Response.json({ error: 'Invalid cursor.', code: 'INVALID_CURSOR' }, { status: 400, headers: { 'Cache-Control': 'no-store' } });

/** ?limit= for a keyset page: blank is the default, above the max is clamped, anything else is null. */
export function spaceLimit(raw) {
  if (raw === null || raw === '') return SPACE_PAGE_DEFAULT;
  if (!/^[0-9]{1,4}$/.test(raw) || Number(raw) < 1) return null;
  return Math.min(Number(raw), SPACE_PAGE_MAX);
}

/** A value double-quoted for a PostgREST or=() / and=() group; `\` and `"` are escaped. */
export const quoted = value => `"${value.replace(/[\\"]/g, match => '\\' + match)}"`;

/** An ISO timestamp for opened_at, or null. Returns undefined when the value is unusable. */
export function timestampOrNull(value) {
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

export function isUnsafeMemory(textValue) {
  if (!textValue || typeof textValue !== 'string') return true;
  return SECRET_PATTERNS.some(p => p.test(textValue));
}

/** Trims a value and enforces its length. Returns null when the value is unusable. */
export function text(value, max, required) {
  if (value === undefined || value === null) return required ? null : '';
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (required && !trimmed) return null;
  if (trimmed.length > max) return null;
  return trimmed;
}

/** Only http(s) links are stored: the app hands them to UrlOpener, which refuses other schemes. */
export function link(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) return undefined;
  let parsed;
  try { parsed = new URL(value); } catch { return undefined; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  return parsed.toString();
}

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

/** Maps an upstream Supabase failure to a safe message; raw upstream text is never returned. */
export function upstreamFailure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 403) return noStore('This account cannot use this list.', 403);
  if (status === 409) return noStore('That item already exists.', 409);
  if (status === 404) return noStore('This list is not set up. Apply the dua-artifacts-memories migration (see SUPABASE.md).', 503);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('The list is temporarily unavailable. Retry.', 502);
}
