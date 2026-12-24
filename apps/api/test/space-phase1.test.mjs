// Space Phase 1 (migration 202612240001_dua_space_phase1): owner-only access, isolation between
// owners, keyset (cursor) pages, soft delete, memory read state and the artifact bookmark, plus the
// SQL text of the migration and its rollback.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleService } from '../src/server/service-handler.mjs';
import { decodeCursor, encodeCursor, SPACE_PAGE_MAX } from '../src/core/artifacts-memories.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

const env = filesEnv;

function call(method, path, body) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { authorization: 'Bearer user-token', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
const send = (fetcher, method, path, body, sendEnv = env) => handleService(call(method, path, body), { env: sendEnv, fetcher });

// created_at as PostgREST returns it: microseconds and an offset, so string order is time order.
const at = second => `2026-12-01T10:00:${String(second).padStart(2, '0')}.123456+00:00`;

/**
 * dua_artifacts / dua_memories standing in for PostgREST: the owner filter (RLS), deleted_at, read_at,
 * saved / kind / source, the or= / and= groups the handler sends (keyset and ilike search), the
 * created_at desc, id desc order, limit, PATCH on every matching row, and Prefer: count=exact.
 */
function spaceStore(table, idColumn, seed = []) {
  const rows = seed.map(row => ({ ...row }));
  const matches = (row, query) => {
    const owner = query.get('owner_id')?.replace(/^eq\./, '');
    if (owner && row.owner_id !== owner) return false;
    const id = query.get(idColumn)?.replace(/^eq\./, '');
    if (id !== undefined && row[idColumn] !== id) return false;
    if (query.get('deleted_at') === 'is.null' && row.deleted_at) return false;
    const read = query.get('read_at');
    if (read === 'is.null' && row.read_at) return false;
    if (read === 'not.is.null' && !row.read_at) return false;
    for (const column of ['saved', 'kind', 'source']) {
      const value = query.get(column);
      if (value !== null && String(row[column]) !== value.replace(/^(eq|is)\./, '')) return false;
    }
    const logic = `${query.get('or') || ''} ${query.get('and') || ''}`;
    const search = [...logic.matchAll(/(\w+)\.ilike\."((?:[^"\\]|\\.)*)"/g)];
    if (search.length) {
      const needle = search[0][2].replace(/^\*|\*$/g, '').replace(/\\(.)/g, '$1').toLowerCase();
      if (!search.some(([, column]) => String(column === 'tags_text' ? (row.tags || []).join(' ') : row[column] || '').toLowerCase().includes(needle))) return false;
    }
    const keyset = logic.match(/created_at\.lt\."([^"]+)",and\(created_at\.eq\."[^"]+",\w+\.lt\."([^"]+)"\)/);
    if (keyset && !(row.created_at < keyset[1] || (row.created_at === keyset[1] && row[idColumn] < keyset[2]))) return false;
    return true;
  };
  const route = [url => url.startsWith(`${SUPA}/rest/v1/${table}`), (url, init) => {
    const method = init.method || 'GET';
    const query = new URL(url).searchParams;
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'GET') {
      let list = rows.filter(row => matches(row, query));
      if ((query.get('order') || '').startsWith('created_at.desc')) {
        list.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a[idColumn] < b[idColumn] ? 1 : -1));
      }
      const total = list.length;
      if (query.get('limit')) list = list.slice(0, Number(query.get('limit')));
      const headers = new Headers(init.headers);
      const extra = (headers.get('prefer') || '').includes('count=exact') ? { 'content-range': `0-${Math.max(0, list.length - 1)}/${total}` } : {};
      return Response.json(list, { headers: extra });
    }
    if (method === 'POST') {
      const index = rows.findIndex(row => row.owner_id === body.owner_id && row[idColumn] === body[idColumn]);
      if (index >= 0) rows[index] = { ...rows[index], ...body }; else rows.push({ created_at: at(59), ...body });
      return Response.json([index >= 0 ? rows[index] : rows.at(-1)], { status: 201 });
    }
    if (method === 'PATCH') {
      const changed = rows.filter(row => matches(row, query));
      for (const row of changed) Object.assign(row, body);
      return Response.json(changed);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }];
  return { rows, route };
}

