import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { handleService } from '../src/server/service-handler.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';
import { resetFileContextCache } from '../src/core/file-context.mjs';
import { initOwnerSupabase } from '../src/core/supabase-handler.mjs';
import { readEvents, sse, sseResponse } from './helpers.mjs';
import { filesEnv, path as storagePath, SUPA, UID } from './files-helpers.mjs';

test.beforeEach(() => {
  resetFileContextCache();
});

const OWNER_EMAIL = 'owner@example.com';
const CID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const GEMINI_STREAM = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent';

const FILE_1 = storagePath('11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');
const FILE_2 = storagePath('22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');
const FILE_3 = storagePath('33333333-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');
const GONE_FILE = storagePath('44444444-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');

const baseEnv = {
  ...filesEnv,
  GEMINI_API_KEY: 'test-gemini-key',
  GEMINI_MODEL: 'gemini-2.5-flash',
  DUA_MINUTE_REQUEST_LIMIT: '100',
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

async function waitFor(predicate, maxTicks = 80) {
  for (let i = 0; i < maxTicks && !predicate(); i++) {
    await new Promise(resolve => setImmediate(resolve));
  }
}

function chatRequest(body, { token = 'owner-token', cookie } = {}) {
  return new Request('https://dua.test/api/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : { authorization: `Bearer ${token}`, 'x-dua-native': '1' }),
    },
    body: JSON.stringify(body),
  });
}

const fileRef = (p, name) => ({ path: p, name, mimeType: 'text/plain', size: 20 });

// ─── 1. Single auth, batch signing, parallel conversation reads, overlapped user turn ───

