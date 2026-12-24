import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { prepareWebsiteHtml, triggerMemoryAutoExtraction, WEBSITE_HTML_MAX_BYTES } from '../src/core/artifacts-memories.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = filesEnv;

function call(method, path, body, { token = 'user-token', headers = {} } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/**
 * A tiny in-memory stand-in for the two Supabase tables.
 * It honours the owner filter and the on_conflict upsert the handler relies on,
 * so the tests exercise the real request shapes rather than a stub that agrees
 * with whatever the handler happens to send.
 * Phase 3: also handles PATCH (scope toggle) and scope/conversation_id query filters.
 */
const CONV_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONV_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function store(table, idColumn) {
  const rows = [];
  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/${table}`), (url, init) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const query = new URL(url).searchParams;
    if (method === 'GET') {
      const owner = query.get('owner_id');
      const scopeParam = query.get('scope');
      const conversationIdParam = query.get('conversation_id');
      let list = rows.filter(row => !owner || row.owner_id === owner.replace('eq.', ''));
      // Soft delete (202612240001): deleted_at=is.null skips a deleted row.
      if (query.get('deleted_at') === 'is.null') list = list.filter(row => !row.deleted_at);
      // scope=in.(global,group:<id>) filter
      if (scopeParam && scopeParam.startsWith('in.(')) {
        const values = scopeParam.slice(4, -1).split(',');
        list = list.filter(row => values.includes(row.scope ?? 'global'));
      } else if (scopeParam && scopeParam.startsWith('eq.')) {
        list = list.filter(row => (row.scope ?? 'global') === scopeParam.slice(3));
      }
      // conversation_id filter
      if (conversationIdParam) {
        const convId = conversationIdParam.replace('eq.', '');
        list = list.filter(row => row.source_conversation_id === convId);
      }
      return Response.json(list);
    }
    if (method === 'POST') {
      const existing = rows.findIndex(row => row.owner_id === body.owner_id && row[idColumn] === body[idColumn]);
      if (existing >= 0) rows[existing] = body; else rows.push(body);
      return Response.json([body], { status: 201 });
    }
    if (method === 'PATCH') {
      const id = query.get(idColumn)?.replace('eq.', '');
      const owner = query.get('owner_id')?.replace('eq.', '');
      const live = query.get('deleted_at') === 'is.null';
      const idx = rows.findIndex(row => row[idColumn] === id && (!owner || row.owner_id === owner) && (!live || !row.deleted_at));
      if (idx < 0) return Response.json([]);
      rows[idx] = { ...rows[idx], ...body };
      return Response.json([rows[idx]]);
    }
    if (method === 'DELETE') {
      const id = query.get(`${idColumn}`)?.replace('eq.', '');
      const owner = query.get('owner_id')?.replace('eq.', '');
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i][idColumn] === id && (!owner || rows[i].owner_id === owner)) rows.splice(i, 1);
      }
      return Response.json(rows.length === before ? [] : [{ [idColumn]: id }]);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];
  return { rows, routes };
}

const artifact = { id: 'art_q3_deck', title: 'Q3 Launch Deck', type: 'Webpage', timestamp: 'Aaj', sizeBytes: 2411724, url: 'https://static.teamily.ai/sites/demo/q3-deck/index.html' };
// Artifacts v2 (202612070001) adds five fields to every response; an old-shape create gets these defaults.
// Artifact files (202612110001) add filePath, mimeType, preview and thumbnailUrl to every response; a
// create without a file gets these empty values. A website link is not a thumbnail.
// Space Phase 1 (202612240001) adds tags, openedAt, createdAt and updatedAt; a row without those columns
// answers with these defaults.
const artifactOut = { ...artifact, kind: 'website', saved: false, source: 'manual', conversationId: null, agentId: null,
  filePath: null, mimeType: null, preview: '', thumbnailUrl: null, tags: [], openedAt: null, createdAt: null, updatedAt: null };
// Phase 3: memory now includes scope and sourceConversationId.
const memory = { id: 'mem_brand_green', title: 'Brand green is #087C45', summary: 'Never purple or blue.', timestamp: '4 din pehle', category: 'Preference', url: null, scope: 'global', sourceConversationId: null };
// Memory pages (202612080001) add body, tags, topic and the two row times to every response; an
// old-shape create gets these defaults. The times are the server clock, so `withoutTimes` drops them.
// Space Phase 1 (202612240001) adds importance, readAt, is_new, createdAt and updatedAt, with these defaults.
const memoryOut = {
  ...memory,
  text: 'Brand green is #087C45: Never purple or blue.',
  source_type: null,
  source_label: '',
  body: '',
  tags: [],
  topic: '',
  importance: 50,
  readAt: null,
  is_new: true,
  createdAt: null,
  updatedAt: null,
  created_at: null,
  forgotten: false,
  forgotten_at: null,
};
const withoutTimes = ({ createdAtMs, updatedAtMs, ...rest }) => rest;

test('artifacts: create, list and delete round-trip through the owner-scoped table', async () => {
  const { rows, routes } = store('dua_artifacts', 'artifact_id');
  const fetcher = router(routes);

  const created = await handleService(call('POST', '/api/artifacts', artifact), { env, fetcher });
  assert.equal(created.status, 201);
  assert.deepEqual((await created.json()).artifact, artifactOut);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].owner_id, UID);
  assert.equal(rows[0].artifact_id, 'art_q3_deck');
  assert.equal(rows[0].size_bytes, 2411724);

  const listed = await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  assert.equal(listed.status, 200);
  assert.deepEqual((await listed.json()).artifacts, [artifactOut]);

  // DELETE is a soft delete (202612240001): the row stays with deleted_at set and leaves the list.
  const deleted = await handleService(call('DELETE', '/api/artifacts/art_q3_deck'), { env, fetcher });
  assert.equal(deleted.status, 204);
  assert.equal(rows.length, 1);
  assert.equal(typeof rows[0].deleted_at, 'string');
  assert.deepEqual((await (await handleService(call('GET', '/api/artifacts'), { env, fetcher })).json()).artifacts, []);
});

test('memories: create, list and delete round-trip, and a null url stays null', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);

  const created = await handleService(call('POST', '/api/memories', memory), { env, fetcher });
  assert.equal(created.status, 201);
  const saved = (await created.json()).memory;
  assert.deepEqual(withoutTimes(saved), memoryOut);
  assert.equal(typeof saved.createdAtMs, 'number');
  assert.equal(saved.updatedAtMs, saved.createdAtMs);
  assert.equal(saved.url, null);
  assert.equal(rows[0].memory_id, 'mem_brand_green');

  const listed = await handleService(call('GET', '/api/memories'), { env, fetcher });
  assert.deepEqual((await listed.json()).memories, [saved]);

  assert.equal((await handleService(call('DELETE', '/api/memories/mem_brand_green'), { env, fetcher })).status, 204);
  assert.equal(typeof rows[0].deleted_at, 'string');
  assert.deepEqual((await (await handleService(call('GET', '/api/memories'), { env, fetcher })).json()).memories, []);
});

test('a repeated POST upserts instead of failing, so the undo path can re-add an item', async () => {
  const { rows, routes } = store('dua_artifacts', 'artifact_id');
  const fetcher = router(routes);
  assert.equal((await handleService(call('POST', '/api/artifacts', artifact), { env, fetcher })).status, 201);
  const again = await handleService(call('POST', '/api/artifacts', { ...artifact, title: 'Q3 Launch Deck (v2)' }), { env, fetcher });
  assert.equal(again.status, 201);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'Q3 Launch Deck (v2)');
});

test('the owner is taken from the verified session, never from the request body', async () => {
  const { rows, routes } = store('dua_artifacts', 'artifact_id');
  const fetcher = router(routes);
  await handleService(call('POST', '/api/artifacts', { ...artifact, owner_id: OTHER, ownerId: OTHER }), { env, fetcher });
  assert.equal(rows[0].owner_id, UID);
});

test('a delete only removes the caller\'s own row', async () => {
  const { rows, routes } = store('dua_artifacts', 'artifact_id');
  rows.push({ ...artifact, owner_id: OTHER, artifact_id: 'art_q3_deck', size_bytes: 1, created_at_ms: 1, updated_at_ms: 1 });
  const fetcher = router(routes);
  const response = await handleService(call('DELETE', '/api/artifacts/art_q3_deck'), { env, fetcher });
  assert.equal(response.status, 404);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].owner_id, OTHER);
});

test('invalid input is refused before any database call', async () => {
  const fetcher = router([]);
  const cases = [
    ['/api/artifacts', { ...artifact, id: '../memories' }, 'Invalid id.'],
    ['/api/artifacts', { ...artifact, id: 'x?admin=1' }, 'Invalid id.'],
    ['/api/artifacts', { ...artifact, title: '   ' }, 'Invalid title.'],
    ['/api/artifacts', { ...artifact, title: 'x'.repeat(201) }, 'Invalid title.'],
    ['/api/artifacts', { ...artifact, sizeBytes: -1 }, 'Invalid sizeBytes.'],
    ['/api/artifacts', { ...artifact, sizeBytes: '12' }, 'Invalid sizeBytes.'],
    ['/api/artifacts', { ...artifact, url: 'javascript:alert(1)' }, 'Invalid url.'],
    ['/api/artifacts', { ...artifact, url: 'file:///etc/passwd' }, 'Invalid url.'],
    ['/api/memories', { ...memory, summary: 'x'.repeat(2001) }, 'Invalid summary.'],
  ];
  for (const [path, body, message] of cases) {
    const response = await handleService(call('POST', path, body), { env, fetcher });
    assert.equal(response.status, 400, `${path} ${JSON.stringify(body).slice(0, 60)}`);
    assert.equal((await response.json()).error, message);
  }
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('a signed-out request is refused with 401 and never reaches the database', async () => {
  const fetcher = router([]);
  const response = await handleService(call('GET', '/api/artifacts', null, { token: '' }), { env, fetcher });
  assert.equal(response.status, 401);
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('a different account is refused with 403', async () => {
  const fetcher = router([], { email: 'someone-else@example.com' });
  const response = await handleService(call('GET', '/api/memories'), { env, fetcher });
  assert.equal(response.status, 403);
  // Space Phase 1: owner-only, so no table is read at all.
  assert.deepEqual(fetcher.find(SUPA + '/rest/v1/').map(call => call.url.split('?')[0]), []);
});

test('unknown paths, bad ids and wrong methods are 404/405, not a database call', async () => {
  const fetcher = router([]);
  assert.equal((await handleService(call('GET', '/api/artifact'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/artifacts/a/b'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/artifacts/..%2Fmemories'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('PUT', '/api/artifacts'), { env, fetcher })).status, 405);
  assert.equal((await handleService(call('POST', '/api/memories/mem_brand_green', memory), { env, fetcher })).status, 405);
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('an upstream failure is reported as a safe message, never as raw upstream text', async () => {
  const fetcher = router([[(url, init) => url.startsWith(SUPA + '/rest/v1/dua_artifacts'), () => Response.json({ message: 'relation "dua_artifacts" does not exist', code: '42P01' }, { status: 404 })]]);
  const response = await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.match(body.error, /not set up/);
  assert.doesNotMatch(JSON.stringify(body), /42P01|relation/);
});

test('a missing table is not silently reported as an empty list', async () => {
  const fetcher = router([[(url, init) => url.startsWith(SUPA + '/rest/v1/dua_memories'), () => new Response(null, { status: 404 })]]);
  const response = await handleService(call('GET', '/api/memories'), { env, fetcher });
  assert.equal(response.status, 503);
});

test('the list is capped and ordered newest first', async () => {
  const { routes } = store('dua_artifacts', 'artifact_id');
  const fetcher = router(routes);
  await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  const request = fetcher.find(SUPA + '/rest/v1/dua_artifacts')[0];
  assert.match(request.url, /order=updated_at_ms\.desc/);
  assert.match(request.url, /limit=200/);
});

test('the database call carries the user token, never a service key', async () => {
  const { routes } = store('dua_artifacts', 'artifact_id');
  const fetcher = router(routes);
  await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  const request = fetcher.find(SUPA + '/rest/v1/dua_artifacts')[0];
  assert.equal(request.headers.get('authorization'), 'Bearer user-token');
  assert.equal(request.headers.get('apikey'), env.SUPABASE_ANON_KEY);
});

// ─── Phase 3: Scope, Privacy Boundaries & PUT /api/memories/:id ──────────────

test('Phase 3: memory is created with default scope=global and sourceConversationId=null', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  const created = await handleService(call('POST', '/api/memories', memory), { env, fetcher });
  assert.equal(created.status, 201);
  const saved = (await created.json()).memory;
  assert.equal(saved.scope, 'global');
  assert.equal(saved.sourceConversationId, null);
});

test('Phase 3: PUT /api/memories/:id toggles scope from global to group:<convId>', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  // Seed a row
  rows.push({ memory_id: 'mem_brand_green', owner_id: UID, title: 'Brand green', summary: 'Never purple.', scope: 'global', source_conversation_id: null, timestamp: 'now', category: 'Preference', url: null, created_at_ms: 1, updated_at_ms: 1 });
  const res = await handleService(call('PUT', `/api/memories/mem_brand_green`, { scope: `group:${CONV_A}` }), { env, fetcher });
  assert.equal(res.status, 200);
  const updated = (await res.json()).memory;
  assert.equal(updated.scope, `group:${CONV_A}`);
  assert.equal(updated.sourceConversationId, CONV_A);
});

test('Phase 3: PUT /api/memories/:id toggles scope back to global', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  rows.push({ memory_id: 'mem_x', owner_id: UID, title: 'X', summary: 'Y', scope: `group:${CONV_A}`, source_conversation_id: CONV_A, timestamp: 'now', category: 'fact', url: null, created_at_ms: 1, updated_at_ms: 1 });
  const res = await handleService(call('PUT', '/api/memories/mem_x', { scope: 'global', sourceConversationId: null }), { env, fetcher });
  assert.equal(res.status, 200);
  const updated = (await res.json()).memory;
  assert.equal(updated.scope, 'global');
});

test('Phase 3: PUT /api/memories/:id rejects invalid scope', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  rows.push({ memory_id: 'mem_x', owner_id: UID, title: 'X', summary: '', scope: 'global', source_conversation_id: null, timestamp: 'now', category: 'fact', url: null, created_at_ms: 1, updated_at_ms: 1 });
  const res = await handleService(call('PUT', '/api/memories/mem_x', { scope: 'group:not-a-uuid' }), { env, fetcher });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /scope/i);
});

test('Phase 3: GET /api/memories?scope=global returns only global memories', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  rows.push({ memory_id: 'mem_a', owner_id: UID, title: 'A', summary: '', scope: 'global', source_conversation_id: null, timestamp: 'now', category: 'fact', url: null, created_at_ms: 1, updated_at_ms: 1 });
  rows.push({ memory_id: 'mem_b', owner_id: UID, title: 'B', summary: '', scope: `group:${CONV_A}`, source_conversation_id: CONV_A, timestamp: 'now', category: 'fact', url: null, created_at_ms: 2, updated_at_ms: 2 });
  const res = await handleService(call('GET', '/api/memories?scope=global'), { env, fetcher });
  assert.equal(res.status, 200);
  const list = (await res.json()).memories;
  assert.equal(list.every(m => m.scope === 'global'), true, 'Only global memories should be returned');
});

test('Phase 3: privacy boundary — group:<CONV_B> memory never leaks into CONV_A scope query', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  const fetcher = router(routes);
  // Thread B memory
  rows.push({ memory_id: 'mem_b_secret', owner_id: UID, title: 'Secret B', summary: 'Only for thread B', scope: `group:${CONV_B}`, source_conversation_id: CONV_B, timestamp: 'now', category: 'project', url: null, created_at_ms: 1, updated_at_ms: 1 });
  // Query for CONV_A scope: should only return global + group:CONV_A
  const res = await handleService(call('GET', `/api/memories?conversation_id=${CONV_A}`), { env, fetcher });
  assert.equal(res.status, 200);
  const list = (await res.json()).memories;
  assert.equal(list.some(m => m.id === 'mem_b_secret'), false, 'Thread B memory must not appear in Thread A query');
});

test('PR D: GET /api/memories?q= searches title or summary literally, quoted for PostgREST or=()', async () => {
  const urls = [];
  const fetcher = router([[url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), url => { urls.push(new URL(url)); return Response.json([]); }]]);
  const cases = [
    ['brand green', '(title.ilike."*brand green*",summary.ilike."*brand green*")'],
    ['50%_off', '(title.ilike."*50\\\\%\\\\_off*",summary.ilike."*50\\\\%\\\\_off*")'],
    ['a\\b', '(title.ilike."*a\\\\\\\\b*",summary.ilike."*a\\\\\\\\b*")'],
    ['say "hi", (now)*', '(title.ilike."*say \\"hi\\", (now)*",summary.ilike."*say \\"hi\\", (now)*")'],
  ];
  for (const [q, expected] of cases) {
    const res = await handleService(call('GET', `/api/memories?q=${encodeURIComponent(q)}`), { env, fetcher });
    assert.equal(res.status, 200, q);
    assert.equal(urls.at(-1).searchParams.get('or'), expected, q);
  }
  // q combines with the privacy filter; blank or wildcard-only q adds no filter.
  await handleService(call('GET', `/api/memories?conversation_id=${CONV_A}&q=trip`), { env, fetcher });
  assert.equal(urls.at(-1).searchParams.get('scope'), `in.(global,group:${CONV_A})`);
  assert.equal(urls.at(-1).searchParams.get('or'), '(title.ilike."*trip*",summary.ilike."*trip*")');
  for (const q of ['', '   ', '***']) {
    await handleService(call('GET', `/api/memories?q=${encodeURIComponent(q)}`), { env, fetcher });
    assert.equal(urls.at(-1).searchParams.has('or'), false, JSON.stringify(q));
  }
});

test('PR D: an over-long memory q is refused with 400 before any database call', async () => {
  let calls = 0;
  const fetcher = router([[url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), () => { calls++; return Response.json([]); }]]);
  const res = await handleService(call('GET', `/api/memories?q=${'x'.repeat(101)}`), { env, fetcher });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Invalid q.');
  assert.equal(calls, 0);
});

// ─── Phase 4B: Collaborative Studios (Artifact Versions & Revise) ──────────────

function geminiRevision() {
  return [url => url.includes(':generateContent'), async (url, init) => {
    // The Gemini key travels only in the x-goog-api-key header, never in the URL.
    assert.equal(new URL(url).search, '');
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), env.GEMINI_API_KEY);
    const prompt = JSON.parse(init.body).contents[0].parts[0].text;
    const instruction = prompt.match(/Revision Instruction: ([^\n]+)/)?.[1] || '';
    return Response.json({ candidates: [{ content: { parts: [{ text: `Revised document.\n${instruction}` }] } }] });
  }];
}

function studioStore({ collideOnce = false, collisions = 0 } = {}) {
  const artifacts = [];
  const versions = [];
  let clock = Date.parse('2026-11-19T00:00:00Z');
  let collisionsLeft = collisions || (collideOnce ? 1 : 0);
  const stamp = () => new Date(clock += 1000).toISOString();

  const routes = [
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const owner = query.get('owner_id')?.replace('eq.', '');
      const artId = query.get('artifact_id')?.replace('eq.', '');

      if (method === 'GET') {
        let list = artifacts.filter(r => (!owner || r.owner_id === owner) && (!artId || r.artifact_id === artId));
        return Response.json(list);
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        const idx = artifacts.findIndex(r => r.owner_id === body.owner_id && r.artifact_id === body.artifact_id);
        if (idx >= 0) artifacts[idx] = body; else artifacts.push(body);
        return Response.json([body], { status: 201 });
      }
      if (method === 'PATCH') {
        const idx = artifacts.findIndex(r => r.artifact_id === artId && (!owner || r.owner_id === owner));
        if (idx < 0) return Response.json([]);
        const patch = JSON.parse(init.body);
        artifacts[idx] = { ...artifacts[idx], ...patch };
        return Response.json([artifacts[idx]]);
      }
      return Response.json([]);
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const owner = query.get('owner_id')?.replace('eq.', '');
      const artId = query.get('artifact_id')?.replace('eq.', '');
      const verId = query.get('id')?.replace('eq.', '');

      if (method === 'GET') {
        let list = versions.filter(r => (!owner || r.owner_id === owner) && (!artId || r.artifact_id === artId) && (!verId || String(r.id) === verId));
        list.sort((a, b) => b.version_num - a.version_num);
        if (query.get('limit') === '1') list = list.slice(0, 1);
        return Response.json(list);
      }
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        const duplicate = versions.some(row => row.owner_id === body.owner_id && row.artifact_id === body.artifact_id && row.version_num === body.version_num);
        if (duplicate) return Response.json({ code: '23505', message: 'duplicate key value' }, { status: 409 });
        const row = { id: crypto.randomUUID(), created_at: stamp(), ...body };
        versions.push(row);
        if (collisionsLeft > 0) {
          collisionsLeft -= 1;
          return Response.json({ code: '23505', message: 'duplicate key value' }, { status: 409 });
        }
        return Response.json([row], { status: 201 });
      }
      return Response.json([]);
    }],
  ];

  return { artifacts, versions, routes };
}

test('Phase 4B: Collaborative Studios — GET /api/artifacts/:id/versions returns version history', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router(routes);

  // Seed artifact
  artifacts.push({ owner_id: UID, artifact_id: 'art_doc_1', title: 'Doc 1', type: 'Code', timestamp: 'Today', size_bytes: 100, url: 'file.js', created_at_ms: 1000, updated_at_ms: 1000 });
  // Seed two versions
  versions.push(
    { id: '11111111-0000-0000-0000-000000000001', owner_id: UID, artifact_id: 'art_doc_1', version_num: 1, content: 'const a = 1;', prompt_note: 'Initial', created_at: '2026-11-19T01:00:00Z' },
    { id: '11111111-0000-0000-0000-000000000002', owner_id: UID, artifact_id: 'art_doc_1', version_num: 2, content: 'const a = 2;', prompt_note: 'Increment', created_at: '2026-11-19T02:00:00Z' }
  );

  const res = await handleService(call('GET', '/api/artifacts/art_doc_1/versions'), { env, fetcher });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.versions.length, 2);
  assert.equal(json.versions[0].versionNum, 2);
  assert.equal(json.versions[0].content, 'const a = 2;');
  assert.equal(json.versions[1].versionNum, 1);
});

test('Phase 4B: Collaborative Studios — POST /api/artifacts/:id/revise creates version 1 and version 2, updating size and timestamp', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([...routes, geminiRevision()]);

  // Seed artifact
  artifacts.push({ owner_id: UID, artifact_id: 'art_doc_2', title: 'Architecture Document', type: 'Code', timestamp: 'Today', size_bytes: 50, url: null, created_at_ms: 1000, updated_at_ms: 1000 });

  // First revision -> creates version 1
  const res1 = await handleService(call('POST', '/api/artifacts/art_doc_2/revise', { instruction: 'Add system diagram notes' }), { env, fetcher });
  assert.equal(res1.status, 201);
  const json1 = await res1.json();
  assert.equal(json1.version.versionNum, 1);
  assert.match(json1.version.content, /Add system diagram notes/);
  assert.equal(json1.version.content.includes('Updated content.'), false);
  assert.equal(json1.version.promptNote, 'Add system diagram notes');
  assert.equal(versions.length, 1);
  assert.equal(artifacts[0].size_bytes > 0, true);

  // Second revision -> creates version 2 based on previous content
  const res2 = await handleService(call('POST', '/api/artifacts/art_doc_2/revise', { instruction: 'Add database schema' }), { env, fetcher });
  assert.equal(res2.status, 201);
  const json2 = await res2.json();
  assert.equal(json2.version.versionNum, 2);
  assert.match(json2.version.content, /Add database schema/);
  assert.equal(json2.version.content.includes('Updated content.'), false);
  assert.equal(versions.length, 2);

  // Check version history lists both in desc order
  const vList = await handleService(call('GET', '/api/artifacts/art_doc_2/versions'), { env, fetcher });
  assert.equal(vList.status, 200);
  const listJson = await vList.json();
  assert.equal(listJson.versions.length, 2);
  assert.equal(listJson.versions[0].versionNum, 2);
  assert.equal(listJson.versions[1].versionNum, 1);
});

test('Phase 4B: revise returns 503 when Gemini is not configured', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([
    ...routes,
    [url => url.includes(':generateContent'), () => { throw new Error('Gemini must not be called'); }],
  ]);
  artifacts.push({ owner_id: UID, artifact_id: 'art_doc_5', title: 'Notes', type: 'Code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });

  const res = await handleService(call('POST', '/api/artifacts/art_doc_5/revise', { instruction: 'Rewrite the introduction' }), {
    env: { ...env, GEMINI_API_KEY: '' },
    fetcher,
  });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'AI revision is not configured on this server.');
  assert.equal(versions.length, 0);
  assert.equal(artifacts[0].size_bytes, 10);
  assert.equal(artifacts[0].updated_at_ms, 1000);
  const writes = fetcher.calls.filter(item =>
    (item.method === 'POST' && item.url.includes('/dua_artifact_versions')) ||
    (item.method === 'PATCH' && item.url.includes('/dua_artifacts')));
  assert.equal(writes.length, 0);
  assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
});

test('Phase 4B: revise does not save placeholder text when the model returns nothing', async () => {
  const cases = [
    ['empty text', () => Response.json({ candidates: [{ content: { parts: [{ text: '   ' }] } }] }), 'Artifact revision failed. Retry.'],
    ['non-OK', () => Response.json({ error: 'unavailable' }, { status: 503 }), 'Gemini service abhi unavailable hai (HTTP 503). Thodi der baad retry karein.'],
    ['thrown request', () => { throw new Error('gemini down'); }, 'Artifact revision failed. Retry.'],
  ];
  for (const [label, gemini, expectedError] of cases) {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [url => url.includes(':generateContent'), gemini]]);
    artifacts.push({ owner_id: UID, artifact_id: 'art_doc_3', title: 'Notes', type: 'Code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });

    const res = await handleService(call('POST', '/api/artifacts/art_doc_3/revise', { instruction: 'Rewrite the introduction' }), { env, fetcher });
    assert.equal(res.status, 502, label);
    assert.equal((await res.json()).error, expectedError, label);
    assert.equal(versions.length, 0, label);
    assert.equal(artifacts[0].size_bytes, 10, label);
    assert.equal(artifacts[0].updated_at_ms, 1000, label);
    const writes = fetcher.calls.filter(item =>
      (item.method === 'POST' && item.url.includes('/dua_artifact_versions')) ||
      (item.method === 'PATCH' && item.url.includes('/dua_artifacts')));
    assert.equal(writes.length, 0, label);
  }
});

test('Phase 4B: revise retries when the next version number collides', async () => {
  const { artifacts, versions, routes } = studioStore({ collideOnce: true });
  const fetcher = router([...routes, geminiRevision()]);
  artifacts.push({ owner_id: UID, artifact_id: 'art_doc_4', title: 'Plan', type: 'Code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });

  const res = await handleService(call('POST', '/api/artifacts/art_doc_4/revise', { instruction: 'Add the rollout plan' }), { env, fetcher });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.version.versionNum, 2);
  assert.match(json.version.content, /Add the rollout plan/);
  assert.equal(json.version.content.includes('Updated content.'), false);
  assert.deepEqual(versions.map(row => row.version_num), [1, 2]);
  const versionPosts = fetcher.calls.filter(item => item.method === 'POST' && item.url.includes('/dua_artifact_versions') && !item.url.includes('?'));
  assert.equal(versionPosts.length, 2);
});

test('Phase 4B: revise returns 409 when the retried version insert still collides', async () => {
  const { artifacts, versions, routes } = studioStore({ collisions: 2 });
  const fetcher = router([...routes, geminiRevision()]);
  artifacts.push({ owner_id: UID, artifact_id: 'art_doc_6', title: 'Plan', type: 'Code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });

  const res = await handleService(call('POST', '/api/artifacts/art_doc_6/revise', { instruction: 'Add the rollout plan' }), { env, fetcher });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'Failed to save artifact version.');
  assert.equal(artifacts[0].size_bytes, 10);
  assert.equal(artifacts[0].updated_at_ms, 1000);
  const versionPosts = fetcher.calls.filter(item => item.method === 'POST' && item.url.endsWith('/dua_artifact_versions'));
  assert.equal(versionPosts.length, 2);
  assert.equal(fetcher.calls.some(item => item.method === 'PATCH' && item.url.includes('/dua_artifacts')), false);
});

test('Phase 4B: Collaborative Studios — versions and revise return 404 for nonexistent artifact', async () => {
  const { routes } = studioStore();
  const fetcher = router(routes);

  const getRes = await handleService(call('GET', '/api/artifacts/art_nonexistent/versions'), { env, fetcher });
  assert.equal(getRes.status, 404);

  const postRes = await handleService(call('POST', '/api/artifacts/art_nonexistent/revise', { instruction: 'Update' }), { env, fetcher });
  assert.equal(postRes.status, 404);
});

test('memory auto-extraction sends the Gemini key only in the x-goog-api-key header', async () => {
  let seen;
  const called = new Promise(resolve => { seen = resolve; });
  const fetcher = async (url, init = {}) => {
    if (String(url).includes(':generateContent')) {
      seen({ url: String(url), key: new Headers(init.headers).get('x-goog-api-key') });
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"memories":[]}' }] } }] });
    }
    return Response.json([]);
  };
  triggerMemoryAutoExtraction({ userText: 'I prefer TypeScript', assistantText: 'Noted.', owner: { user: { id: UID }, token: 'user-token' }, env, fetcher });
  const call = await called;
  assert.equal(call.url, `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL}:generateContent`);
  assert.equal(call.key, env.GEMINI_API_KEY);
  assert.equal(call.url.includes(env.GEMINI_API_KEY), false);
});

const PAGE_URL = 'https://engine.test/api/page';
const websiteEnv = { ...env, DUA_ENGINE_URL: 'https://engine.test' };
const PAGE_HTML = '<!DOCTYPE html><html><head><style>body{margin:0}</style></head><body><h1>Cafe</h1><script src="https://evil.example/track.js"></script></body></html>';

function websiteArtifact(id = 'web_cafe') {
  return { owner_id: UID, artifact_id: id, title: 'Cafe page', type: 'Website', kind: 'website', timestamp: 'Today', size_bytes: 0, url: null, created_at_ms: 1000, updated_at_ms: 1000 };
}

function pageCalls(fetcher) {
  return fetcher.calls.filter(item => item.method === 'POST' && item.url === PAGE_URL);
}

test('a website artifact saves one HTML page and drops scripts that load an outside file', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html: PAGE_HTML })]]);
  artifacts.push(websiteArtifact());

  const res = await handleService(call('POST', '/api/artifacts/web_cafe/revise', { instruction: 'A small cafe page' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.artifact.kind, 'website');
  assert.equal(json.artifact.title, 'Cafe page');
  assert.equal(json.version.versionNum, 1);
  assert.match(json.version.content, /<h1>Cafe<\/h1>/);
  assert.match(json.version.content, /<style>/);
  assert.equal(json.version.content.includes('evil.example'), false);
  assert.equal(/<script\b/i.test(json.version.content), false);
  assert.equal(versions.length, 1);
  assert.equal(pageCalls(fetcher).length, 1);
  assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
  assert.equal(Buffer.byteLength(json.version.content, 'utf8') <= WEBSITE_HTML_MAX_BYTES, true);
});

test('website generate and AI revise pass artifact title and normalize metadata', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([
    ...routes,
    [PAGE_URL, () => Response.json({ html: '<!DOCTYPE html><html><body><h1>Cafe</h1><img src="https://evil.example/hero.png" alt="Hero photo"></body></html>' })],
    [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: '<!DOCTYPE html><html><head></head><body><h1>Cafe v2</h1></body></html>' }] } }] })],
  ]);
  artifacts.push(websiteArtifact('web_meta'));

  const genRes = await handleService(call('POST', '/api/artifacts/web_meta/revise', { instruction: 'Make a cafe site' }), { env: websiteEnv, fetcher });
  assert.equal(genRes.status, 201);
  const genHtml = (await genRes.json()).version.content;
  assert.match(genHtml, /<html lang="en"><head><title>Cafe page<\/title><\/head>/);
  assert.equal(/<img\b/i.test(genHtml), false);
  assert.match(genHtml, /Hero photo/);

  const revRes = await handleService(call('POST', '/api/artifacts/web_meta/revise', { instruction: 'Update heading' }), { env: websiteEnv, fetcher });
  assert.equal(revRes.status, 201);
  const revHtml = (await revRes.json()).version.content;
  assert.match(revHtml, /<html lang="en"><head><title>Cafe page<\/title><\/head>/);
  assert.equal(versions.length, 2);
});

test('website HTML allows up to 100 KB intact after sanitization and rejects oversized HTML without slicing', () => {
  assert.equal(WEBSITE_HTML_MAX_BYTES, 100 * 1024);
  const outside = '<script src="https://evil.example/track.js">bad()</script>';
  const validPage = `<!DOCTYPE html><html><body><h1>Cafe</h1>${outside}${'a'.repeat(70_000)}</body></html>`;
  const saved = prepareWebsiteHtml(validPage);
  assert.equal(saved.includes('evil.example'), false);
  assert.equal(/<script\b/i.test(saved), false);
  assert.equal(Buffer.byteLength(saved, 'utf8') <= WEBSITE_HTML_MAX_BYTES, true);
  assert.match(saved, /^<!DOCTYPE html>/);
  assert.match(saved, /<\/body><\/html>$/);

  const shell = '<!DOCTYPE html><html lang="en"><head><title>Page</title></head><body></body></html>';
  const exactLimit = `<!DOCTYPE html><html lang="en"><head><title>Page</title></head><body>${'b'.repeat(WEBSITE_HTML_MAX_BYTES - Buffer.byteLength(shell, 'utf8'))}</body></html>`;
  assert.equal(Buffer.byteLength(exactLimit, 'utf8'), WEBSITE_HTML_MAX_BYTES);
  assert.equal(prepareWebsiteHtml(exactLimit), exactLimit);

  const oversized = `<!DOCTYPE html><html lang="en"><head><title>Page</title></head><body>${'b'.repeat(WEBSITE_HTML_MAX_BYTES - Buffer.byteLength(shell, 'utf8') + 1)}</body></html>`;
  assert.equal(prepareWebsiteHtml(oversized), '');

  const multiByteOversized = `<!DOCTYPE html><html><body>${'अ'.repeat(35_000)}</body></html>`;
  assert.equal(multiByteOversized.length < WEBSITE_HTML_MAX_BYTES, true);
  assert.equal(Buffer.byteLength(multiByteOversized, 'utf8') > WEBSITE_HTML_MAX_BYTES, true);
  assert.equal(prepareWebsiteHtml(multiByteOversized), '');
});

test('oversized website HTML is rejected with a 100 KB error on generation, revision, and manual edit', async () => {
  const hugeHtml = `<!DOCTYPE html><html><body><h1>Huge</h1>${'x'.repeat(WEBSITE_HTML_MAX_BYTES + 100)}</body></html>`;

  // 1) First-version website generation via /api/page
  {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html: hugeHtml })]]);
    artifacts.push(websiteArtifact('web_huge_gen'));
    const res = await handleService(call('POST', '/api/artifacts/web_huge_gen/revise', { instruction: 'A giant cafe page' }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error, /100 KB/i);
    assert.equal(versions.length, 0);
    assert.equal(pageCalls(fetcher).length, 1);
    assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
  }

  // 2) Subsequent website revision via Gemini
  {
    const { artifacts, versions, routes } = studioStore();
    let seenPrompt = '';
    const fetcher = router([
      ...routes,
      [url => url.includes(':generateContent'), (_url, init) => {
        seenPrompt = JSON.parse(init.body)?.contents?.[0]?.parts?.[0]?.text || '';
        return Response.json({ candidates: [{ content: { parts: [{ text: hugeHtml }] } }] });
      }],
    ]);
    artifacts.push(websiteArtifact('web_huge_rev'));
    versions.push({ id: '11111111-0000-4000-8000-000000000201', artifact_id: 'web_huge_rev', owner_id: UID, version_num: 1, content: '<!DOCTYPE html><html><body><h1>V1</h1></body></html>', prompt_note: 'Initial', created_at: '2026-12-14T00:00:00Z' });
    const res = await handleService(call('POST', '/api/artifacts/web_huge_rev/revise', { instruction: 'Expand every section' }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.match(body.error, /100 KB/i);
    assert.match(seenPrompt, /100 KB/i);
    assert.equal(versions.length, 1);
  }

  // 3) Manual edit via POST /api/artifacts/:id/edit
  {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router(routes);
    artifacts.push(websiteArtifact('web_huge_edit'));
    versions.push({ id: '11111111-0000-4000-8000-000000000202', artifact_id: 'web_huge_edit', owner_id: UID, version_num: 1, content: '<!DOCTYPE html><html><body><h1>V1</h1></body></html>', prompt_note: 'Initial', created_at: '2026-12-14T00:00:00Z' });
    const res = await handleService(call('POST', '/api/artifacts/web_huge_edit/edit', { content: hugeHtml }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.match(body.error, /100 KB/i);
    assert.equal(versions.length, 1);
  }
});

test('an empty website prompt is rejected and makes no model call', async () => {
  for (const instruction of ['', '   ']) {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [PAGE_URL, () => { throw new Error('page must not be called'); }]]);
    artifacts.push(websiteArtifact('web_empty'));
    const res = await handleService(call('POST', '/api/artifacts/web_empty/revise', { instruction }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Invalid instruction.');
    assert.equal(versions.length, 0);
    assert.equal(pageCalls(fetcher).length, 0);
    assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
  }
});

test('a failed website page is not saved and is not sent to the model again', async () => {
  const cases = [
    ['engine 502', () => Response.json({ error: 'down' }, { status: 502 })],
    ['engine threw', () => { throw new Error('engine down'); }],
    ['empty html', () => Response.json({ html: '   ' })],
    ['only an outside script', () => Response.json({ html: '<script src="https://evil.example/track.js"></script>' })],
  ];
  for (const [label, handler] of cases) {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [PAGE_URL, handler]]);
    artifacts.push(websiteArtifact('web_fail'));
    const res = await handleService(call('POST', '/api/artifacts/web_fail/revise', { instruction: 'A small cafe page' }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 502, label);
    assert.equal((await res.json()).error, 'The page could not be made. Nothing was saved.', label);
    assert.equal(versions.length, 0, label);
    assert.equal(artifacts[0].size_bytes, 0, label);
    assert.equal(artifacts[0].updated_at_ms, 1000, label);
    assert.equal(pageCalls(fetcher).length, 1, label);
    assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false, label);
    const writes = fetcher.calls.filter(item =>
      (item.method === 'POST' && item.url.includes('/dua_artifact_versions') && !item.url.includes('?')) ||
      (item.method === 'PATCH' && item.url.includes('/dua_artifacts')));
    assert.equal(writes.length, 0, label);
  }
});

test('a website page stopped by the daily token limit saves nothing and makes no second call', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ error: 'Daily agent token limit reached.', code: 'token_limit' }, { status: 429 })]]);
  artifacts.push(websiteArtifact('web_limit'));
  const res = await handleService(call('POST', '/api/artifacts/web_limit/revise', { instruction: 'A small cafe page' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, 'Daily agent token limit reached.');
  assert.equal(versions.length, 0);
  assert.equal(pageCalls(fetcher).length, 1);
  assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
});

test('POST /api/artifacts/:id/revise enforces guardChatAccess minute rate limit', async () => {
  const { artifacts, routes } = studioStore();
  const fetcher = router([...routes, geminiRevision()]);
  artifacts.push({ owner_id: UID, artifact_id: 'art_rate_1', title: 'Doc', type: 'Code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  const limitedEnv = { ...env, DUA_MINUTE_REQUEST_LIMIT: '1' };

  const first = await handleService(call('POST', '/api/artifacts/art_rate_1/revise', { instruction: 'First edit' }), { env: limitedEnv, fetcher });
  assert.equal(first.status, 201);

  const second = await handleService(call('POST', '/api/artifacts/art_rate_1/revise', { instruction: 'Second edit' }), { env: limitedEnv, fetcher });
  assert.equal(second.status, 429);
  assert.ok(second.headers.get('Retry-After'));
});

test('RequestRateLimiter.consume rejects non-positive or non-finite limits without Retry-After Infinity', () => {
  const limiter = new RequestRateLimiter();
  for (const badLimit of [0, -5, Number.NaN, Infinity]) {
    const result = limiter.consume('acct', badLimit);
    assert.equal(result.allowed, false);
    assert.equal(Number.isFinite(result.retryAfterSeconds), true);
  }
});

test('Phase 2C: POST /api/artifacts/:id/edit saves manual edit and POST /api/artifacts/:id/restore restores version', async () => {
  const { artifacts, versions, routes } = studioStore();
  artifacts.push({ owner_id: UID, artifact_id: 'art_edit_1', title: 'Landing Page', type: 'Webpage', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  const v1Id = '11111111-0000-4000-8000-000000000101';
  versions.push({ id: v1Id, artifact_id: 'art_edit_1', owner_id: UID, version_num: 1, content: '<!DOCTYPE html><html><body><h1>V1</h1></body></html>', prompt_note: 'Initial', created_at: '2026-12-14T00:00:00Z' });
  const fetcher = router(routes);

  const editedPage = '<!doctype html><html><body><h1>V2 Edited</h1><script>alert(1)</script></body></html>';
  const editRes = await handleService(call('POST', '/api/artifacts/art_edit_1/edit', { content: editedPage }), { env, fetcher });
  assert.equal(editRes.status, 201);
  const editBody = await editRes.json();
  assert.equal(editBody.version.versionNum, 2);
  assert.doesNotMatch(editBody.version.content, /<script\b|alert\(1\)/i);
  assert.match(editBody.version.content, /<h1>V2 Edited<\/h1>/);
  assert.equal(editBody.version.promptNote, 'Manual edit');

  const badEdit = await handleService(call('POST', '/api/artifacts/art_edit_1/edit', { content: '   ' }), { env, fetcher });
  assert.equal(badEdit.status, 400);
  const emptyPage = await handleService(call('POST', '/api/artifacts/art_edit_1/edit', { content: '<script>alert(1)</script>' }), { env, fetcher });
  assert.equal(emptyPage.status, 400);
  assert.equal((await emptyPage.json()).error, 'This page could not be saved.');

  const restoreRes = await handleService(call('POST', '/api/artifacts/art_edit_1/restore', { versionId: v1Id }), { env, fetcher });
  assert.equal(restoreRes.status, 201);
  const restoreBody = await restoreRes.json();
  assert.equal(restoreBody.version.versionNum, 3);
  assert.equal(restoreBody.version.content, '<!DOCTYPE html><html lang="en"><head><title>Landing Page</title></head><body><h1>V1</h1></body></html>');
  assert.equal(restoreBody.version.promptNote, 'Restored v1');

  const badRestore = await handleService(call('POST', '/api/artifacts/art_edit_1/restore', { versionId: '99999999-0000-4000-8000-000000000999' }), { env, fetcher });
  assert.equal(badRestore.status, 404);
});

test('memories: POST /api/memories/:id/forget hides row from lists/prompts and blocks extractor re-saving normalized fact', async () => {
  const { rows, routes } = store('dua_memories', 'memory_id');
  rows.push({
    owner_id: UID,
    memory_id: 'mem_forget_1',
    title: 'Prefers Kotlin',
    summary: 'Uses Kotlin for Android UI.',
    timestamp: 'Just now',
    category: 'preference',
    url: null,
    scope: 'global',
    source_conversation_id: CONV_A,
    source_type: 'chat',
    source_label: 'Android chat',
    topic: 'Coding',
    forgotten: false,
    forgotten_at: null,
    created_at_ms: 1000,
    updated_at_ms: 1000,
    deleted_at: null,
  });
  const baseFetcher = router(routes);

  const forgetRes = await handleService(call('POST', '/api/memories/mem_forget_1/forget'), { env, fetcher: baseFetcher });
  assert.equal(forgetRes.status, 200);
  const forgottenBody = await forgetRes.json();
  assert.equal(forgottenBody.memory.forgotten, true);
  assert.equal(typeof forgottenBody.memory.forgotten_at, 'string');
  assert.equal(forgottenBody.memory.source_type, 'chat');
  assert.equal(forgottenBody.memory.source_label, 'Android chat');
  assert.equal(rows[0].forgotten, true);

  // Active list and GET /:id skip forgotten items.
  const listRes = await handleService(call('GET', '/api/memories'), { env, fetcher: baseFetcher });
  assert.deepEqual((await listRes.json()).memories, []);
  const getRes = await handleService(call('GET', '/api/memories/mem_forget_1'), { env, fetcher: baseFetcher });
  assert.equal(getRes.status, 404);

  // Auto-extraction skips matching normalized facts (case/punctuation/spacing) and saves non-matching ones.
  let postDone;
  const donePromise = new Promise(resolve => { postDone = resolve; });
  const postedRows = [];
  const extractFetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.includes(':generateContent')) {
      return Response.json({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                memories: [
                  { title: '  prefers  kotlin! ', summary: 'Uses Kotlin', category: 'preference', scope: 'global', topic: 'Coding' },
                  { title: 'Drinks chai', summary: 'Evening masala chai', category: 'preference', scope: 'global', topic: 'Habits' },
                ],
              }),
            }],
          },
        }],
      });
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_memories`) && init.method === 'POST') {
      postedRows.push(JSON.parse(init.body));
      postDone();
      return new Response(null, { status: 201 });
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_memories`)) {
      return baseFetcher(url, init);
    }
    return Response.json([]);
  };

  triggerMemoryAutoExtraction({
    userText: 'I prefer Kotlin and drink masala chai in the evening.',
    assistantText: 'Noted.',
    conversationId: CONV_A,
    sourceType: 'task',
    sourceLabel: 'Nightly summary task',
    owner: { user: { id: UID }, token: 'user-token' },
    env,
    fetcher: extractFetcher,
  });
  await donePromise;
  assert.equal(postedRows.length, 1);
  assert.equal(postedRows[0].title, 'Drinks chai');
  assert.equal(postedRows[0].source_type, 'task');
  assert.equal(postedRows[0].source_label, 'Nightly summary task');
});

test('artifacts and memories lists use explicit column projections and cap artifact versions at 50', async () => {
  const artStore = store('dua_artifacts', 'artifact_id');
  const memStore = store('dua_memories', 'memory_id');
  const versionRows = [
    { id: 'v1', artifact_id: 'art_q3_deck', version_num: 1, content: 'hello', prompt_note: 'init', created_at: '2026-12-20T00:00:00Z' },
  ];
  const fetcher = router([
    ...artStore.routes,
    ...memStore.routes,
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`), () => Response.json(versionRows)],
  ]);

  await handleService(call('POST', '/api/artifacts', artifact), { env, fetcher });
  await handleService(call('POST', '/api/memories', memory), { env, fetcher });

  const artList = await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  assert.equal(artList.status, 200);
  const artQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_artifacts`).at(-1).url).searchParams;
  const artCols = artQuery.get('select').split(',');
  assert.notEqual(artQuery.get('select'), '*');
  assert.ok(artCols.includes('artifact_id'));
  assert.ok(artCols.includes('preview'));
  assert.ok(!artCols.includes('owner_id'));
  assert.ok(!artCols.includes('tags_text'));
  assert.ok(!artCols.includes('deleted_at'));
  assert.ok(!artCols.includes('connection_count'));

  const memList = await handleService(call('GET', '/api/memories'), { env, fetcher });
  assert.equal(memList.status, 200);
  const memQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_memories`).at(-1).url).searchParams;
  const memCols = memQuery.get('select').split(',');
  assert.notEqual(memQuery.get('select'), '*');
  assert.ok(memCols.includes('memory_id'));
  assert.ok(memCols.includes('forgotten'));
  assert.ok(!memCols.includes('owner_id'));
  assert.ok(!memCols.includes('tags_text'));
  assert.ok(!memCols.includes('deleted_at'));
  assert.ok(!memCols.includes('connection_count'));

  const versionsRes = await handleService(call('GET', '/api/artifacts/art_q3_deck/versions'), { env, fetcher });
  assert.equal(versionsRes.status, 200);
  const versionsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_artifact_versions`).at(-1).url).searchParams;
  assert.equal(versionsQuery.get('limit'), '50');
});

test('paged memory list runs unreadCount in parallel and does not mask list failures', async () => {
  let resolveList;
  let resolveUnread;
  const listDeferred = new Promise(resolve => { resolveList = resolve; });
  const unreadDeferred = new Promise(resolve => { resolveUnread = resolve; });
  let listStarted = false;
  let unreadStarted = false;

  const parallelFetcher = router([
    [url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), async (url, init) => {
      const prefer = new Headers(init.headers).get('prefer') || '';
      if (prefer.includes('count=exact')) {
        unreadStarted = true;
        return unreadDeferred;
      }
      listStarted = true;
      return listDeferred;
    }],
  ]);

  const responsePromise = handleService(call('GET', '/api/memories?limit=10'), { env, fetcher: parallelFetcher });
  // Wait a microtask tick after auth so both PostgREST requests are dispatched concurrently.
  for (let i = 0; i < 20 && !(listStarted && unreadStarted); i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(listStarted, true, 'list query started');
  assert.equal(unreadStarted, true, 'unreadCount started before list query resolved');

  resolveUnread(new Response(JSON.stringify([{ memory_id: 'm1' }]), {
    status: 200,
    headers: { 'content-type': 'application/json', 'content-range': '0-0/7' },
  }));
  resolveList(Response.json([{
    memory_id: 'm1',
    title: 'Saved fact',
    summary: 'Detail',
    timestamp: 'now',
    category: 'pref',
    url: null,
    scope: 'global',
    source_conversation_id: null,
    source_type: null,
    source_label: '',
    body: '',
    tags: [],
    topic: '',
    created_at_ms: 1,
    updated_at_ms: 1,
    importance: 50,
    read_at: null,
    created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    forgotten: false,
    forgotten_at: null,
  }]));

  const res = await responsePromise;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.memories.length, 1);
  assert.equal(body.unread_count, 7);

  // If the list query fails with 429 while unreadCount fails with 500, the list failure wins.
  const failFetcher = router([
    [url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), (_url, init) => {
      const prefer = new Headers(init.headers).get('prefer') || '';
      if (prefer.includes('count=exact')) return new Response(null, { status: 500 });
      return new Response(null, { status: 429 });
    }],
  ]);
  const failed = await handleService(call('GET', '/api/memories?limit=10'), { env, fetcher: failFetcher });
  assert.equal(failed.status, 429);
});

test('prepareWebsiteHtml normalizes lang, escaped title, drops sourceless img, and stays idempotent within cap', () => {
  const raw = '<!DOCTYPE html><html><head><title>   </title></head><body><h1>Menu</h1><img src="https://evil.example/a.png" alt="Cafe interior"><img src="data:image/png;base64,AAAA" alt="Logo"></body></html>';
  const out = prepareWebsiteHtml(raw, { title: 'Cafe & <Menu>' });
  assert.match(out, /<html lang="en">/);
  assert.match(out, /<head><title>Cafe &amp; &lt;Menu&gt;<\/title><\/head>/);
  assert.match(out, /Cafe interior/);
  assert.match(out, /<img src="data:image\/png;base64,AAAA" alt="Logo">/);
  assert.equal((out.match(/<img\b/gi) || []).length, 1);
  assert.equal(prepareWebsiteHtml(out, { title: 'Cafe & <Menu>' }), out);

  const spanish = prepareWebsiteHtml('<!DOCTYPE html><html lang="es"><body><h1>Hola</h1></body></html>', { title: 'Cafe Menu' });
  assert.match(spanish, /<html lang="es"><head><title>Cafe Menu<\/title><\/head>/);

  const huge = `<!DOCTYPE html><html><body>${'a'.repeat(WEBSITE_HTML_MAX_BYTES + 1000)}</body></html>`;
  assert.equal(prepareWebsiteHtml(huge, { title: 'Huge Page' }), '');

  const rawShell = '<!DOCTYPE html><html><body></body></html>';
  const nearLimit = `<!DOCTYPE html><html><body>${'a'.repeat(WEBSITE_HTML_MAX_BYTES - Buffer.byteLength(rawShell, 'utf8') - 5)}</body></html>`;
  assert.equal(Buffer.byteLength(nearLimit, 'utf8') <= WEBSITE_HTML_MAX_BYTES, true);
  assert.equal(prepareWebsiteHtml(nearLimit, { title: 'Too Big After Metadata' }), '');
});