const artifactRow = (id, extra = {}) => ({
  owner_id: UID, artifact_id: id, title: `Item ${id}`, type: 'Doc', timestamp: '', size_bytes: 1, url: null,
  kind: 'document', saved: false, source: 'manual', conversation_id: null, agent_id: null, tags: [],
  created_at_ms: 1, updated_at_ms: 1, created_at: at(0), updated_at: at(0), deleted_at: null, opened_at: null, ...extra,
});
const memoryRow = (id, extra = {}) => ({
  owner_id: UID, memory_id: id, title: `Memory ${id}`, summary: '', timestamp: '', category: '', url: null,
  scope: 'global', source_conversation_id: null, body: '', tags: [], topic: '', importance: 50, read_at: null,
  created_at_ms: 1, updated_at_ms: 1, created_at: at(0), updated_at: at(0), deleted_at: null, ...extra,
});
const dataCalls = fetcher => fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/dua_artifacts`) || c.url.startsWith(`${SUPA}/rest/v1/dua_memories`));

test('Space routes are owner-only: a friend or an account that is not the AI owner gets 403 and no table is read', async () => {
  const routes = [
    ['GET', '/api/artifacts?limit=20'], ['GET', '/api/artifacts/art_1'], ['PATCH', '/api/artifacts/art_1', { is_bookmarked: true }],
    ['DELETE', '/api/artifacts/art_1'], ['POST', '/api/artifacts', { id: 'art_9', title: 'X', type: 'Doc' }],
    ['GET', '/api/memories?limit=20'], ['GET', '/api/memories/mem_1'], ['POST', '/api/memories/mem_1/read'],
    ['POST', '/api/memories/read-all'], ['DELETE', '/api/memories/mem_1'],
  ];
  const friendEnv = { ...env, DUA_FRIEND_EMAILS: 'friend@example.com' };
  for (const [method, path, body] of routes) {
    const friend = router([], { email: 'friend@example.com' });
    const res = await send(friend, method, path, body, friendEnv);
    assert.equal(res.status, 403, `friend ${method} ${path}`);
    assert.equal(friend.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length, 0, `friend ${method} ${path}`);
    // The owner's email but not DUA_AI_OWNER_USER_ID: isAiOwner (the ai_access check) refuses it.
    const notOwner = router([]);
    const denied = await send(notOwner, method, path, body, { ...env, DUA_AI_OWNER_USER_ID: OTHER });
    assert.equal(denied.status, 403, `id mismatch ${method} ${path}`);
    assert.equal(dataCalls(notOwner).length, 0);
  }
});

test('another owner\'s artifact or memory is 404 on every route and never in a list', async () => {
  const art = spaceStore('dua_artifacts', 'artifact_id', [artifactRow('art_other', { owner_id: OTHER }), artifactRow('art_mine')]);
  const mem = spaceStore('dua_memories', 'memory_id', [memoryRow('mem_other', { owner_id: OTHER })]);
  const fetcher = router([art.route, mem.route]);
  for (const [method, path, body] of [
    ['GET', '/api/artifacts/art_other'], ['PATCH', '/api/artifacts/art_other', { is_bookmarked: true }],
    ['PUT', '/api/artifacts/art_other', { saved: true }], ['DELETE', '/api/artifacts/art_other'],
    ['GET', '/api/memories/mem_other'], ['POST', '/api/memories/mem_other/read'], ['DELETE', '/api/memories/mem_other'],
  ]) {
    assert.equal((await send(fetcher, method, path, body)).status, 404, `${method} ${path}`);
  }
  assert.equal(art.rows[0].saved, false);
  assert.equal(art.rows[0].deleted_at, null);
  assert.equal(mem.rows[0].read_at, null);
  const listed = await (await send(fetcher, 'GET', '/api/artifacts?limit=50')).json();
  assert.deepEqual(listed.artifacts.map(a => a.id), ['art_mine']);
  // Every data call names the caller as owner; a workspace_id from the client is never used.
  const sent = dataCalls(fetcher).map(c => new URL(c.url).searchParams);
  assert.ok(sent.every(q => q.get('owner_id') === `eq.${UID}`));
  await send(fetcher, 'GET', `/api/memories?limit=5&workspace_id=${OTHER}&owner_id=${OTHER}`);
  const last = new URL(dataCalls(fetcher).find(c => c.url.includes('order=created_at')).url).searchParams;
  assert.equal(last.get('owner_id'), `eq.${UID}`);
  assert.equal(last.has('workspace_id'), false);
});

test('keyset pages walk every live artifact once, newest first, ties broken by id desc', async () => {
  // 45 live artifacts, two per created_at second, plus one soft-deleted and one of another owner.
  const seed = Array.from({ length: 45 }, (_, i) => artifactRow(`art_${String(i).padStart(2, '0')}`, { created_at: at(Math.floor(i / 2)) }));
  seed.push(artifactRow('art_gone', { created_at: at(30), deleted_at: at(31) }), artifactRow('art_theirs', { owner_id: OTHER, created_at: at(40) }));
  const art = spaceStore('dua_artifacts', 'artifact_id', seed);
  const fetcher = router([art.route]);
  const expected = seed.filter(r => r.owner_id === UID && !r.deleted_at)
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.artifact_id < b.artifact_id ? 1 : -1))
    .map(r => r.artifact_id);
  const seen = [];
  const sizes = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const res = await send(fetcher, 'GET', `/api/artifacts?limit=20&cursor=${cursor}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    seen.push(...body.artifacts.map(a => a.id));
    sizes.push(body.artifacts.length);
    if (!body.has_more) { assert.equal(body.next_cursor, null); break; }
    assert.equal(typeof body.next_cursor, 'string');
    cursor = body.next_cursor;
  }
  assert.deepEqual(sizes, [20, 20, 5]);
  assert.deepEqual(seen, expected, 'no duplicates, no skips, exact order');
  assert.equal(new Set(seen).size, 45);
  // Each page asked for one row more than it returns, ordered by created_at then id.
  const pageCalls = fetcher.calls.filter(c => c.url.includes('order=created_at.desc'));
  assert.ok(pageCalls.every(c => new URL(c.url).searchParams.get('limit') === '21'));
  assert.ok(pageCalls.every(c => new URL(c.url).searchParams.get('order') === 'created_at.desc,artifact_id.desc'));
  // The cursor is base64url({ ca, id }) of the last row on the page.
  const first = await (await send(fetcher, 'GET', '/api/artifacts?limit=20')).json();
  assert.deepEqual(decodeCursor(first.next_cursor), { ca: at(12), id: 'art_25' });
  assert.deepEqual(JSON.parse(Buffer.from(first.next_cursor, 'base64url').toString()), { ca: at(12), id: 'art_25' });
});

