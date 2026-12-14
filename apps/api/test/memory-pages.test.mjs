// Memory pages (202612080001): body, tags and topic on a memory, the topic and tag filters,
// GET /api/memories/topics, and the topic that chat auto-capture now writes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { memoryTags, memoryTopic, triggerMemoryAutoExtraction } from '../src/core/artifacts-memories.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = filesEnv;
const TABLE = `${SUPA}/rest/v1/dua_memories`;

function call(method, path, body) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { authorization: 'Bearer user-token', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** dua_memories with the owner filter (standing in for RLS) and the topic, tags and select filters. */
function memoryStore(seed = []) {
  const rows = seed.map(row => ({ ...row }));
  const route = [url => url.startsWith(TABLE), (url, init) => {
    const method = init.method || 'GET';
    const query = new URL(url).searchParams;
    const owner = query.get('owner_id')?.replace(/^eq\./, '');
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'GET') {
      let list = rows.filter(row => !owner || row.owner_id === owner);
      const topic = query.get('topic');
      if (topic === 'neq.') list = list.filter(row => (row.topic || '') !== '');
      else if (topic !== null) list = list.filter(row => (row.topic || '') === topic.replace(/^eq\./, ''));
      const tags = query.get('tags');
      if (tags) {
        const wanted = JSON.parse(tags.replace(/^cs\.\{/, '[').replace(/\}$/, ']'));
        list = list.filter(row => wanted.every(tag => (row.tags || []).includes(tag)));
      }
      if (query.get('select') === 'topic') list = list.map(row => ({ topic: row.topic }));
      return Response.json(list);
    }
    if (method === 'POST') {
      const at = rows.findIndex(row => row.owner_id === body.owner_id && row.memory_id === body.memory_id);
      if (at >= 0) rows[at] = body; else rows.push(body);
      return Response.json([body], { status: 201 });
    }
    if (method === 'PATCH') {
      const id = query.get('memory_id')?.replace(/^eq\./, '');
      const at = rows.findIndex(row => row.memory_id === id && (!owner || row.owner_id === owner));
      if (at < 0) return Response.json([]);
      rows[at] = { ...rows[at], ...body };
      return Response.json([rows[at]]);
    }
    if (method === 'DELETE') {
      const id = query.get('memory_id')?.replace(/^eq\./, '');
      const at = rows.findIndex(row => row.memory_id === id && (!owner || row.owner_id === owner));
      if (at < 0) return Response.json([]);
      return Response.json(rows.splice(at, 1));
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }];
  return { rows, fetcher: router([route]) };
}

const row = (id, extra = {}) => ({
  owner_id: UID, memory_id: id, title: id, summary: '', timestamp: '', category: '', url: null,
  scope: 'global', source_conversation_id: null, body: '', tags: [], topic: '', created_at_ms: 1, updated_at_ms: 2, ...extra,
});

test('memoryTags trims, drops case-insensitive duplicates and refuses anything off the rule', () => {
  assert.deepEqual(memoryTags([' Android ', 'android', 'UI  kit', 'v1.2']), ['Android', 'UI kit', 'v1.2']);
  assert.deepEqual(memoryTags(undefined), []);
  assert.equal(memoryTags('android'), null);
  assert.equal(memoryTags(['ok', 7]), null);
  assert.equal(memoryTags(['']), null);
  assert.equal(memoryTags(['-leading']), null);
  assert.equal(memoryTags(['a,b']), null);
  assert.equal(memoryTags(['{x}']), null);
  assert.equal(memoryTags(['quote"d']), null);
  assert.equal(memoryTags(['x'.repeat(31)]), null);
  assert.deepEqual(memoryTags(['x'.repeat(30)]), ['x'.repeat(30)]);
  assert.equal(memoryTags(Array.from({ length: 11 }, (_, i) => `t${i}`)), null);
  assert.equal(memoryTags(Array.from({ length: 10 }, (_, i) => `t${i}`)).length, 10);
  assert.deepEqual(memoryTags(['सेहत', 'Ünïcode']), ['सेहत', 'Ünïcode']);
});

test('memoryTopic trims, collapses spaces and caps at 40 characters', () => {
  assert.equal(memoryTopic('  Dua   App '), 'Dua App');
  assert.equal(memoryTopic(42), '');
  assert.equal(memoryTopic('x'.repeat(50)).length, 40);
});

test('POST stores body, tags and topic and returns them with the row times', async () => {
  const { rows, fetcher } = memoryStore();
  const res = await handleService(call('POST', '/api/memories', {
    id: 'mem_page', title: 'Launch plan', body: '# Launch\n\n- step one', tags: ['launch', 'Launch', 'q3'], topic: '  Dua   App ',
  }), { env, fetcher });
  assert.equal(res.status, 201);
  const { memory } = await res.json();
  assert.equal(memory.body, '# Launch\n\n- step one');
  assert.deepEqual(memory.tags, ['launch', 'q3']);
  assert.equal(memory.topic, 'Dua App');
  assert.equal(typeof memory.createdAtMs, 'number');
  assert.equal(memory.updatedAtMs, memory.createdAtMs);
  assert.deepEqual(rows[0].tags, ['launch', 'q3']);
  assert.equal(rows[0].topic, 'Dua App');
  assert.equal(rows[0].owner_id, UID);
});

test('POST and PUT refuse a bad body, tags or topic with 400 before any write', async () => {
  const { rows, fetcher } = memoryStore([row('mem_a')]);
  const cases = [
    [{ body: 'x'.repeat(20001) }, 'Invalid body.'],
    [{ body: 7 }, 'Invalid body.'],
    [{ tags: 'launch' }, 'Invalid tags.'],
    [{ tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, 'Invalid tags.'],
    [{ tags: ['bad,tag'] }, 'Invalid tags.'],
    [{ topic: 'x'.repeat(41) }, 'Invalid topic.'],
    [{ topic: ['x'] }, 'Invalid topic.'],
  ];
  for (const [fields, message] of cases) {
    const post = await handleService(call('POST', '/api/memories', { id: 'mem_new', title: 'T', ...fields }), { env, fetcher });
    assert.equal(post.status, 400, JSON.stringify(fields));
    assert.equal((await post.json()).error, message);
    const put = await handleService(call('PUT', '/api/memories/mem_a', fields), { env, fetcher });
    assert.equal(put.status, 400, JSON.stringify(fields));
    assert.equal((await put.json()).error, message);
  }
  const nullTags = await handleService(call('PUT', '/api/memories/mem_a', { tags: null }), { env, fetcher });
  assert.equal(nullTags.status, 400);
  assert.equal(rows.length, 1);
  assert.equal(fetcher.calls.filter(c => c.url.startsWith(TABLE) && c.method !== 'GET').length, 0);
});

test('PUT edits the page body, tags and topic and bumps updated time', async () => {
  const { rows, fetcher } = memoryStore([row('mem_a', { title: 'Keep', summary: 'Keep too' })]);
  const res = await handleService(call('PUT', '/api/memories/mem_a', { body: '## Notes\n\nNew body', tags: ['health'], topic: 'Health' }), { env, fetcher });
  assert.equal(res.status, 200);
  const { memory } = await res.json();
  assert.equal(memory.body, '## Notes\n\nNew body');
  assert.deepEqual(memory.tags, ['health']);
  assert.equal(memory.topic, 'Health');
  assert.equal(memory.title, 'Keep');
  assert.equal(memory.summary, 'Keep too');
  assert.ok(rows[0].updated_at_ms > 2);
  const patch = fetcher.calls.find(c => c.method === 'PATCH');
  assert.ok(patch.url.includes(`owner_id=eq.${UID}`));
  assert.deepEqual(Object.keys(patch.json).sort(), ['body', 'tags', 'topic', 'updated_at_ms']);
});

test('a full 20000 character page fits, even in multi-byte script, though it is over 16 KB on the wire', async () => {
  const { fetcher } = memoryStore([row('mem_a')]);
  const body = 'स'.repeat(20000);
  const res = await handleService(call('PUT', '/api/memories/mem_a', { body }), { env, fetcher });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).memory.body, body);
  // The 16 KB limit is unchanged for artifacts.
  const big = await handleService(call('POST', '/api/artifacts', { id: 'art_big', title: 'x'.repeat(17000), type: 'Doc' }), { env, fetcher });
  assert.equal(big.status, 413);
});

