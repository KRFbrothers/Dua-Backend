// GET /api/graph (Space Phase 9, migration 202612250001): owner-only, validation, the one RPC it sends
// and the flat { error, code } answers (400 / 403 / 404 / 503 / 500). PostgREST is a fake: the SQL itself
// is covered by apps/ai-engine/tests/test_space_graph_sql.py against a real PostgreSQL in CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleService } from '../src/server/service-handler.mjs';
import { graphDepth, graphMaxNodes } from '../src/core/graph.mjs';
import { filesEnv, router, SUPA, OTHER } from './files-helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

const RPC = SUPA + '/rest/v1/rpc/space_graph_view';
const node = (id, type = 'memory', depth = 1) => ({ id, node_type: type, label: 'Item ' + id, degree: 1, node_depth: depth });
const edge = (from, to) => ({ from_type: 'memory', from_id: from, to_type: 'memory', to_id: to, kind: 'related', weight: 1, created_at: '2026-12-14T03:00:00+00:00' });

function get(query, { method = 'GET' } = {}) {
  return new Request('https://dua.test/api/graph' + query, { method, headers: { authorization: 'Bearer user-token' } });
}
function rpc(answer) {
  return router([[url => url.startsWith(RPC), (url, init) => typeof answer === 'function' ? answer(url, init) : answer.clone()]]);
}
async function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.equal(body.code, code);
  assert.equal(typeof body.error, 'string');
  assert.ok(body.error.length > 0);
}

test('a friend or an account that is not the AI owner gets 403 and no RPC is sent', async () => {
  const friend = rpc(Response.json({ nodes: [node('m1')], edges: [], total_nodes: 1 }));
  const friendRouter = router([[RPC, () => assert.fail('no rpc for a friend')]], { email: 'friend@example.com' });
  await expectError(await handleService(get('?focus=memory:m1'), { env: { ...filesEnv, DUA_FRIEND_EMAILS: 'friend@example.com' }, fetcher: friendRouter }), 403, 'FORBIDDEN');
  await expectError(await handleService(get('?focus=memory:m1'), { env: { ...filesEnv, DUA_AI_OWNER_USER_ID: OTHER }, fetcher: friend }), 403, 'FORBIDDEN');
  assert.equal(friend.find(RPC).length, 0);
  assert.equal(friendRouter.find(RPC).length, 0);
});

test('depth: a bad value is 400 INVALID_DEPTH, more than 3 is 400 DEPTH_TOO_DEEP (never clamped)', async () => {
  const fetcher = rpc(Response.json({ nodes: [node('m1')], edges: [], total_nodes: 1 }));
  for (const depth of ['-1', '1.5', 'abc', '2e0', ' ', '0x2'])
    await expectError(await handleService(get('?focus=memory:m1&depth=' + encodeURIComponent(depth)), { env: filesEnv, fetcher }), 400, 'INVALID_DEPTH');
  for (const depth of ['4', '10', '999999'])
    await expectError(await handleService(get('?focus=memory:m1&depth=' + depth), { env: filesEnv, fetcher }), 400, 'DEPTH_TOO_DEEP');
  assert.equal(fetcher.find(RPC).length, 0, 'validation fails before the database');
  assert.deepEqual([graphDepth(null).depth, graphDepth('').depth, graphDepth('0').depth, graphDepth('3').depth], [2, 2, 0, 3]);
});

test('max_nodes is truncated and clamped to 1..300; missing or not a number means 300', () => {
  assert.deepEqual(['0', '2.9', '-5', '9999', 'abc', null, '', '300', '1'].map(graphMaxNodes), [1, 2, 1, 300, 300, 300, 300, 300, 1]);
});

test('focus: missing, malformed, or a node the owner does not have (no rows) is 404 NODE_NOT_FOUND', async () => {
  const empty = rpc(Response.json({ nodes: [], edges: [], total_nodes: 0 }));
  for (const focus of ['', '?focus=', '?focus=page:x', '?focus=memory:', '?focus=memory:-bad', '?focus=artifact:' + 'x'.repeat(65)])
    await expectError(await handleService(get(focus), { env: filesEnv, fetcher: empty }), 404, 'NODE_NOT_FOUND');
  assert.equal(empty.find(RPC).length, 0);
  await expectError(await handleService(get('?focus=artifact:art_other'), { env: filesEnv, fetcher: empty }), 404, 'NODE_NOT_FOUND');
  assert.equal(empty.find(RPC).length, 1);
});