test('page size defaults to 20, is capped at 50, and the old list keeps its shape without cursor or limit', async () => {
  const art = spaceStore('dua_artifacts', 'artifact_id', Array.from({ length: 60 }, (_, i) => artifactRow(`art_${String(i).padStart(2, '0')}`, { created_at: at(i) })));
  const fetcher = router([art.route]);
  const byDefault = await (await send(fetcher, 'GET', '/api/artifacts?cursor=')).json();
  assert.equal(byDefault.artifacts.length, 20);
  const capped = await (await send(fetcher, 'GET', '/api/artifacts?limit=500')).json();
  assert.equal(capped.artifacts.length, SPACE_PAGE_MAX);
  assert.equal(capped.has_more, true);
  const legacy = await (await send(fetcher, 'GET', '/api/artifacts')).json();
  assert.deepEqual(Object.keys(legacy), ['artifacts']);
  assert.match(fetcher.calls.at(-1).url, /order=updated_at_ms\.desc&limit=200/);
  for (const limit of ['0', '-1', 'abc', '2.5']) {
    assert.equal((await send(fetcher, 'GET', `/api/artifacts?limit=${limit}`)).status, 400, limit);
  }
});

test('an invalid cursor is 400 INVALID_CURSOR before any table is read', async () => {
  const b64 = value => Buffer.from(value).toString('base64url');
  const bad = ['not a cursor!', b64('not json'), b64('[1,2]'), b64(JSON.stringify({ ca: 'yesterday', id: 'art_1' })),
    b64(JSON.stringify({ ca: at(1), id: '../x' })), b64(JSON.stringify({ ca: at(1) })), 'x'.repeat(300)];
  for (const path of ['/api/artifacts', '/api/memories']) {
    for (const cursor of bad) {
      const fetcher = router([]);
      const res = await send(fetcher, 'GET', `${path}?cursor=${encodeURIComponent(cursor)}`);
      assert.equal(res.status, 400, `${path} ${cursor}`);
      const body = await res.json();
      assert.equal(body.code, 'INVALID_CURSOR');
      assert.equal(typeof body.error, 'string');
      assert.equal(dataCalls(fetcher).length, 0);
    }
  }
  assert.deepEqual(decodeCursor(encodeCursor(at(5), 'mem_1')), { ca: at(5), id: 'mem_1' });
});