test('GET ?topic= and ?tag= filter in the database, and bad values are 400 before any call', async () => {
  const { fetcher } = memoryStore([
    row('mem_app', { topic: 'Dua App', tags: ['android'] }),
    row('mem_health', { topic: 'Health', tags: ['sleep'] }),
    row('mem_none'),
  ]);
  const byTopic = await (await handleService(call('GET', '/api/memories?topic=Dua%20App'), { env, fetcher })).json();
  assert.deepEqual(byTopic.memories.map(m => m.id), ['mem_app']);
  const noTopic = await (await handleService(call('GET', '/api/memories?topic='), { env, fetcher })).json();
  assert.deepEqual(noTopic.memories.map(m => m.id), ['mem_none']);
  const byTag = await (await handleService(call('GET', '/api/memories?tag=sleep'), { env, fetcher })).json();
  assert.deepEqual(byTag.memories.map(m => m.id), ['mem_health']);
  const sent = fetcher.calls.filter(c => c.url.startsWith(TABLE)).map(c => new URL(c.url).searchParams);
  assert.equal(sent[0].get('topic'), 'eq.Dua App');
  assert.equal(sent[1].get('topic'), 'eq.');
  assert.equal(sent[2].get('tags'), 'cs.{"sleep"}');

  const tableCalls = () => fetcher.calls.filter(c => c.url.startsWith(TABLE)).length;
  const before = tableCalls();
  for (const bad of ['topic=%20padded', `topic=${'x'.repeat(41)}`, 'tag=a%2Cb', 'tag=%7Bx%7D', 'tag=-x']) {
    const res = await handleService(call('GET', `/api/memories?${bad}`), { env, fetcher });
    assert.equal(res.status, 400, bad);
  }
  assert.equal(tableCalls(), before);
});

