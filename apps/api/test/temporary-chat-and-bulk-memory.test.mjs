import test from 'node:test';
import assert from 'node:assert/strict';
import { handleChat, validateChat } from '../src/core/providers.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const CONV_A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONV_B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const chatEnv = {
  ...filesEnv,
  GEMINI_API_KEY: 'test-gemini-key',
  GEMINI_MODEL: 'gemini-2.5-flash',
};

const baseChatBody = {
  model: 'Dua',
  messages: [{ role: 'user', text: 'Please remember my preference for dark mode.' }],
};

function call(method, path, body, { token = 'user-token', headers = {} } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function bulkMemoryStore(initialRows = []) {
  const rows = initialRows.map(r => ({ ...r }));
  const requests = [];
  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), (url, init) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const query = new URL(url).searchParams;
    requests.push({ method, url, body });

    const matches = row => {
      const owner = query.get('owner_id');
      if (owner && row.owner_id !== owner.replace('eq.', '')) return false;
      const memId = query.get('memory_id');
      if (memId && row.memory_id !== memId.replace('eq.', '')) return false;
      if (query.get('deleted_at') === 'is.null' && row.deleted_at) return false;
      if (query.get('forgotten') === 'not.is.true' && row.forgotten === true) return false;
      const scope = query.get('scope');
      if (scope && scope.startsWith('eq.') && (row.scope ?? 'global') !== scope.slice(3)) return false;
      const topic = query.get('topic');
      if (topic && topic.startsWith('eq.') && (row.topic ?? '') !== topic.slice(3)) return false;
      const orParam = query.get('or');
      if (orParam) {
        const inner = orParam.replace(/^\(/, '').replace(/\)$/, '');
        const parts = inner.split(',');
        const hit = parts.some(part => {
          if (part.startsWith('source_conversation_id.eq.')) {
            return row.source_conversation_id === part.slice('source_conversation_id.eq.'.length);
          }
          if (part.startsWith('scope.eq.')) {
            return (row.scope ?? 'global') === part.slice('scope.eq.'.length);
          }
          return false;
        });
        if (!hit) return false;
      }
      return true;
    };

    if (method === 'GET') {
      return Response.json(rows.filter(matches));
    }
    if (method === 'PATCH') {
      const matched = [];
      for (let i = 0; i < rows.length; i++) {
        if (matches(rows[i])) {
          rows[i] = { ...rows[i], ...body };
          matched.push(rows[i]);
        }
      }
      return Response.json(matched);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];
  return { rows, requests, routes };
}

test('GET /api/config advertises temporaryChat and memoryToggle', async () => {
  const res = await handleChat(new Request('https://dua.test/api/config', { method: 'GET' }), { env: chatEnv });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.temporaryChat, true);
  assert.equal(body.memoryToggle, true);
});

test('validateChat accepts boolean temporary and useMemory and rejects invalid combinations', () => {
  assert.equal(validateChat({ ...baseChatBody }), null);
  assert.equal(validateChat({ ...baseChatBody, temporary: false, useMemory: true }), null);
  assert.equal(validateChat({ ...baseChatBody, temporary: true }), null);
  assert.equal(validateChat({ ...baseChatBody, temporary: true, useMemory: false }), null);
  assert.equal(validateChat({ ...baseChatBody, conversation_id: CONV_A, useMemory: false }), null);

  for (const bad of ['true', 1, null, {}]) {
    const err = validateChat({ ...baseChatBody, temporary: bad });
    assert.ok(err && err[1] === 400, `temporary=${JSON.stringify(bad)} should fail with 400`);
  }
  for (const bad of ['false', 0, null, []]) {
    const err = validateChat({ ...baseChatBody, useMemory: bad });
    assert.ok(err && err[1] === 400, `useMemory=${JSON.stringify(bad)} should fail with 400`);
  }

  const withConvSnake = validateChat({ ...baseChatBody, temporary: true, conversation_id: CONV_A });
  assert.ok(withConvSnake && withConvSnake[1] === 400);

  const withConvCamel = validateChat({ ...baseChatBody, temporary: true, conversationId: CONV_A });
  assert.ok(withConvCamel && withConvCamel[1] === 400);

  const withPersistence = validateChat({ ...baseChatBody, temporary: true, persistence: { chatId: 'c1' } });
  assert.ok(withPersistence && withPersistence[1] === 400);

  const withResume = validateChat({ ...baseChatBody, temporary: true, resumeRun: 'run-123' });
  assert.ok(withResume && withResume[1] === 400);
});