test('streaming POST /api/chat with conversation_id and 3 stored attachments verifies auth once, batch-signs once, reads 4 tables in parallel, and overlaps user-turn save with file prep', async () => {
  const tableGates = {
    conversations: deferred(),
    memories: deferred(),
    conversationAgents: deferred(),
    agents: deferred(),
  };
  const startedTables = [];
  const userTurnGate = deferred();
  const batchSignGate = deferred();
  let userTurnStarted = false;
  let userTurnResolved = false;
  let batchSignStarted = false;
  let providerCalledBeforeUserTurnSaved = false;
  let providerCalled = false;

  const calls = [];
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    const json = typeof init.body === 'string' ? (() => { try { return JSON.parse(init.body); } catch { return null; } })() : null;
    calls.push({ url: u, method, json, headers: new Headers(init.headers) });

    if (u === `${SUPA}/auth/v1/user`) {
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`)) {
      startedTables.push('dua_conversations');
      return tableGates.conversations.promise;
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_memories?`)) {
      startedTables.push('dua_memories');
      return tableGates.memories.promise;
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_conversation_agents?`)) {
      startedTables.push('dua_conversation_agents');
      return tableGates.conversationAgents.promise;
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_agents?`)) {
      startedTables.push('dua_agents');
      return tableGates.agents.promise;
    }
    if (u === `${SUPA}/rest/v1/dua_messages` && method === 'POST') {
      if (json?.role === 'user') {
        userTurnStarted = true;
        const res = await userTurnGate.promise;
        userTurnResolved = true;
        return res;
      }
      return Response.json([json], { status: 201 });
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`) && method === 'PATCH') {
      return Response.json([]);
    }
    if (u === `${SUPA}/storage/v1/object/sign/dua-files` && method === 'POST') {
      batchSignStarted = true;
      return batchSignGate.promise;
    }
    if (u.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/`) && method === 'GET') {
      return new Response(`Contents for ${u}`, { headers: { 'content-type': 'text/plain', 'content-length': String(`Contents for ${u}`.length) } });
    }
    if (u.startsWith(GEMINI_STREAM)) {
      providerCalled = true;
      if (!userTurnResolved) providerCalledBeforeUserTurnSaved = true;
      return sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'All three files analyzed.' }] }, finishReason: 'STOP' }] })]);
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const body = {
    model: 'Dua',
    conversation_id: CID,
    stream: true,
    messages: [{
      role: 'user',
      text: 'Summarize all three notes.',
      files: [fileRef(FILE_1, 'one.txt'), fileRef(FILE_2, 'two.txt'), fileRef(FILE_3, 'three.txt')],
    }],
  };

  const responsePromise = handleService(chatRequest(body), { env: baseEnv, fetcher });

  // All 4 conversation table reads must kick off before any of them resolves.
  await waitFor(() => startedTables.length >= 4);
  assert.deepEqual(
    [...startedTables].sort(),
    ['dua_agents', 'dua_conversation_agents', 'dua_conversations', 'dua_memories'],
    'all four conversation table reads must start concurrently before any resolves'
  );

  tableGates.conversations.resolve(Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Notes' }]));
  tableGates.memories.resolve(Response.json([]));
  tableGates.conversationAgents.resolve(Response.json([]));
  tableGates.agents.resolve(Response.json([]));

  // SSE headers must flush BEFORE user-turn save or batch signing resolve.
  const response = await responsePromise;
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');

  // Inside the open stream, user-turn save and batch signing must BOTH start concurrently before either resolves.
  await waitFor(() => userTurnStarted && batchSignStarted);
  assert.equal(userTurnStarted, true, 'saveConversationUserTurn must start inside open SSE stream');
  assert.equal(batchSignStarted, true, 'resolveChatFiles batch signDownloads must start concurrently with saveConversationUserTurn');
  assert.equal(providerCalled, false, 'model provider must not be called while user-turn save is still pending');

  // Resolve batch signing first while user-turn save is STILL pending: provider still must NOT be called.
  batchSignGate.resolve(Response.json([
    { path: FILE_1, signedURL: `/object/sign/dua-files/${FILE_1}?token=t1` },
    { path: FILE_2, signedURL: `/object/sign/dua-files/${FILE_2}?token=t2` },
    { path: FILE_3, signedURL: `/object/sign/dua-files/${FILE_3}?token=t3` },
  ]));
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(providerCalled, false, 'provider request must wait until saveConversationUserTurn resolves');

  // Now resolve user-turn save and read SSE stream to completion.
  userTurnGate.resolve(Response.json([{ id: 'msg-user-1', role: 'user' }], { status: 201 }));
  const events = await readEvents(response);
  assert.equal(providerCalled, true);
  assert.equal(providerCalledBeforeUserTurnSaved, false, 'user turn must always be saved before provider request runs');
  assert.ok(events.some(e => e.type === 'text' && e.delta.includes('All three files analyzed.')));
  assert.equal(events.at(-1).type, 'done');

  // Verify exact Supabase call counts.
  const authRequests = calls.filter(c => c.url === `${SUPA}/auth/v1/user`);
  const batchSignRequests = calls.filter(c => c.url === `${SUPA}/storage/v1/object/sign/dua-files` && c.method === 'POST');
  const singleSignRequests = calls.filter(c => c.url.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/`) && c.method === 'POST');

  assert.equal(authRequests.length, 1, 'GET /auth/v1/user must execute at most once');
  assert.equal(batchSignRequests.length, 1, 'POST /storage/v1/object/sign/dua-files must execute once in batch mode');
  assert.equal(singleSignRequests.length, 0, 'per-file signing must not be called');
  assert.deepEqual([...batchSignRequests[0].json.paths].sort(), [FILE_1, FILE_2, FILE_3].sort());
});

// ─── 2. Missing or foreign conversation_id returns 404 and writes zero rows ───

test('missing or foreign conversation_id returns HTTP 404 and writes zero rows to dua_messages', async () => {
  const messageWrites = [];
  let providerCalled = false;

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u === `${SUPA}/auth/v1/user`) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`)) return Response.json([]);
    if (u.startsWith(`${SUPA}/rest/v1/dua_memories?`) || u.startsWith(`${SUPA}/rest/v1/dua_conversation_agents?`) || u.startsWith(`${SUPA}/rest/v1/dua_agents?`)) {
      return Response.json([]);
    }
    if (u.startsWith(`${SUPA}/rest/v1/dua_messages`) && method === 'POST') {
      messageWrites.push(init.body);
      return Response.json([], { status: 201 });
    }
    if (u.startsWith(GEMINI_STREAM)) {
      providerCalled = true;
      return sseResponse([]);
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const response = await handleService(chatRequest({
    model: 'Dua',
    conversation_id: CID,
    stream: true,
    messages: [{ role: 'user', text: 'Hello foreign chat' }],
  }), { env: baseEnv, fetcher });

  assert.equal(response.status, 404);
  const payload = await response.json();
  assert.match(payload.error, /not found/i);
  assert.equal(messageWrites.length, 0, 'zero rows must be written to dua_messages on 404');
  assert.equal(providerCalled, false, 'model provider must not be called on 404');
});