test('GET /api/memories/topics counts only the caller\'s memories, most used first, empty topic included', async () => {
  const { fetcher } = memoryStore([
    row('a1', { topic: 'Dua App' }), row('a2', { topic: 'Dua App' }), row('h1', { topic: 'Health' }), row('n1'),
    row('s1', { owner_id: OTHER, topic: 'Secret Plans' }), row('s2', { owner_id: OTHER, topic: 'Secret Plans' }),
    row('s3', { owner_id: OTHER, topic: 'Secret Plans' }),
  ]);
  const res = await handleService(call('GET', '/api/memories/topics'), { env, fetcher });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await res.json()).topics, [
    { topic: 'Dua App', count: 2 }, { topic: '', count: 1 }, { topic: 'Health', count: 1 },
  ]);
  const sent = new URL(fetcher.calls.find(c => c.url.startsWith(TABLE)).url).searchParams;
  assert.equal(sent.get('owner_id'), `eq.${UID}`);
  assert.equal(sent.get('select'), 'topic');
});

test('the topics path answers GET only; PUT and DELETE still reach a memory whose id is "topics"', async () => {
  const { rows, fetcher } = memoryStore([row('topics', { title: 'Topics I like' })]);
  assert.equal((await handleService(call('POST', '/api/memories/topics', { title: 'x' }), { env, fetcher })).status, 405);
  const put = await handleService(call('PUT', '/api/memories/topics', { topic: 'Meta' }), { env, fetcher });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).memory.topic, 'Meta');
  assert.equal((await handleService(call('DELETE', '/api/memories/topics'), { env, fetcher })).status, 204);
  // Soft delete (202612240001): the row stays, marked deleted.
  assert.equal(rows.length, 1);
  assert.equal(typeof rows[0].deleted_at, 'string');
});

test('a row read before the migration answers with empty body, tags and topic', async () => {
  const old = row('mem_old');
  delete old.body; delete old.tags; delete old.topic;
  const { fetcher } = memoryStore([old]);
  const { memories } = await (await handleService(call('GET', '/api/memories'), { env, fetcher })).json();
  assert.equal(memories[0].body, '');
  assert.deepEqual(memories[0].tags, []);
  assert.equal(memories[0].topic, '');
});

