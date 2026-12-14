// GET /api/graph: the Space Graph View around one artifact or memory (Phase 9, migration 202612250001).
//
// Owner-only, like the Space lists (artifacts-memories.mjs): resolveOwner (no friends) then isAiOwner,
// the same check behind ai_access. The database call is ONE PostgREST RPC, GET
// /rest/v1/rpc/space_graph_view, with the owner's token and the anon key (RLS applies, never a service
// key). GET makes PostgREST run it in a read-only transaction; the function is STABLE and carries
// "set statement_timeout = '3000ms'", and it reads the owner from auth.uid(), never from the client.
// The function returns { nodes, edges, total_nodes } and skips the edges query when no node matched.
//
// Query: focus=<artifact|memory>:<id> (required), depth (integer 0..3, default 2, never clamped),
// max_nodes (default 300, Math.trunc then clamped to 1..300).
// Errors are flat JSON { error, code } with Cache-Control: no-store:
//   400 INVALID_DEPTH (not a whole number, or negative)  400 DEPTH_TOO_DEEP (> 3)
//   403 FORBIDDEN (not the AI owner)  404 NODE_NOT_FOUND (bad, missing, not owned or soft-deleted focus)
//   503 GRAPH_TIMEOUT (SQLSTATE 57014, or no answer in time)  500 GRAPH_FAILED (anything else).
import { isAiOwner } from './account.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';

export const GRAPH_DEPTH_DEFAULT = 2;
export const GRAPH_DEPTH_MAX = 3;
export const GRAPH_MAX_NODES = 300;
export const GRAPH_EDGE_LIMIT = 600; // the database returns at most 601: the 601st only means "more"
const FOCUS = /^(artifact|memory):([A-Za-z0-9][A-Za-z0-9_-]{0,63})$/;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 8000;

const headers = { 'Cache-Control': 'no-store' };
const fail = (status, code, error) => Response.json({ error, code }, { status, headers });
const notFound = () => fail(404, 'NODE_NOT_FOUND', 'That item is not in your Space.');

/** depth as sent: missing or empty means the default; anything else must be a whole number 0..3. */
export function graphDepth(raw) {
  if (raw === null || raw === '') return { depth: GRAPH_DEPTH_DEFAULT };
  if (!/^\d+$/.test(raw.trim())) return { error: fail(400, 'INVALID_DEPTH', 'depth must be a whole number from 0 to 3.') };
  const depth = Number(raw.trim());
  if (depth > GRAPH_DEPTH_MAX) return { error: fail(400, 'DEPTH_TOO_DEEP', 'depth can be at most 3.') };
  return { depth };
}

/** max_nodes: Math.trunc, then 1..300, so 0 becomes 1 and 2.9 becomes 2. Missing or not a number: 300. */
export function graphMaxNodes(raw) {
  const value = raw === null || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(value)) return GRAPH_MAX_NODES;
  return Math.min(GRAPH_MAX_NODES, Math.max(1, Math.trunc(value)));
}

export async function handleGraph(request, { env = process.env, fetcher = fetch } = {}) {
  if (request.method !== 'GET') return fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: 'Space' });
  } catch (error) {
    const status = error instanceof StorageError && error.status ? error.status : 503;
    return fail(status, status === 403 ? 'FORBIDDEN' : status === 401 ? 'UNAUTHORIZED' : 'UNAVAILABLE',
      error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.');
  }
  if (!isAiOwner(owner.user, env)) return fail(403, 'FORBIDDEN', 'Space is only for the owner account.');

  const query = new URL(request.url).searchParams;
  const depth = graphDepth(query.get('depth'));
  if (depth.error) return depth.error;
  const maxNodes = graphMaxNodes(query.get('max_nodes'));
  const focus = String(query.get('focus') || '');
  if (!FOCUS.test(focus)) return notFound();

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return fail(503, 'UNAVAILABLE', 'Space storage is not configured.');

  const params = new URLSearchParams({ p_focus: focus, p_depth: String(depth.depth), p_max_nodes: String(maxNodes) });
  let response;
  try {
    response = await fetcher(base + '/rest/v1/rpc/space_graph_view?' + params, {
      method: 'GET',
      redirect: 'error',
      headers: { apikey: key, Authorization: 'Bearer ' + owner.token, Accept: 'application/json' },
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') return fail(503, 'GRAPH_TIMEOUT', 'The graph took too long. Try a smaller depth.');
    return fail(500, 'GRAPH_FAILED', 'The graph could not be loaded. Retry.');
  }
  let body = null;
  try { body = await readJsonLimited(response, MAX_RESPONSE_BYTES); } catch { body = null; }
  if (!response.ok) {
    if (body?.code === '57014') return fail(503, 'GRAPH_TIMEOUT', 'The graph took too long. Try a smaller depth.');
    return fail(500, 'GRAPH_FAILED', 'The graph could not be loaded. Retry.');
  }
  if (!body || !Array.isArray(body.nodes) || !Array.isArray(body.edges)) return fail(500, 'GRAPH_FAILED', 'The graph could not be loaded. Retry.');
  if (body.nodes.length === 0) return notFound();

  const edges = body.edges.slice(0, GRAPH_EDGE_LIMIT);
  const totalNodes = Number.isInteger(body.total_nodes) ? body.total_nodes : body.nodes.length;
  return Response.json({
    focus,
    depth: depth.depth,
    max_nodes: maxNodes,
    nodes: body.nodes,
    edges,
    total_nodes: totalNodes,
    nodes_truncated: totalNodes > body.nodes.length,
    edges_truncated: body.edges.length > GRAPH_EDGE_LIMIT,
  }, { headers });
}
