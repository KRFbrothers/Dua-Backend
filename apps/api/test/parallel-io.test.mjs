import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareConversationChat } from '../src/core/conversations.mjs';
import { handleChat } from '../src/core/providers.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { handleArtifactsMemories } from '../src/core/artifacts-memories.mjs';
import { resetCloudRunIdTokenCache } from '../src/core/engine-client.mjs';
import { readEvents, sse, sseResponse } from './helpers.mjs';

const SUPA = 'https://project.supabase.co';
const UID = '11111111-1111-4111-8111-111111111111';
const AI_OWNER = '99999999-9999-4999-8999-999999999999';
const CID = '22222222-2222-4222-8222-222222222222';
const OWNER_EMAIL = 'owner@example.com';

const baseEnv = {
  DUA_ALLOWED_EMAIL: OWNER_EMAIL,
  SUPABASE_URL: SUPA,
  SUPABASE_ANON_KEY: 'public-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake',
  GEMINI_API_KEY: 'test-gemini-key',
  GEMINI_MODEL: 'gemini-3.8-flash',
  DISABLE_MEMORY_EXTRACTION: '1',
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, maxTicks = 50) {
  for (let i = 0; i < maxTicks && !predicate(); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function ownerRequest(path, { method = 'POST', body, headers = {}, signal } = {}) {
  return new Request(`https://dua.test${path}`, {
    method,
    headers: {
      authorization: 'Bearer user.token',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
}

// ─── 1. prepareConversationChat parallel PostgREST reads ─────────────────────

test('prepareConversationChat starts all independent Supabase reads concurrently after resolveOwner', async () => {
  const gates = {
    conversations: deferred(),
    memories: deferred(),
    conversationAgents: deferred(),
    ownerAgents: deferred(),
  };
  const started = [];

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) {
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    }
    if (u.includes('/rest/v1/dua_conversations?')) {
      started.push('conversations');
      return gates.conversations.promise;
    }
    if (u.includes('/rest/v1/dua_memories?')) {
      started.push('memories');
      return gates.memories.promise;
    }
    if (u.includes('/rest/v1/dua_conversation_agents?')) {
      started.push('conversationAgents');
      return gates.conversationAgents.promise;
    }
    if (u.includes('/rest/v1/dua_agents?')) {
      if (!started.includes('ownerAgents')) {
        started.push('ownerAgents');
        return gates.ownerAgents.promise;
      }
      return Response.json([{ id: 'my-agent', system_prompt: 'Be helpful.' }]);
    }
    throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
  };

  const data = {
    model: 'Dua',
    conversation_id: CID,
    messages: [{ role: 'user', text: 'Plan our trip' }],
  };
  const env = { ...baseEnv, DUA_AI_OWNER_USER_ID: UID };
  const prepPromise = prepareConversationChat(ownerRequest('/api/chat', { body: data }), data, { env, fetcher });

  // Wait for resolveOwner to complete and all parallel reads to kick off.
  await waitFor(() => started.length >= 4);
  assert.deepEqual(
    [...started].sort(),
    ['conversationAgents', 'conversations', 'memories', 'ownerAgents'],
    'all 4 independent PostgREST reads must start before any of them resolves'
  );

  gates.conversations.resolve(Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Trip' }]));
  gates.memories.resolve(Response.json([{ memory_id: 'mem_1', title: 'Pref', summary: 'Window seat', scope: 'global', category: 'preference' }]));
  gates.conversationAgents.resolve(Response.json([{ agent_id: 'my-agent' }]));
  gates.ownerAgents.resolve(Response.json([{ id: 'my-agent', name: 'My Agent', mode: 'auto', system_prompt: 'Be helpful.' }]));

  const prepared = await prepPromise;
  assert.equal(prepared.agentId, 'my-agent');
  assert.match(data.memory || '', /Window seat/);
});

test('prepareConversationChat discards secondary results and aborts secondary fetches on 404 or upstream error', async () => {
  const secondarySignals = [];
  const gates = {
    conversations: deferred(),
    memories: deferred(),
    conversationAgents: deferred(),
    ownerAgents: deferred(),
  };

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_conversations?')) return gates.conversations.promise;
    secondarySignals.push(init.signal);
    if (u.includes('/rest/v1/dua_memories?')) return gates.memories.promise;
    if (u.includes('/rest/v1/dua_conversation_agents?')) return gates.conversationAgents.promise;
    if (u.includes('/rest/v1/dua_agents?')) return gates.ownerAgents.promise;
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const data = {
    model: 'Dua',
    conversation_id: CID,
    messages: [{ role: 'user', text: 'Hello' }],
  };
  const prepPromise = prepareConversationChat(ownerRequest('/api/chat', { body: data }), data, { env: baseEnv, fetcher });

  await waitFor(() => secondarySignals.length >= 3);
  assert.equal(secondarySignals.length, 3);
  assert.ok(secondarySignals.every(s => s && !s.aborted));

  // Return empty conversation list (404) while secondary fetches are still pending.
  gates.conversations.resolve(Response.json([]));
  await assert.rejects(prepPromise, err => err.status === 404 && /not found/i.test(err.message));

  assert.ok(secondarySignals.every(s => s.aborted), 'secondary fetches should be aborted on 404');
  assert.equal(data.memory, undefined, 'data.memory must not be mutated when conversation lookup fails');

  // Resolve pending gates cleanly to ensure no late mutation or unhandled rejection.
  gates.memories.resolve(Response.json([{ memory_id: 'm1', title: 'Secret', summary: 'Should be ignored', scope: 'global' }]));
  gates.conversationAgents.resolve(Response.json([]));
  gates.ownerAgents.resolve(Response.json([]));
  await Promise.resolve();
  assert.equal(data.memory, undefined);
});

test('prepareConversationChat preserves 503/400 custom agent validation and forwards request abort signal', async () => {
  const fetcherUnavailable = async url => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_conversations?')) return Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Chat' }]);
    if (u.includes('/rest/v1/dua_agents?')) return Response.json({ message: 'down' }, { status: 500 });
    return Response.json([]);
  };
  const data = { model: 'Dua', conversation_id: CID, agent_id: 'custom-agent', messages: [{ role: 'user', text: 'Hi' }] };
  await assert.rejects(
    prepareConversationChat(ownerRequest('/api/chat', { body: data }), data, { env: baseEnv, fetcher: fetcherUnavailable }),
    err => err.status === 503
  );

  // Request abort signal is forwarded to every parallel fetch.
  const controller = new AbortController();
  const seenSignals = [];
  const abortFetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    seenSignals.push(init.signal);
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
    });
  };
  const abortPromise = prepareConversationChat(
    ownerRequest('/api/chat', { body: data, signal: controller.signal }),
    { ...data, agent_id: undefined },
    { env: baseEnv, fetcher: abortFetcher }
  );
  await waitFor(() => seenSignals.length >= 4);
  assert.equal(seenSignals.length, 4);
  controller.abort(new Error('client cancelled'));
  await assert.rejects(abortPromise);
  assert.ok(seenSignals.every(s => s.aborted), 'all parallel fetches receive aborted signal');
});