/** Runs one auto-extraction with the model answering `reply`; resolves once the inserts are done. */
async function extract({ seed = [], reply, topicsStatus = 200 }) {
  let prompt = '';
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  let inserts = 0;
  const wanted = reply.memories.length;
  const store = memoryStore(seed);
  const fetcher = async (url, init = {}) => {
    url = String(url);
    if (url.includes(':generateContent')) {
      prompt = JSON.parse(init.body).contents[0].parts[0].text;
      if (wanted === 0) setTimeout(done, 0);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] });
    }
    if ((init.method || 'GET') === 'GET' && topicsStatus !== 200) return Response.json({ message: 'down' }, { status: topicsStatus });
    const res = await store.fetcher(url, init);
    if (init.method === 'POST' && ++inserts >= wanted) setTimeout(done, 0);
    return res;
  };
  triggerMemoryAutoExtraction({ userText: 'Remind me about the launch', assistantText: 'Sure.', owner: { user: { id: UID }, token: 'user-token' }, env, fetcher });
  await finished;
  return { prompt, rows: store.rows };
}

test('auto-capture writes the topic the model picked and offers the owner\'s existing topics', async () => {
  const { prompt, rows } = await extract({
    seed: [row('a1', { topic: 'Dua App' }), row('a2', { topic: 'Dua App' }), row('h1', { topic: 'Health' }), row('o1', { owner_id: OTHER, topic: 'Secret Plans' })],
    reply: { memories: [{ title: 'Launch is Friday', summary: 'Q3 launch', category: 'project', scope: 'global', topic: '  Dua   App ' }] },
  });
  assert.match(prompt, /already has \(reuse one when it fits, otherwise make a new one\): Dua App, Health/);
  assert.equal(prompt.includes('Secret Plans'), false);
  const saved = rows.find(r => r.title === 'Launch is Friday');
  assert.equal(saved.topic, 'Dua App');
  assert.equal(saved.owner_id, UID);
});

test('auto-capture drops an unsafe or missing topic, and still runs when the topic lookup fails', async () => {
  const unsafe = await extract({
    reply: { memories: [{ title: 'Uses a key', summary: 'note', category: 'fact', scope: 'global', topic: 'token: abcdefgh1234' }] },
  });
  assert.equal(unsafe.rows.find(r => r.title === 'Uses a key').topic, '');
  assert.equal(unsafe.prompt.includes('already has'), false);

  const down = await extract({
    reply: { memories: [{ title: 'Prefers tea', summary: 'not coffee', category: 'preference', scope: 'global' }] },
    topicsStatus: 503,
  });
  assert.equal(down.prompt.includes('already has'), false);
  assert.equal(down.rows.find(r => r.title === 'Prefers tea').topic, '');
});

// Memory page edit history (202612120001): GET /api/memories/:id/versions and POST /api/memories/:id/restore.
const VERSIONS = `${SUPA}/rest/v1/dua_memory_versions`;

/** dua_memories plus dua_memory_versions, with the owner filter and a stand-in for the recorder trigger. */
function historyStore(seed = [], versions = [], { versionsStatus = 200 } = {}) {
  const memories = memoryStore(seed);
  const kept = versions.map(v => ({ ...v }));
  let nextId = kept.reduce((max, v) => Math.max(max, v.id), 0) + 1;
  const versionRoute = [url => url.startsWith(VERSIONS), url => {
    if (versionsStatus !== 200) return Response.json({ message: 'relation does not exist' }, { status: versionsStatus });
    const query = new URL(url).searchParams;
    const owner = query.get('owner_id')?.replace(/^eq\./, '');
    const memory = query.get('memory_id')?.replace(/^eq\./, '');
    const id = query.get('id')?.replace(/^eq\./, '');
    let list = kept.filter(v => v.owner_id === owner && v.memory_id === memory && (!id || String(v.id) === id));
    list = list.sort((a, b) => b.id - a.id).slice(0, Number(query.get('limit')) || undefined);
    return Response.json(list);
  }];
  const memoryRoute = [url => url.startsWith(TABLE), async (url, init) => {
    const before = memories.rows.map(r => ({ ...r }));
    const res = await memories.fetcher(url, init);
    // The trigger: an update of title, summary, body, tags or topic keeps the replaced page.
    if (init.method === 'PATCH') for (const old of before) {
      const now = memories.rows.find(r => r.owner_id === old.owner_id && r.memory_id === old.memory_id);
      if (now && ['title', 'summary', 'body', 'topic'].some(k => now[k] !== old[k]) || now && JSON.stringify(now.tags) !== JSON.stringify(old.tags)) {
        kept.push({ id: nextId++, owner_id: old.owner_id, memory_id: old.memory_id, title: old.title, summary: old.summary, body: old.body, tags: old.tags, topic: old.topic, edited_at_ms: old.updated_at_ms, recorded_at: '2026-12-02T00:00:00Z' });
      }
    }
    return res;
  }];
  return { rows: memories.rows, versions: kept, fetcher: router([versionRoute, memoryRoute]) };
}