test('a keyset page searches title and tags from two characters, case-insensitively, and filters type, source and bookmark', async () => {
  const art = spaceStore('dua_artifacts', 'artifact_id', [
    artifactRow('art_a', { title: 'Launch deck', created_at: at(3) }),
    artifactRow('art_b', { title: 'Notes', tags: ['Q3 Plan'], created_at: at(2), saved: true, source: 'chat', kind: 'website' }),
    artifactRow('art_c', { title: 'Other', created_at: at(1) }),
  ]);
  const fetcher = router([art.route]);
  const ids = async path => (await (await send(fetcher, 'GET', path)).json()).artifacts.map(a => a.id);
  assert.deepEqual(await ids('/api/artifacts?limit=20&q=q3'), ['art_b']);
  assert.deepEqual(await ids('/api/artifacts?limit=20&q=LAUNCH'), ['art_a']);
  assert.match(new URL(fetcher.calls.at(-1).url).searchParams.get('or'), /^\(title\.ilike\."\*LAUNCH\*",tags_text\.ilike\."\*LAUNCH\*"\)$/);
  // One character does not search.
  assert.deepEqual(await ids('/api/artifacts?limit=20&q=q'), ['art_a', 'art_b', 'art_c']);
  assert.equal(new URL(fetcher.calls.at(-1).url).searchParams.has('or'), false);
  assert.deepEqual(await ids('/api/artifacts?limit=20&bookmarked=true'), ['art_b']);
  assert.deepEqual(await ids('/api/artifacts?limit=20&source=agent'), ['art_b']);
  assert.deepEqual(await ids('/api/artifacts?limit=20&type=website'), ['art_b']);
  // A search and a cursor together are two groups under and=().
  const page = await (await send(fetcher, 'GET', '/api/artifacts?limit=1&q=ot')).json();
  assert.equal(page.has_more, true);
  await send(fetcher, 'GET', `/api/artifacts?limit=1&q=ot&cursor=${page.next_cursor}`);
  assert.match(new URL(fetcher.calls.at(-1).url).searchParams.get('and'), /^\(or\(title\.ilike.*\),or\(created_at\.lt\./);
  for (const bad of ['bookmarked=yes', 'source=robot', 'type=deck']) {
    assert.equal((await send(fetcher, 'GET', `/api/artifacts?limit=20&${bad}`)).status, 400, bad);
  }
});

test('DELETE is a soft delete: gone from lists and GET, a second delete is 404, and the undo POST brings it back', async () => {
  const art = spaceStore('dua_artifacts', 'artifact_id', [artifactRow('art_1', { created_at: at(2) }), artifactRow('art_2', { created_at: at(1) })]);
  const mem = spaceStore('dua_memories', 'memory_id', [memoryRow('mem_1')]);
  const fetcher = router([art.route, mem.route]);
  assert.equal((await send(fetcher, 'DELETE', '/api/artifacts/art_1')).status, 204);
  assert.equal(art.rows.length, 2, 'the row is kept');
  assert.equal(typeof art.rows[0].deleted_at, 'string');
  assert.ok(fetcher.calls.every(c => c.method !== 'DELETE'), 'no hard delete');
  assert.deepEqual((await (await send(fetcher, 'GET', '/api/artifacts?limit=20')).json()).artifacts.map(a => a.id), ['art_2']);
  assert.deepEqual((await (await send(fetcher, 'GET', '/api/artifacts')).json()).artifacts.map(a => a.id), ['art_2']);
  assert.equal((await send(fetcher, 'GET', '/api/artifacts/art_1')).status, 404);
  assert.equal((await send(fetcher, 'PATCH', '/api/artifacts/art_1', { title: 'Back?' })).status, 404);
  assert.equal((await send(fetcher, 'DELETE', '/api/artifacts/art_1')).status, 404);
  const undo = await send(fetcher, 'POST', '/api/artifacts', { id: 'art_1', title: 'Item art_1', type: 'Doc' });
  assert.equal(undo.status, 201);
  assert.equal(art.rows[0].deleted_at, null);
  assert.equal((await send(fetcher, 'GET', '/api/artifacts/art_1')).status, 200);

  assert.equal((await send(fetcher, 'DELETE', '/api/memories/mem_1')).status, 204);
  assert.equal((await send(fetcher, 'GET', '/api/memories/mem_1')).status, 404);
  assert.equal((await send(fetcher, 'POST', '/api/memories/mem_1/read')).status, 404);
  const listed = await (await send(fetcher, 'GET', '/api/memories?limit=20')).json();
  assert.deepEqual(listed.memories, []);
  assert.equal(listed.unread_count, 0);
});

test('memories: is_new and unread_count, read sets read_at, read-all marks only the caller\'s live unread memories', async () => {
  const mem = spaceStore('dua_memories', 'memory_id', [
    memoryRow('mem_a', { created_at: at(3) }),
    memoryRow('mem_b', { created_at: at(2) }),
    memoryRow('mem_c', { created_at: at(1), read_at: at(1) }),
    memoryRow('mem_gone', { created_at: at(4), deleted_at: at(5) }),
    memoryRow('mem_theirs', { owner_id: OTHER, created_at: at(6) }),
  ]);
  const fetcher = router([mem.route]);
  let page = await (await send(fetcher, 'GET', '/api/memories?limit=20')).json();
  assert.deepEqual(page.memories.map(m => [m.id, m.is_new]), [['mem_a', true], ['mem_b', true], ['mem_c', false]]);
  assert.equal(page.unread_count, 2);
  assert.deepEqual((await (await send(fetcher, 'GET', '/api/memories?limit=20&unread=true')).json()).memories.map(m => m.id), ['mem_a', 'mem_b']);
  assert.deepEqual((await (await send(fetcher, 'GET', '/api/memories?limit=20&unread=false')).json()).memories.map(m => m.id), ['mem_c']);
  assert.equal((await send(fetcher, 'GET', '/api/memories?limit=20&unread=maybe')).status, 400);

  const read = await send(fetcher, 'POST', '/api/memories/mem_a/read');
  assert.equal(read.status, 200);
  const readBody = (await read.json()).memory;
  assert.equal(readBody.is_new, false);
  assert.equal(typeof readBody.readAt, 'string');
  assert.equal((await (await send(fetcher, 'GET', '/api/memories/mem_a')).json()).memory.is_new, false);

  // read-all is its own route, never a memory id.
  const all = await send(fetcher, 'POST', '/api/memories/read-all');
  assert.equal(all.status, 200);
  assert.deepEqual(await all.json(), { updated: 1, unread_count: 0 });
  const patch = fetcher.calls.at(-1);
  assert.equal(patch.method, 'PATCH');
  const sent = new URL(patch.url).searchParams;
  assert.equal(sent.get('owner_id'), `eq.${UID}`);
  assert.equal(sent.get('read_at'), 'is.null');
  assert.equal(sent.get('deleted_at'), 'is.null');
  assert.equal(sent.has('memory_id'), false);
  assert.equal(mem.rows.find(r => r.memory_id === 'mem_theirs').read_at, null, 'another owner is untouched');
  assert.equal(mem.rows.find(r => r.memory_id === 'mem_gone').read_at, null, 'a deleted memory is untouched');
  page = await (await send(fetcher, 'GET', '/api/memories?limit=20')).json();
  assert.equal(page.unread_count, 0);
  assert.ok(page.memories.every(m => m.is_new === false));
  assert.equal((await send(fetcher, 'GET', '/api/memories/read-all')).status, 404, 'GET read-all is a memory id that does not exist');
});

test('PATCH /api/artifacts/:id toggles the bookmark (saved), sets tags and opened_at, and never changes created_at', async () => {
  const art = spaceStore('dua_artifacts', 'artifact_id', [artifactRow('art_1', { created_at: at(7) })]);
  const fetcher = router([art.route]);
  let res = await send(fetcher, 'PATCH', '/api/artifacts/art_1', { is_bookmarked: true });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).artifact.saved, true);
  assert.equal(art.rows[0].saved, true);
  assert.deepEqual(fetcher.calls.at(-1).json, { saved: true }, 'a bookmark toggle does not move the item (no updated_at_ms)');
  res = await send(fetcher, 'PATCH', '/api/artifacts/art_1', { saved: false });
  assert.equal((await res.json()).artifact.saved, false);
  assert.deepEqual((await (await send(fetcher, 'GET', '/api/artifacts?limit=20&bookmarked=true')).json()).artifacts, []);

  const opened = '2026-12-13T18:00:00.000Z';
  res = await send(fetcher, 'PATCH', '/api/artifacts/art_1', { title: 'Renamed', tags: ['Q3', 'q3', 'Plan'], opened_at: opened });
  assert.equal(res.status, 200);
  const item = (await res.json()).artifact;
  assert.equal(item.title, 'Renamed');
  assert.deepEqual(item.tags, ['Q3', 'Plan']);
  assert.equal(item.openedAt, opened);
  assert.equal(item.createdAt, at(7));
  assert.equal(typeof fetcher.calls.at(-1).json.updated_at_ms, 'number');

  const before = dataCalls(fetcher).length;
  for (const body of [{ created_at: at(1) }, { createdAt: at(1), saved: true }, { created_at_ms: 5 }, { createdAtMs: 5 }]) {
    res = await send(fetcher, 'PATCH', '/api/artifacts/art_1', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.match((await res.json()).error, /created_at/);
  }
  for (const body of [{ is_bookmarked: 'yes' }, { tags: 'x' }, { opened_at: 'yesterday' }, {}, { title: '' }]) {
    assert.equal((await send(fetcher, 'PATCH', '/api/artifacts/art_1', body)).status, 400, JSON.stringify(body));
  }
  assert.equal(dataCalls(fetcher).length, before, 'refused before any database call');
  assert.equal(art.rows[0].created_at, at(7));
  // PATCH on a memory is not a route.
  assert.equal((await send(fetcher, 'PATCH', '/api/memories/mem_1', { title: 'x' })).status, 405);
});

test('202612240001 adds the Space columns, keyset indexes with a shape guard, and the created_at guard', async () => {
  const strip = sql => sql.replace(/^\s*--.*$/gm, '');
  const sql = strip(await readFile(MIGRATIONS + '202612240001_dua_space_phase1.sql', 'utf8'));
  for (const column of ['created_at', 'updated_at', 'deleted_at', 'opened_at']) {
    assert.match(sql, new RegExp(`alter table public\\.dua_artifacts add column if not exists ${column} timestamptz;`));
  }
  assert.match(sql, /add column if not exists tags text\[\] not null default '\{\}';/);
  assert.match(sql, /add column if not exists importance integer not null default 50;/);
  assert.match(sql, /check \(importance between 0 and 100\)/);
  assert.match(sql, /add column read_at timestamptz;/);
  assert.match(sql, /set created_at = to_timestamp\(created_at_ms \/ 1000\.0\) where created_at is null/);
  assert.match(sql, /on public\.dua_artifacts \(owner_id, created_at desc, artifact_id desc\)/);
  assert.match(sql, /on public\.dua_memories \(owner_id, created_at desc, memory_id desc\)/);
  assert.match(sql, /\(owner_id, created_at DESC, artifact_id DESC\)/);
  assert.match(sql, /from pg_indexes/);
  assert.match(sql, /create or replace function public\.space_guard_created_at\(\)/);
  assert.match(sql, /errcode = '23514'/);
  assert.match(sql, /current_setting\('space\.allow_created_at_change', true\)/);
  assert.match(sql, /current_setting\('space\.skip_updated_at', true\), 'off'\) <> 'on'/);
  assert.match(sql, /tg_argv\[0\], 'maintain_updated_at'\) = 'maintain_updated_at'/);
  assert.match(sql, /execute function public\.space_guard_created_at\('maintain_updated_at'\)/g);
  const guard = sql.slice(sql.indexOf('function public.space_guard_created_at'), sql.indexOf('revoke all on function public.space_guard_created_at'));
  assert.doesNotMatch(guard, /exception\s+when/i, 'no per-row BEGIN ... EXCEPTION subtransaction');
  assert.doesNotMatch(sql, /workspace_id|visibility|create table/i);
  assert.match(sql, /notify pgrst, 'reload schema';/);
});