// ─── 2. Streaming POST /api/chat flushes SSE headers before user turn save ───

test('streaming POST /api/chat flushes SSE headers before saveConversationUserTurn resolves and reports save failure as SSE error', async () => {
  const saveGate = deferred();
  let providerCalled = false;
  let assistantSaved = false;

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_conversations?')) return Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Chat' }]);
    if (u.includes('/rest/v1/dua_memories?') || u.includes('/rest/v1/dua_conversation_agents?') || u.includes('/rest/v1/dua_agents?')) {
      return Response.json([]);
    }
    if (u.includes('/rest/v1/dua_messages') && init.method === 'POST') {
      const row = JSON.parse(init.body);
      if (row.role === 'user') return saveGate.promise;
      assistantSaved = true;
      return Response.json([row], { status: 201 });
    }
    if (u.includes(':streamGenerateContent')) {
      providerCalled = true;
      return sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }] })]);
    }
    throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
  };

  const body = {
    model: 'Dua',
    conversation_id: CID,
    stream: true,
    messages: [{ role: 'user', text: 'Hello stream' }],
  };

  // handleChat must resolve with SSE headers BEFORE saveGate resolves.
  const response = await handleChat(ownerRequest('/api/chat', { body }), { env: baseEnv, fetcher });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');

  // Now fail the user message save and verify an SSE error event is emitted without calling the provider.
  saveGate.resolve(Response.json({ message: 'db down' }, { status: 500 }));
  const events = await readEvents(response);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].status, 502);
  assert.equal(providerCalled, false, 'provider must not be called if user turn save fails');
  assert.equal(assistantSaved, false, 'assistant reply must not be saved if user turn save fails');
});