test('SQLSTATE 57014 or no answer in time is 503 GRAPH_TIMEOUT; any other failure is 500 GRAPH_FAILED', async () => {
  const timeout = rpc(Response.json({ code: '57014', message: 'canceling statement due to statement timeout' }, { status: 500 }));
  await expectError(await handleService(get('?focus=memory:m1'), { env: filesEnv, fetcher: timeout }), 503, 'GRAPH_TIMEOUT');
  const slow = rpc(() => { throw new DOMException('The operation timed out.', 'TimeoutError'); });
  await expectError(await handleService(get('?focus=memory:m1'), { env: filesEnv, fetcher: slow }), 503, 'GRAPH_TIMEOUT');
  for (const answer of [
    Response.json({ code: 'PGRST202', message: 'Could not find the function' }, { status: 404 }),
    Response.json({ code: '42501', message: 'permission denied' }, { status: 403 }),
    new Response('not json', { status: 200 }),
    Response.json({ nodes: 'x' }),
  ]) await expectError(await handleService(get('?focus=memory:m1'), { env: filesEnv, fetcher: rpc(answer) }), 500, 'GRAPH_FAILED');
  const down = rpc(() => { throw new TypeError('fetch failed'); });
  await expectError(await handleService(get('?focus=memory:m1'), { env: filesEnv, fetcher: down }), 500, 'GRAPH_FAILED');
});

test('the owner gets one GET RPC with the owner token and the graph, edges capped at 600 of the 601 returned', async () => {
  const nodes = [node('m0', 'memory', 0), node('a1', 'artifact')];
  const edges = Array.from({ length: 601 }, (_, i) => edge('m0', 'm' + (i + 1)));
  const fetcher = rpc(Response.json({ nodes, edges, total_nodes: 7 }));
  const response = await handleService(get('?focus=memory:m0&max_nodes=2.9'), { env: filesEnv, fetcher });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.json();
  assert.deepEqual(body.nodes, nodes);
  assert.equal(body.edges.length, 600);
  assert.deepEqual({ focus: body.focus, depth: body.depth, max_nodes: body.max_nodes, total_nodes: body.total_nodes, nodes_truncated: body.nodes_truncated, edges_truncated: body.edges_truncated },
    { focus: 'memory:m0', depth: 2, max_nodes: 2, total_nodes: 7, nodes_truncated: true, edges_truncated: true });
  const [call] = fetcher.find(RPC);
  assert.equal(call.method, 'GET', 'GET: PostgREST runs it read-only');
  const params = new URL(call.url).searchParams;
  assert.deepEqual(Object.fromEntries(params), { p_focus: 'memory:m0', p_depth: '2', p_max_nodes: '2' });
  assert.ok(!params.has('p_owner_id'), 'the owner comes from the token, never the query');
  assert.equal(call.headers.get('authorization'), 'Bearer user-token');
  assert.equal(call.headers.get('apikey'), filesEnv.SUPABASE_ANON_KEY);
});

test('only GET is allowed', async () => {
  const fetcher = rpc(Response.json({ nodes: [], edges: [] }));
  await expectError(await handleService(get('?focus=memory:m1', { method: 'POST' }), { env: filesEnv, fetcher }), 405, 'METHOD_NOT_ALLOWED');
});

test('202612250001 and its rollback keep the shapes the route depends on', async () => {
  const sql = await readFile(MIGRATIONS + '202612250001_dua_space_graph.sql', 'utf8');
  assert.match(sql, /create or replace function public\.space_graph_view\(p_focus text, p_depth integer default 2, p_max_nodes integer default 300\)/);
  assert.match(sql, /stable security invoker set search_path = '' set statement_timeout = '3000ms'/);
  assert.match(sql, /create or replace function public\.space_graph\(\s*p_owner_id uuid, p_focus_type text, p_focus_id text/);
  assert.match(sql, /p_owner_id is distinct from auth\.uid\(\)/);
  assert.match(sql, /not \(\(nb\.t \|\| ':' \|\| nb\.nid\) = any \(w\.path\)\)/);
  assert.match(sql, /where e\.rk <= 601/);
  assert.match(sql, /perform set_config\('space\.skip_updated_at', 'on', true\)/);
  assert.match(sql, /perform set_config\('space\.skip_updated_at', prev, true\)/);
  assert.match(sql, /create trigger trg_space_edges_degree\s+after insert or update or delete on public\.space_edges/);
  assert.match(sql, /create unique index if not exists space_edges_owner_edge_key\s+on public\.space_edges \(owner_id, from_type, from_id, to_type, to_id, kind\)/);
  for (const policy of ['select', 'insert', 'update', 'delete']) assert.match(sql, new RegExp('create policy space_edges_' + policy + '_own on public\\.space_edges'));
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202612250001_dua_space_graph.rollback.sql', 'utf8');
  for (const dropped of ['function if exists public.space_graph_view(text, integer, integer)', 'table if exists public.space_edges', 'column if exists connection_count'])
    assert.ok(rollback.includes('drop ' + dropped), dropped);
});