test('POST /api/chat with temporary: true skips memory reads, message writes, extraction, and artifact saves', async () => {
  const seenUrls = [];
  const fetcher = async (url, init = {}) => {
    seenUrls.push({ method: init.method || 'GET', url: String(url) });
    if (String(url).includes(':generateContent')) {
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'Temporary reply.' }] }, finishReason: 'STOP' }],
      });
    }
    return router([])(url, init);
  };

  const res = await handleChat(
    call('POST', '/api/chat', { ...baseChatBody, temporary: true }),
    { env: chatEnv, fetcher },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.text, 'Temporary reply.');

  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(seenUrls.filter(entry => entry.url.includes('dua_memories')).length, 0);
  assert.equal(seenUrls.filter(entry => entry.url.includes('dua_messages')).length, 0);
  assert.equal(seenUrls.filter(entry => entry.url.includes('dua_artifacts')).length, 0);
  assert.equal(seenUrls.filter(entry => entry.url.includes(':generateContent')).length, 1);
});

test('POST /api/chat with useMemory: false and conversation_id saves messages but skips memory read and extraction', async () => {
  const seen = [];
  const savedMessages = [];
  const authRoutes = [
    [url => url.startsWith(`${SUPA}/rest/v1/dua_conversations`), () => Response.json([{ id: CONV_A, owner_id: UID, agent_id: 'dua-ai', title: 'Test Thread' }])],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_conversation_agents`), () => Response.json([])],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_agents`), () => Response.json([])],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), () => Response.json([{ memory_id: 'm1', title: 'Secret pref', summary: 'Should not load', scope: 'global' }])],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_messages`), (_url, init) => {
      const row = JSON.parse(init.body);
      savedMessages.push(row);
      return Response.json([row], { status: 201 });
    }],
    [url => url.includes(':generateContent'), () => Response.json({
      candidates: [{ content: { parts: [{ text: 'Reply without memory.' }] }, finishReason: 'STOP' }],
    })],
  ];
  const baseFetcher = router(authRoutes);
  const fetcher = async (url, init = {}) => {
    seen.push({ method: init.method || 'GET', url: String(url) });
    return baseFetcher(url, init);
  };

  const res = await handleChat(
    call('POST', '/api/chat', { ...baseChatBody, conversation_id: CONV_A, useMemory: false }),
    { env: chatEnv, fetcher },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.text, 'Reply without memory.');

  // Wait for any microtasks that triggerMemoryAutoExtraction would schedule.
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(savedMessages.length, 2);
  assert.equal(savedMessages[0].role, 'user');
  assert.equal(savedMessages[1].role, 'assistant');
  assert.equal(seen.filter(entry => entry.url.includes('dua_memories')).length, 0, 'should not query dua_memories');
  assert.equal(seen.filter(entry => entry.url.includes(':generateContent')).length, 1, 'should not invoke extraction LLM call');
});

test('POST /api/memories/forget-all enforces confirm: true when unfiltered and updates only matching live owner rows', async () => {
  const { rows, routes } = bulkMemoryStore([
    { memory_id: 'm1', owner_id: UID, scope: 'global', topic: 'Travel', source_conversation_id: null, forgotten: false, forgotten_at: null, deleted_at: null },
    { memory_id: 'm2', owner_id: UID, scope: `group:${CONV_A}`, topic: 'Work', source_conversation_id: CONV_A, forgotten: false, forgotten_at: null, deleted_at: null },
    { memory_id: 'm3', owner_id: UID, scope: 'global', topic: 'Travel', source_conversation_id: CONV_A, forgotten: true, forgotten_at: '2026-01-01T00:00:00.000Z', deleted_at: null },
    { memory_id: 'm4', owner_id: UID, scope: 'global', topic: 'Travel', source_conversation_id: null, forgotten: false, forgotten_at: null, deleted_at: '2026-01-02T00:00:00.000Z' },
    { memory_id: 'm5', owner_id: OTHER, scope: 'global', topic: 'Travel', source_conversation_id: null, forgotten: false, forgotten_at: null, deleted_at: null },
  ]);
  const fetcher = router(routes);

  // Unfiltered without confirm: true -> 400
  const noConfirm = await handleService(call('POST', '/api/memories/forget-all'), { env: filesEnv, fetcher });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.headers.get('cache-control'), 'no-store');

  const falseConfirm = await handleService(call('POST', '/api/memories/forget-all', { confirm: false }), { env: filesEnv, fetcher });
  assert.equal(falseConfirm.status, 400);

  // Filtered by topic -> updates only m1 (m3 already forgotten, m4 deleted, m5 other owner)
  const byTopic = await handleService(call('POST', '/api/memories/forget-all', { topic: 'Travel' }), { env: filesEnv, fetcher });
  assert.equal(byTopic.status, 200);
  assert.equal(byTopic.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await byTopic.json(), { updated: 1 });
  assert.equal(rows.find(r => r.memory_id === 'm1').forgotten, true);
  assert.ok(rows.find(r => r.memory_id === 'm1').forgotten_at);
  assert.equal(rows.find(r => r.memory_id === 'm2').forgotten, false);
  assert.equal(rows.find(r => r.memory_id === 'm5').forgotten, false);

  // Filtered by conversation_id -> updates m2
  const byConv = await handleService(call('POST', '/api/memories/forget-all', { conversation_id: CONV_A }), { env: filesEnv, fetcher });
  assert.equal(byConv.status, 200);
  assert.deepEqual(await byConv.json(), { updated: 1 });
  assert.equal(rows.find(r => r.memory_id === 'm2').forgotten, true);

  // GET /api/memories/forget-all still behaves as /:id
  const getId = await handleService(call('GET', '/api/memories/forget-all'), { env: filesEnv, fetcher });
  assert.equal(getId.status, 404);
});

test('POST /api/memories/forget-all with confirm: true forgets all live active owner memories', async () => {
  const { rows, routes } = bulkMemoryStore([
    { memory_id: 'm1', owner_id: UID, scope: 'global', topic: 'A', source_conversation_id: null, forgotten: false, forgotten_at: null, deleted_at: null },
    { memory_id: 'm2', owner_id: UID, scope: `group:${CONV_B}`, topic: 'B', source_conversation_id: CONV_B, forgotten: false, forgotten_at: null, deleted_at: null },
    { memory_id: 'm3', owner_id: OTHER, scope: 'global', topic: 'A', source_conversation_id: null, forgotten: false, forgotten_at: null, deleted_at: null },
  ]);
  const fetcher = router(routes);

  const res = await handleService(call('POST', '/api/memories/forget-all', { confirm: true }), { env: filesEnv, fetcher });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { updated: 2 });
  assert.equal(rows.find(r => r.memory_id === 'm1').forgotten, true);
  assert.equal(rows.find(r => r.memory_id === 'm2').forgotten, true);
  assert.equal(rows.find(r => r.memory_id === 'm3').forgotten, false);
});

test('DELETE /api/memories enforces confirm: true when unfiltered and soft-deletes matching live owner rows', async () => {
  const { rows, routes } = bulkMemoryStore([
    { memory_id: 'm1', owner_id: UID, scope: 'global', topic: 'Home', source_conversation_id: null, forgotten: false, deleted_at: null },
    { memory_id: 'm2', owner_id: UID, scope: `group:${CONV_A}`, topic: 'Work', source_conversation_id: CONV_A, forgotten: false, deleted_at: null },
    { memory_id: 'm3', owner_id: UID, scope: 'global', topic: 'Home', source_conversation_id: null, forgotten: false, deleted_at: '2026-01-01T00:00:00.000Z' },
    { memory_id: 'm4', owner_id: OTHER, scope: 'global', topic: 'Home', source_conversation_id: null, forgotten: false, deleted_at: null },
  ]);
  const fetcher = router(routes);

  // Unfiltered without confirm: true -> 400
  const noConfirm = await handleService(call('DELETE', '/api/memories'), { env: filesEnv, fetcher });
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.headers.get('cache-control'), 'no-store');

  // Invalid scope -> 400
  const badScope = await handleService(call('DELETE', '/api/memories', { scope: 'invalid' }), { env: filesEnv, fetcher });
  assert.equal(badScope.status, 400);

  // Filtered by scope via query param -> deletes m2 only
  const byScope = await handleService(call('DELETE', `/api/memories?scope=${encodeURIComponent(`group:${CONV_A}`)}`), { env: filesEnv, fetcher });
  assert.equal(byScope.status, 200);
  assert.equal(byScope.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await byScope.json(), { deleted: 1 });
  assert.ok(rows.find(r => r.memory_id === 'm2').deleted_at);
  assert.equal(rows.find(r => r.memory_id === 'm1').deleted_at, null);
  assert.equal(rows.find(r => r.memory_id === 'm4').deleted_at, null);

  // Unfiltered with confirm: true -> deletes remaining live owner row m1 only
  const all = await handleService(call('DELETE', '/api/memories', { confirm: true }), { env: filesEnv, fetcher });
  assert.equal(all.status, 200);
  assert.deepEqual(await all.json(), { deleted: 1 });
  assert.ok(rows.find(r => r.memory_id === 'm1').deleted_at);
  assert.equal(rows.find(r => r.memory_id === 'm4').deleted_at, null);

  // DELETE /api/artifacts remains 405
  const artifactsDelete = await handleService(call('DELETE', '/api/artifacts', { confirm: true }), { env: filesEnv, fetcher });
  assert.equal(artifactsDelete.status, 405);
});

test('bulk memory routes enforce owner-only 403 access', async () => {
  const { routes } = bulkMemoryStore();
  const fetcher = router(routes);
  const lockedEnv = { ...filesEnv, DUA_AI_OWNER_USER_ID: OTHER };

  const forgetRes = await handleService(call('POST', '/api/memories/forget-all', { confirm: true }), { env: lockedEnv, fetcher });
  assert.equal(forgetRes.status, 403);
  assert.equal(forgetRes.headers.get('cache-control'), 'no-store');

  const deleteRes = await handleService(call('DELETE', '/api/memories', { confirm: true }), { env: lockedEnv, fetcher });
  assert.equal(deleteRes.status, 403);
  assert.equal(deleteRes.headers.get('cache-control'), 'no-store');
});