// ─── 3. Missing earlier stored attachment keeps fallback note in batch mode ───

test('missing earlier stored attachment falls back to unavailable note without failing the turn', async () => {
  let providerBody = null;
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u === `${SUPA}/auth/v1/user`) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u === `${SUPA}/storage/v1/object/sign/dua-files` && method === 'POST') {
      const { paths } = JSON.parse(init.body);
      return Response.json(paths.map(p => (
        p === FILE_1
          ? { path: p, signedURL: `/object/sign/dua-files/${p}?token=t1` }
          : { path: p, error: 'Object not found', signedURL: null }
      )));
    }
    if (u.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/${FILE_1}?token=t1`)) {
      return new Response('Current note text', { headers: { 'content-type': 'text/plain', 'content-length': '17' } });
    }
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      providerBody = JSON.parse(init.body);
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Handled missing earlier file.' }] }, finishReason: 'STOP' }] });
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const response = await handleService(chatRequest({
    model: 'Dua',
    messages: [
      { role: 'user', text: 'First turn', files: [fileRef(GONE_FILE, 'deleted.txt')] },
      { role: 'model', text: 'Noted.' },
      { role: 'user', text: 'Second turn', files: [fileRef(FILE_1, 'current.txt')] },
    ],
  }), { env: baseEnv, fetcher });

  assert.equal(response.status, 200);
  const parts0 = providerBody.contents[0].parts;
  const parts2 = providerBody.contents[2].parts;
  assert.match(parts0[1].text, /\[Earlier attachment "deleted\.txt" is no longer available\.\]/);
  assert.match(parts2[1].text, /Current note text/);
});

// ─── 4. User-turn save failure aborts overlapped file prep and emits SSE error ───

test('streaming user-turn save failure aborts in-flight file prep, emits SSE error, and never calls provider', async () => {
  const userTurnGate = deferred();
  let batchSignSignal = null;
  let providerCalled = false;

  const fetcher = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    if (u === `${SUPA}/auth/v1/user`) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`)) return Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Chat' }]);
    if (u.startsWith(`${SUPA}/rest/v1/dua_memories?`) || u.startsWith(`${SUPA}/rest/v1/dua_conversation_agents?`) || u.startsWith(`${SUPA}/rest/v1/dua_agents?`)) {
      return Response.json([]);
    }
    if (u === `${SUPA}/rest/v1/dua_messages` && method === 'POST') {
      return userTurnGate.promise;
    }
    if (u === `${SUPA}/storage/v1/object/sign/dua-files` && method === 'POST') {
      batchSignSignal = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      });
    }
    if (u.startsWith(GEMINI_STREAM)) {
      providerCalled = true;
      return sseResponse([]);
    }
    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  const response = await handleService(chatRequest({
    model: 'Dua',
    conversation_id: CID,
    stream: true,
    messages: [{ role: 'user', text: 'Save fails', files: [fileRef(FILE_1, 'one.txt')] }],
  }), { env: baseEnv, fetcher });

  assert.equal(response.status, 200);
  await waitFor(() => batchSignSignal !== null);

  userTurnGate.resolve(Response.json({ message: 'db error' }, { status: 500 }));
  const events = await readEvents(response);
  assert.equal(batchSignSignal.aborted, true, 'in-flight file prep must be aborted when user-turn save fails');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].status, 502);
  assert.equal(providerCalled, false, 'provider must not be called when user-turn save fails');
});