const version = (id, extra = {}) => ({
  id, owner_id: UID, memory_id: 'mem_a', title: 'Old', summary: 's', body: `body ${id}`, tags: ['x'], topic: 'Dua App',
  edited_at_ms: id * 10, recorded_at: '2026-12-01T00:00:00Z', ...extra,
});

test('GET /api/memories/:id/versions lists the owner\'s earlier versions of that page, newest first', async () => {
  const store = historyStore([row('mem_a')], [version(1), version(2), version(3, { owner_id: OTHER }), version(4, { memory_id: 'mem_b' })]);
  const res = await handleService(call('GET', '/api/memories/mem_a/versions'), { env, fetcher: store.fetcher });
  assert.equal(res.status, 200);
  const { versions } = await res.json();
  assert.deepEqual(versions.map(v => v.id), [2, 1]);
  assert.deepEqual(versions[0], {
    id: 2, memoryId: 'mem_a', title: 'Old', summary: 's', body: 'body 2', tags: ['x'], topic: 'Dua App',
    editedAtMs: 20, recordedAt: '2026-12-01T00:00:00Z',
  });
  const sent = store.fetcher.find(VERSIONS)[0];
  assert.match(sent.url, /owner_id=eq\./);
  assert.match(sent.url, /order=id\.desc/);
  assert.match(sent.url, /limit=30/);
});

test('versions answers 503 with a setup hint when the migration is not applied', async () => {
  const store = historyStore([row('mem_a')], [], { versionsStatus: 404 });
  const res = await handleService(call('GET', '/api/memories/mem_a/versions'), { env, fetcher: store.fetcher });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /dua-memory-versions migration/);
});

test('POST /api/memories/:id/restore puts the version back and keeps the replaced page as a new version', async () => {
  const store = historyStore([row('mem_a', { title: 'Now', body: 'current', tags: ['y'], topic: 'Health' })], [version(1)]);
  const res = await handleService(call('POST', '/api/memories/mem_a/restore', { versionId: 1 }), { env, fetcher: store.fetcher });
  assert.equal(res.status, 200);
  const { memory } = await res.json();
  assert.equal(memory.title, 'Old');
  assert.equal(memory.body, 'body 1');
  assert.deepEqual(memory.tags, ['x']);
  assert.equal(memory.topic, 'Dua App');
  assert.equal(memory.scope, 'global');
  // The restore is itself undoable: the page it replaced is now the newest version.
  const newest = store.versions.at(-1);
  assert.equal(newest.title, 'Now');
  assert.equal(newest.body, 'current');
});

test('restore refuses a bad versionId, another owner\'s version and a version of another memory', async () => {
  const store = historyStore([row('mem_a'), row('mem_b')], [version(1, { owner_id: OTHER }), version(2, { memory_id: 'mem_b' })]);
  for (const body of [{}, { versionId: '1' }, { versionId: 0 }, { versionId: 1.5 }, []]) {
    const res = await handleService(call('POST', '/api/memories/mem_a/restore', body), { env, fetcher: store.fetcher });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  for (const versionId of [1, 2]) {
    const res = await handleService(call('POST', '/api/memories/mem_a/restore', { versionId }), { env, fetcher: store.fetcher });
    assert.equal(res.status, 404);
  }
  assert.equal(store.fetcher.calls.filter(c => c.method === 'PATCH').length, 0);
});

test('restore answers 404 when the memory itself is gone, and the history routes take only their own verbs', async () => {
  const store = historyStore([], [version(1)]);
  const gone = await handleService(call('POST', '/api/memories/mem_a/restore', { versionId: 1 }), { env, fetcher: store.fetcher });
  assert.equal(gone.status, 404);
  assert.equal((await handleService(call('POST', '/api/memories/mem_a/versions'), { env, fetcher: store.fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/memories/mem_a/restore'), { env, fetcher: store.fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/memories/mem_a/revise'), { env, fetcher: store.fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/artifacts/art_a/restore'), { env, fetcher: store.fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/artifacts/art_a/unknown'), { env, fetcher: store.fetcher })).status, 404);
});