test('202612240001 rollback drops only what the forward file added and removes soft-deleted rows', async () => {
  const strip = sql => sql.replace(/^\s*--.*$/gm, '');
  const rollback = strip(await readFile(MIGRATIONS + '../rollbacks/202612240001_dua_space_phase1.rollback.sql', 'utf8'));
  assert.match(rollback, /drop trigger if exists dua_artifacts_guard_created_at on public\.dua_artifacts;/);
  assert.match(rollback, /drop trigger if exists dua_memories_guard_created_at on public\.dua_memories;/);
  assert.match(rollback, /drop function if exists public\.space_guard_created_at\(\);/);
  assert.match(rollback, /drop index if exists public\.dua_artifacts_owner_created_id;/);
  assert.match(rollback, /drop index if exists public\.dua_memories_owner_created_id;/);
  assert.match(rollback, /delete from public\.dua_artifacts where deleted_at is not null;/);
  assert.match(rollback, /delete from public\.dua_memories where deleted_at is not null;/);
  assert.doesNotMatch(rollback, /drop table/i);
  assert.doesNotMatch(rollback, /created_at_ms|updated_at_ms/);
  // dua_memories.tags belongs to 202612080001 and stays.
  const memoriesDrop = rollback.slice(rollback.indexOf('alter table public.dua_memories\n'));
  assert.doesNotMatch(memoriesDrop, /drop column if exists tags,/);
});