test('non-streaming POST /api/chat returns HTTP error when user turn save fails', async () => {
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_conversations?')) return Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Chat' }]);
    if (u.includes('/rest/v1/dua_memories?') || u.includes('/rest/v1/dua_conversation_agents?') || u.includes('/rest/v1/dua_agents?')) {
      return Response.json([]);
    }
    if (u.includes('/rest/v1/dua_messages') && init.method === 'POST') {
      return Response.json({ message: 'db down' }, { status: 500 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const body = {
    model: 'Dua',
    conversation_id: CID,
    stream: false,
    messages: [{ role: 'user', text: 'Hello json' }],
  };
  const response = await handleChat(ownerRequest('/api/chat', { body }), { env: baseEnv, fetcher });
  assert.equal(response.status, 502);
  const payload = await response.json();
  assert.equal(typeof payload.error, 'string');
});

// ─── 3. generateChatReply parallel web, summary, and file preparation ────────

test('generateChatReply starts prepareChatWeb, summariseTurns, and resolveChatFiles concurrently and preserves error precedence', async () => {
  const webGate = deferred();
  const summaryGate = deferred();
  const filesGate = deferred();
  const started = [];

  const fileId = '33333333-3333-4333-8333-333333333333';
  const env = {
    ...baseEnv,
    BRAVE_SEARCH_API_KEY: 'brave-key',
    DUA_NATIVE_SEARCH: '0',
    DUA_DISABLE_QUERY_REWRITE: '1',
    GEMINI_CONTEXT_CHARS: '20000',
  };

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (new URL(u).hostname === 'api.search.brave.com') {
      started.push('web');
      return webGate.promise;
    }
    if (u.includes(':generateContent') && !started.includes('summary')) {
      started.push('summary');
      return summaryGate.promise;
    }
    if (u.endsWith('/auth/v1/user')) {
      started.push('files');
      return filesGate.promise;
    }
    if (u.includes(':generateContent')) {
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Final answer.' }] }, finishReason: 'STOP' }] });
    }
    throw new Error(`Unexpected fetch: ${init.method || 'GET'} ${u}`);
  };

  const longHistory = [
    { role: 'user', text: 'a'.repeat(6000) },
    { role: 'model', text: 'b'.repeat(6000) },
    { role: 'user', text: 'c'.repeat(6000) },
    { role: 'model', text: 'd'.repeat(6000) },
    { role: 'user', text: 'Search this and read file', files: [{ path: `${UID}/${fileId}.txt`, name: 'doc.txt', mimeType: 'text/plain', size: 10 }] },
  ];

  const reqBody = {
    model: 'Dua',
    web: 'search',
    context: { id: 'ctx-12345678', summary: '' },
    messages: longHistory,
  };
  const chatPromise = handleChat(ownerRequest('/api/chat', { body: reqBody }), { env, fetcher });

  await waitFor(() => started.length >= 3);
  assert.deepEqual([...started].sort(), ['files', 'summary', 'web'], 'web, summary, and file preparation must start concurrently');

  // Fail BOTH web (502) and files (401): web error must take precedence.
  webGate.reject(new Error('brave down'));
  summaryGate.reject(new Error('summary down'));
  filesGate.resolve(Response.json({ message: 'unauthorized' }, { status: 401 }));

  const res = await chatPromise;
  assert.equal(res.status, 502);
  const json = await res.json();
  assert.match(json.error, /Web search connection or response failed/i);
});

