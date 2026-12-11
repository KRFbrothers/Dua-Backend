// Phase 1 feedback on assistant replies (migration 202612220001_dua_feedback_events).
//
//   POST /api/messages/:id/feedback   { kind }  -> 201 { feedback: { id, messageId, kind, createdAt } }
//   GET  /api/messages/:id/feedback             -> { messageId, rating: 'up' | 'down' | null, regenerations }
//
// kind is thumbs_up, thumbs_down, thumbs_cleared (undo a rating) or regenerate. Rows are append-only;
// the newest thumbs_* row is the current rating.
//
// AUTH and PRIVACY: Dua AI is owner-only (AGENTS.md rule 4.8), so only the AI owner reaches this route:
// resolveOwner without allowFriends, then isAiOwner. Every read and write uses the owner's own token and
// the anon key, so RLS (dua_feedback_events_*_own, dua_messages_select_own) and the composite foreign key
// keep a row on the owner's own message. Only ids and statuses are logged, never message text.
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { isAiOwner } from './account.mjs';
import { RequestRateLimiter } from './request-rate-limit.mjs';

export const FEEDBACK_KINDS = Object.freeze(['thumbs_up', 'thumbs_down', 'thumbs_cleared', 'regenerate']);
const RATINGS = { thumbs_up: 'up', thumbs_down: 'down', thumbs_cleared: null };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FEATURE = 'feedback';
const MAX_BODY_BYTES = 1024;
const MINUTE_LIMIT = 60;
const HISTORY_LIMIT = 200;
export const feedbackRateLimiter = new RequestRateLimiter();

const noStore = (error, status, headers = {}) =>
  Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

function failure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 404) return noStore('Feedback is not set up. Apply the 202612220001_dua_feedback_events migration (see SUPABASE.md).', 503);
  if (status === 409) return noStore('Message not found.', 404);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('Feedback is temporarily unavailable. Retry.', 502);
}

/** The message id of /api/messages/:id/feedback (lowercase), '' for a malformed id, or null for any other path. */
export function feedbackRoute(pathname) {
  const parts = pathname.split('/').filter(Boolean);
  if (parts.length !== 4 || parts[0] !== 'api' || parts[1] !== 'messages' || parts[3] !== 'feedback') return null;
  return UUID.test(parts[2]) ? parts[2].toLowerCase() : '';
}

/** Current rating and regenerate count from rows ordered newest first. */
export function summarize(rows) {
  const latest = rows.find(row => row.kind in RATINGS);
  return {
    rating: latest ? RATINGS[latest.kind] : null,
    regenerations: rows.filter(row => row.kind === 'regenerate').length,
  };
}

export async function handleFeedback(request, { env = process.env, fetcher = fetch, rateLimiter = feedbackRateLimiter } = {}) {
  const url = new URL(request.url);
  const messageId = feedbackRoute(url.pathname);
  if (!messageId) return noStore('Not found.', 404);
  if (!['GET', 'POST'].includes(request.method)) return noStore('Method not allowed.', 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: FEATURE });
  } catch (error) {
    return noStore(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.', error.status || 503);
  }
  if (!isAiOwner(owner.user, env)) return noStore('Only the Dua AI owner can rate replies.', 403);
  const limited = rateLimiter.consume(owner.user.id, MINUTE_LIMIT);
  if (!limited.allowed) return noStore('Too many requests. Retry shortly.', 429, { 'Retry-After': String(limited.retryAfterSeconds) });

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return noStore('Feedback storage is not configured.', 503);
  const db = (path, init = {}) => fetcher(`${base}/rest/v1/${path}`, {
    redirect: 'error',
    ...init,
    headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  const ownerFilter = `owner_id=eq.${encodeURIComponent(owner.user.id)}`;

  let body = null;
  if (request.method === 'POST') {
    try {
      body = await readJsonLimited(request, MAX_BODY_BYTES);
    } catch (error) {
      return noStore(error.status === 413 ? 'Body too large.' : 'Invalid JSON.', error.status === 413 ? 413 : 400);
    }
    if (!body || typeof body !== 'object' || !FEEDBACK_KINDS.includes(body.kind)) {
      return noStore(`Invalid kind. Must be ${FEEDBACK_KINDS.join(', ')}.`, 400);
    }
  }

  try {
    const found = await db(`dua_messages?select=id,role&id=eq.${messageId}&${ownerFilter}&limit=1`);
    if (!found.ok) return failure(found.status);
    const rows = await found.json().catch(() => null);
    if (!Array.isArray(rows)) return failure(502);
    if (!rows[0]) return noStore('Message not found.', 404);
    if (rows[0].role !== 'assistant') return noStore('Feedback is only for assistant replies.', 400);

    if (request.method === 'GET') {
      const history = await db(`dua_feedback_events?select=kind,created_at&message_id=eq.${messageId}&${ownerFilter}`
        + `&order=created_at.desc,id.desc&limit=${HISTORY_LIMIT}`);
      if (!history.ok) return failure(history.status);
      const events = await history.json().catch(() => null);
      if (!Array.isArray(events)) return failure(502);
      return ok({ messageId, ...summarize(events) });
    }

    const saved = await db('dua_feedback_events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ message_id: messageId, owner_id: owner.user.id, kind: body.kind }),
    });
    if (!saved.ok) return failure(saved.status);
    const [row] = await saved.json().catch(() => []) || [];
    if (!row) return failure(502);
    return ok({ feedback: { id: row.id, messageId: row.message_id, kind: row.kind, createdAt: row.created_at } }, 201);
  } catch (error) {
    console.error('[dua-feedback] storage request failed', error?.name || 'Error');
    return noStore('Feedback is temporarily unavailable. Retry.', 502);
  }
}