test('GET /api/memories supports fields=summary, avoids select=*, and starts unreadCount concurrently', async () => {
  const bigBody = 'M'.repeat(15000);
  const mem = spaceStore('dua_memories', 'memory_id', [
    memoryRow('mem_big', { created_at: at(2), body: bigBody }),
    memoryRow('mem_small', { created_at: at(1), body: 'short', read_at: at(1) }),
  ]);
  const fetcher = router([mem.route]);

  const fullRes = await send(fetcher, 'GET', '/api/memories?limit=20');
  assert.equal(fullRes.status, 200);
  const fullText = await fullRes.text();
  const fullSelect = new URL(dataCalls(fetcher).find(c => c.url.includes('order=created_at')).url).searchParams.get('select');
  assert.notEqual(fullSelect, '*');
  assert.ok(fullSelect.split(',').includes('body'));
  assert.ok(!fullSelect.split(',').includes('tags_text'));
  assert.equal(JSON.parse(fullText).memories[0].body, bigBody);

  // Paged ?fields=summary omits body from PostgREST select= and from JSON items.
  const pagedSummaryRes = await send(fetcher, 'GET', '/api/memories?limit=20&fields=summary');
  assert.equal(pagedSummaryRes.status, 200);
  const pagedSummaryCall = dataCalls(fetcher).filter(c => c.url.includes('order=created_at')).at(-1);
  const summaryCols = new URL(pagedSummaryCall.url).searchParams.get('select').split(',');
  assert.ok(!summaryCols.includes('body'));
  assert.ok(!summaryCols.includes('tags_text'));
  const pagedSummaryText = await pagedSummaryRes.text();
  assert.ok(Buffer.byteLength(pagedSummaryText) < Buffer.byteLength(fullText), 'summary payload is smaller');
  const pagedSummaryBody = JSON.parse(pagedSummaryText);
  assert.equal(pagedSummaryBody.unread_count, 1);
  assert.ok(pagedSummaryBody.memories.every(m => !Object.hasOwn(m, 'body')));

  // Unpaged ?fields=summary also omits body.
  const unpagedSummaryRes = await send(fetcher, 'GET', '/api/memories?fields=summary');
  assert.equal(unpagedSummaryRes.status, 200);
  const unpagedSummaryBody = await unpagedSummaryRes.json();
  assert.ok(unpagedSummaryBody.memories.every(m => !Object.hasOwn(m, 'body')));

  // Unknown fields value is rejected with 400 before calling Supabase.
  const before = dataCalls(fetcher).length;
  const badRes = await send(fetcher, 'GET', '/api/memories?limit=20&fields=verbose');
  assert.equal(badRes.status, 400);
  assert.equal(dataCalls(fetcher).length, before);

  // Paged GET /api/memories starts unreadCount before the list query resolves.
  let resolveList;
  let resolveUnread;
  const listDeferred = new Promise(resolve => { resolveList = resolve; });
  const unreadDeferred = new Promise(resolve => { resolveUnread = resolve; });
  let listStarted = false;
  let unreadStarted = false;
  const parallelFetcher = router([
    [url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), (_url, init) => {
      const prefer = new Headers(init.headers).get('prefer') || '';
      if (prefer.includes('count=exact')) {
        unreadStarted = true;
        return unreadDeferred;
      }
      listStarted = true;
      return listDeferred;
    }],
  ]);
  const pending = send(parallelFetcher, 'GET', '/api/memories?limit=10&fields=summary');
  for (let i = 0; i < 20 && !(listStarted && unreadStarted); i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(listStarted, true);
  assert.equal(unreadStarted, true, 'unreadCount must start before list query resolves');

  resolveUnread(new Response(JSON.stringify([{ memory_id: 'mem_big' }]), {
    status: 200,
    headers: { 'content-type': 'application/json', 'content-range': '0-0/1' },
  }));
  resolveList(Response.json([memoryRow('mem_big', { created_at: at(2), body: bigBody })]));
  const parallelRes = await pending;
  assert.equal(parallelRes.status, 200);
  const parallelBody = await parallelRes.json();
  assert.equal(parallelBody.unread_count, 1);
  assert.equal(Object.hasOwn(parallelBody.memories[0], 'body'), false);
});