test('generateChatReply preserves non-abort summary notice and returns 504 on abort', async () => {
  const env = {
    ...baseEnv,
    BRAVE_SEARCH_API_KEY: 'brave-key',
    DUA_NATIVE_SEARCH: '0',
    DUA_DISABLE_QUERY_REWRITE: '1',
    GEMINI_CONTEXT_CHARS: '20000',
  };
  const longMessages = [
    { role: 'user', text: 'a'.repeat(6000) },
    { role: 'model', text: 'b'.repeat(6000) },
    { role: 'user', text: 'c'.repeat(6000) },
    { role: 'model', text: 'd'.repeat(6000) },
    { role: 'user', text: 'What is the latest?' },
  ];

  // Non-abort summary failure adds contextNotice and still returns 200.
  let generateCount = 0;
  const noticeFetcher = async url => {
    const u = String(url);
    if (new URL(u).hostname === 'api.search.brave.com') {
      return Response.json({ web: { results: [{ title: 'News', url: 'https://example.com/news', description: 'Latest update' }] } });
    }
    if (u.includes(':generateContent')) {
      generateCount += 1;
      if (generateCount === 1) return Response.json({ error: { message: 'summary failed' } }, { status: 500 });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Here is the answer.' }] }, finishReason: 'STOP' }] });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const noticeRes = await handleChat(ownerRequest('/api/chat', {
    body: { model: 'Dua', web: 'search', context: { id: 'ctx-22345678', summary: '' }, messages: longMessages },
  }), { env, fetcher: noticeFetcher });
  assert.equal(noticeRes.status, 200);
  const noticeBody = await noticeRes.json();
  assert.match(noticeBody.notice || '', /Earlier messages could not be summarised/);

  // Request abort returns 504 and aborts parallel fetches.
  const controller = new AbortController();
  const seenSignals = [];
  const abortFetcher = async (url, init = {}) => {
    seenSignals.push(init.signal);
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')), { once: true });
    });
  };
  const reqBody = {
    model: 'Dua',
    web: 'search',
    context: { id: 'ctx-32345678', summary: '' },
    messages: longMessages,
  };
  const p = handleChat(ownerRequest('/api/chat', { body: reqBody, signal: controller.signal }), { env, fetcher: abortFetcher });
  await waitFor(() => seenSignals.length >= 2);
  assert.equal(seenSignals.length, 2);
  controller.abort();
  const res = await p;
  assert.equal(res.status, 504);
  assert.ok(seenSignals.every(s => s.aborted));
});

// ─── 4. handleNativeAgentChat parallel agents + engine headers ───────────────