// ─── 5. guardChatAccess owner context + refreshed cookie + initOwnerSupabase reuse ───

test('guardChatAccess returns verified owner with refreshed dua_access cookie and initOwnerSupabase reuses it without re-calling /auth/v1/user', async () => {
  let authCalls = 0;
  const fetcher = async (url, init = {}) => {
    const u = String(url);
    if (u === `${SUPA}/auth/v1/user`) {
      authCalls++;
      return Response.json({ error: 'expired' }, { status: 401 });
    }
    if (u === `${SUPA}/auth/v1/token?grant_type=refresh_token` && init.method === 'POST') {
      return Response.json({
        access_token: 'fresh-access-token',
        refresh_token: 'fresh-refresh-token',
        expires_in: 3600,
        user: { id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' },
      });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  };

  const req = chatRequest({ model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] }, {
    cookie: 'dua_access=expired-token; dua_refresh=valid-refresh-token',
  });
  const access = await guardChatAccess(req, { env: baseEnv, fetcher });
  assert.equal(access.allowed, true);
  assert.deepEqual(access.owner, {
    user: access.user,
    token: 'fresh-access-token',
    role: 'owner',
  });
  assert.equal(authCalls, 1);

  let afterOwnerCalled = false;
  const ctx = await initOwnerSupabase(req, {
    env: baseEnv,
    fetcher,
    feature: 'Conversations',
    owner: { ...access.owner, refreshed: access.refreshed },
    afterOwner: owner => {
      afterOwnerCalled = true;
      assert.equal(owner.token, 'fresh-access-token');
      return null;
    },
  });
  assert.equal(ctx.response, undefined);
  assert.equal(afterOwnerCalled, true, 'afterOwner must still execute when owner is supplied');
  assert.equal(authCalls, 1, 'initOwnerSupabase must skip duplicate /auth/v1/user check');
});

// ─── 6. Repeatable before-and-after benchmark harness (50 ms mocked Supabase latency) ───

test('before-and-after benchmark with 50 ms mocked Supabase delay confirms lower time to SSE header, provider start, and request count', async (t) => {
  const DELAY_MS = 50;
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  // Baseline simulation of the pre-optimization serial pipeline for a streaming conversation turn with 3 attachments:
  // 1. guardChatAccess -> /auth/v1/user (1 RTT)
  // 2. prepareConversationChat -> /auth/v1/user + 4 serial table reads (5 RTTs)
  // 3. saveConversationUserTurn -> POST /rest/v1/dua_messages (1 RTT, before SSE headers)
  // [SSE headers flushed here in baseline: 7 serial RTTs]
  // 4. resolveChatFiles -> /auth/v1/user (1 RTT) + 3 serial signDownload calls (3 RTTs) + parallel downloads (1 RTT)
  // [Provider request starts here in baseline: 12 serial RTTs, 14 total Supabase fetches]
  async function runBaseline() {
    let supabaseRequests = 0;
    const supaFetch = async () => {
      supabaseRequests++;
      await sleep(DELAY_MS);
    };
    const t0 = performance.now();
    await supaFetch(); // guardChatAccess /auth/v1/user
    await supaFetch(); // prepareConversationChat /auth/v1/user
    await supaFetch(); // dua_conversations
    await supaFetch(); // dua_memories
    await supaFetch(); // dua_conversation_agents
    await supaFetch(); // dua_agents
    await supaFetch(); // saveConversationUserTurn
    const firstSseHeaderMs = performance.now() - t0;
    await supaFetch(); // resolveChatFiles /auth/v1/user
    await supaFetch(); // signDownload file 1
    await supaFetch(); // signDownload file 2
    await supaFetch(); // signDownload file 3
    await Promise.all([supaFetch(), supaFetch(), supaFetch()]); // download 3 files
    const providerStartMs = performance.now() - t0;
    return { firstSseHeaderMs, providerStartMs, supabaseRequests };
  }

  // Patched live execution through handleService -> POST /api/chat (cold token cache via unique token).
  async function runPatched() {
    let supabaseRequests = 0;
    let providerStartMs = 0;
    const t0 = performance.now();

    const fetcher = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || 'GET';
      if (u.startsWith(SUPA)) {
        supabaseRequests++;
        await sleep(DELAY_MS);
        if (u === `${SUPA}/auth/v1/user`) return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z' });
        if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`) && method === 'GET') {
          return Response.json([{ id: CID, owner_id: UID, agent_id: 'dua-ai', title: 'Bench' }]);
        }
        if (u.startsWith(`${SUPA}/rest/v1/dua_memories?`) || u.startsWith(`${SUPA}/rest/v1/dua_conversation_agents?`) || u.startsWith(`${SUPA}/rest/v1/dua_agents?`)) {
          return Response.json([]);
        }
        if (u === `${SUPA}/rest/v1/dua_messages` && method === 'POST') {
          const row = JSON.parse(init.body);
          return Response.json([{ id: `msg-${row.role}`, ...row }], { status: 201 });
        }
        if (u.startsWith(`${SUPA}/rest/v1/dua_conversations?`) && method === 'PATCH') {
          return Response.json([]);
        }
        if (u === `${SUPA}/storage/v1/object/sign/dua-files` && method === 'POST') {
          const { paths } = JSON.parse(init.body);
          return Response.json(paths.map((p, i) => ({ path: p, signedURL: `/object/sign/dua-files/${p}?token=b${i}` })));
        }
        if (u.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/`) && method === 'GET') {
          return new Response('benchmark file content', { headers: { 'content-type': 'text/plain', 'content-length': '22' } });
        }
      }
      if (u.startsWith(GEMINI_STREAM)) {
        providerStartMs = performance.now() - t0;
        return sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Fast reply.' }] }, finishReason: 'STOP' }] })]);
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const response = await handleService(chatRequest({
      model: 'Dua',
      conversation_id: CID,
      stream: true,
      messages: [{
        role: 'user',
        text: 'Benchmark 3 attachments',
        files: [fileRef(FILE_1, 'one.txt'), fileRef(FILE_2, 'two.txt'), fileRef(FILE_3, 'three.txt')],
      }],
    }, { token: 'benchmark-cold-token' }), { env: baseEnv, fetcher });

    const firstSseHeaderMs = performance.now() - t0;
    assert.equal(response.status, 200);
    const events = await readEvents(response);
    assert.equal(events.at(-1).type, 'done');
    // Subtract the 2 post-stream persistence requests (assistant message + updated_at) to compare pre-provider fetches,
    // and also report total Supabase requests.
    return { firstSseHeaderMs, providerStartMs, supabaseRequests };
  }

  const baseline = await runBaseline();
  const patched = await runPatched();

  t.diagnostic(
    `[benchmark 50ms/RTT] baseline: sseHeader=${baseline.firstSseHeaderMs.toFixed(1)}ms providerStart=${baseline.providerStartMs.toFixed(1)}ms supaReqs=${baseline.supabaseRequests} | ` +
    `patched: sseHeader=${patched.firstSseHeaderMs.toFixed(1)}ms providerStart=${patched.providerStartMs.toFixed(1)}ms supaReqs=${patched.supabaseRequests}`
  );

  assert.ok(
    patched.firstSseHeaderMs < baseline.firstSseHeaderMs * 0.5,
    `expected patched SSE header (${patched.firstSseHeaderMs.toFixed(1)}ms) to be <50% of baseline (${baseline.firstSseHeaderMs.toFixed(1)}ms)`
  );
  assert.ok(
    patched.providerStartMs < baseline.providerStartMs * 0.55,
    `expected patched provider start (${patched.providerStartMs.toFixed(1)}ms) to be <55% of baseline (${baseline.providerStartMs.toFixed(1)}ms)`
  );
  assert.ok(
    patched.supabaseRequests < baseline.supabaseRequests,
    `expected fewer Supabase requests (patched=${patched.supabaseRequests} vs baseline=${baseline.supabaseRequests})`
  );
});