test('handleNativeAgentChat runs loadSuggestionAgents and resolveEngineHeaders concurrently only after guardChatAccess allows', async () => {
  resetCloudRunIdTokenCache();
  const agentsGate = deferred();
  const idTokenGate = deferred();
  const startedAfterAccess = [];
  let accessCompleted = false;

  const env = {
    ...baseEnv,
    DUA_ENGINE_URL: 'https://engine.test',
    DUA_ENGINE_IAM_AUTH: '1',
    DUA_DAILY_REQUEST_LIMIT: '50',
  };

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) {
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    }
    if (u.endsWith('/rest/v1/rpc/dua_consume_daily_request')) {
      accessCompleted = true;
      return Response.json({ allowed: true, used: 1, resetAt: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (u.includes('/rest/v1/dua_agents?')) {
      assert.equal(accessCompleted, true, 'loadSuggestionAgents must not run before guardChatAccess succeeds');
      startedAfterAccess.push('agents');
      return agentsGate.promise;
    }
    if (u.includes('metadata.google.internal')) {
      assert.equal(accessCompleted, true, 'resolveEngineHeaders must not run before guardChatAccess succeeds');
      startedAfterAccess.push('engineAuth');
      return idTokenGate.promise;
    }
    if (u === 'https://engine.test/api/chat') {
      assert.equal(init.headers['X-Serverless-Authorization'], 'Bearer fake.jwt.token');
      return sseResponse([sse({ type: 'text', delta: 'ok' }, 'text'), sse({ type: 'done' }, 'done')]);
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const req = ownerRequest('/api/agent/chat', {
    headers: { 'x-dua-native': '1' },
    body: { model: 'Dua', mode: 'agent', stream: true, messages: [{ role: 'user', text: 'hi' }] },
  });
  const responsePromise = handleService(req, { env, fetcher, logWriter: () => {} });

  await waitFor(() => startedAfterAccess.length >= 2);
  assert.deepEqual([...startedAfterAccess].sort(), ['agents', 'engineAuth'], 'suggestion agents and engine auth must run concurrently');

  agentsGate.resolve(Response.json([{ id: 'writer', name: 'Writer', description: 'Writes copy' }]));
  idTokenGate.resolve(new Response('fake.jwt.token', { status: 200 }));

  const response = await responsePromise;
  assert.equal(response.status, 200);
  await response.text();
  resetCloudRunIdTokenCache();
});

test('handleNativeAgentChat does not call loadSuggestionAgents or resolveEngineHeaders when guardChatAccess denies', async () => {
  resetCloudRunIdTokenCache();
  const env = {
    ...baseEnv,
    DUA_ENGINE_URL: 'https://engine.test',
    DUA_ENGINE_IAM_AUTH: '1',
  };
  const calls = [];
  const fetcher = async url => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: 'stranger@example.com' });
    return Response.json([]);
  };
  const req = ownerRequest('/api/agent/chat', {
    headers: { 'x-dua-native': '1' },
    body: { model: 'Dua', mode: 'agent', stream: true, messages: [{ role: 'user', text: 'hi' }] },
  });
  const response = await handleService(req, { env, fetcher, logWriter: () => {} });
  assert.equal(response.status, 403);
  assert.ok(!calls.some(u => u.includes('/rest/v1/dua_agents')));
  assert.ok(!calls.some(u => u.includes('metadata.google.internal')));
});

// ─── 5. Paged GET /api/memories parallel list + unreadCount ──────────────────

test('paged GET /api/memories starts main page query and unreadCount concurrently with same response shape', async () => {
  const pageGate = deferred();
  const unreadGate = deferred();
  const started = [];

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_memories?')) {
      if (init.headers?.Prefer === 'count=exact') {
        started.push('unreadCount');
        return unreadGate.promise;
      }
      started.push('page');
      return pageGate.promise;
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const req = ownerRequest('/api/memories?limit=2', { method: 'GET' });
  const resPromise = handleArtifactsMemories(req, { env: baseEnv, fetcher });

  await waitFor(() => started.length >= 2);
  assert.deepEqual([...started].sort(), ['page', 'unreadCount'], 'page query and unreadCount must start concurrently');

  const row = {
    memory_id: 'mem_1',
    owner_id: UID,
    title: 'Note',
    summary: 'Details',
    category: 'fact',
    scope: 'global',
    created_at: '2026-12-20T00:00:00.000Z',
    created_at_ms: 1766188800000,
    updated_at_ms: 1766188800000,
    read_at: null,
    deleted_at: null,
    forgotten: false,
  };
  pageGate.resolve(Response.json([row]));
  unreadGate.resolve(new Response(JSON.stringify([{ memory_id: 'mem_1' }]), {
    status: 200,
    headers: { 'content-type': 'application/json', 'content-range': '0-0/3' },
  }));

  const res = await resPromise;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.memories.length, 1);
  assert.equal(body.memories[0].id, 'mem_1');
  assert.equal(body.has_more, false);
  assert.equal(body.next_cursor, null);
  assert.equal(body.unread_count, 3);
});

test('paged GET /api/memories handles main query failure without unhandled rejection from unreadCount', async () => {
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_memories?')) {
      if (init.headers?.Prefer === 'count=exact') return Response.json({ message: 'count failed' }, { status: 500 });
      return Response.json({ message: 'list failed' }, { status: 500 });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };
  const res = await handleArtifactsMemories(ownerRequest('/api/memories?limit=5', { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(res.status, 502);
});
