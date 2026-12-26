import test from 'node:test';
import assert from 'node:assert/strict';
import { handleChat } from '../src/core/providers.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { chatEngineMode, engineChatBody, engineChatTiming } from '../src/core/chat-engine.mjs';
import { CHAT_TOKEN_LIMIT_CODE, resetChatTokenMemory } from '../src/core/chat-token-limit.mjs';
import { withChatMetrics } from '../src/core/chat-metrics.mjs';
import { chatRequest, env, readEvents, sse, sseResponse, b64 } from './helpers.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';

// Phase 3 (Dual Provider Path): plain chat on dua-ai-engine behind DUA_CHAT_ENGINE. Fakes only, no real model call.
const OWNER = '11111111-2222-4333-8444-555555555555';
const auth = { user: { id: OWNER }, token: 'owner-token', role: 'owner', url: 'https://project.supabase.co' };
const first = { ...env, DUA_CHAT_ENGINE: 'first' };
const afterLimit = { ...env, DUA_CHAT_ENGINE: 'after_limit' };
const body = (extra = {}) => ({ model: 'Dua', stream: true, messages: [{ role: 'user', text: 'hello' }], ...extra });
const isGemini = url => new URL(url).hostname === 'generativelanguage.googleapis.com';
const isEngine = url => new URL(url).hostname.startsWith('dua-ai-engine-') && new URL(url).pathname === '/api/chat';

const USAGE = { inputTokens: 500, outputTokens: 20, reasoningTokens: 7 };
const engineOk = () => sseResponse([
  ': heartbeat\n\n',
  sse({ type: 'thinking', delta: 'hmm' }, 'thinking'), sse({ type: 'text', delta: 'engine ' }, 'text'), sse({ type: 'text', delta: 'reply' }, 'text'),
  sse({ type: 'done', usage: USAGE, model: 'gemini-engine-model' }, 'done'),
]);
const geminiOk = () => sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'direct reply' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } })]);
const geminiQuota = quotaId => () => Response.json({ error: { code: 429, details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId, quotaValue: '20' }] }] } }, { status: 429 });
const dailyLimit = geminiQuota('GenerateRequestsPerDayPerProjectPerModel-FreeTier');

function world({ engine = engineOk, gemini = geminiOk, extra } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    const call = { url: href, init, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (isEngine(href)) return engine(init);
    if (isGemini(href)) return gemini(init);
    const other = extra?.(href, call);
    if (other) return other;
    throw new Error('Unexpected fetch ' + href);
  };
  return { fetcher, calls, order: () => calls.map(call => isEngine(call.url) ? 'engine' : isGemini(call.url) ? 'gemini' : 'other'), engineCall: () => calls.find(call => isEngine(call.url)) };
}
const run = async (w, testEnv, data = body(), options = {}) => {
  const warn = console.warn;
  const error = console.error;
  const logs = [];
  console.warn = console.error = line => logs.push(String(line));
  try {
    const events = await readEvents(await handleChat(chatRequest(data, options), { env: testEnv, fetcher: w.fetcher, auth, ...options.context }));
    return { events, logs, text: events.filter(event => event.type === 'text').map(event => event.delta).join('') };
  } finally { console.warn = warn; console.error = error; }
};

test.beforeEach(() => resetChatTokenMemory());

test('the switch is off by default and for any unknown value: only the direct call, same events as before', async () => {
  assert.equal(chatEngineMode(), 'off');
  const before = await run(world(), env);
  for (const value of ['', '0', '1', 'on', 'true', 'engine']) {
    assert.equal(chatEngineMode({ DUA_CHAT_ENGINE: value }), 'off', value);
    const w = world();
    const { events } = await run(w, { ...env, DUA_CHAT_ENGINE: value });
    assert.deepEqual(w.order(), ['gemini'], value);
    assert.deepEqual(events, before.events, value);
  }
  assert.equal(chatEngineMode({ DUA_CHAT_ENGINE: ' FIRST ' }), 'first');
  assert.equal(chatEngineMode({ DUA_CHAT_ENGINE: 'after_limit' }), 'after_limit');
});

test('first: the engine answers with the owner token, Gemini is not called, thinking stays hidden outside Reasoning', async () => {
  const w = world();
  const { events, text } = await run(w, first, body({ memory: '- likes tea', personality: 'Short.', context: { id: OWNER, summary: 'Earlier talk' }, messages: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }, { role: 'user', text: 'c' }] }));
  assert.deepEqual(w.order(), ['engine']);
  assert.equal(text, 'engine reply');
  assert.equal(events.some(event => event.type === 'thinking'), false);
  assert.deepEqual(events.at(-1), { type: 'done', truncated: false, usage: USAGE });
  const call = w.engineCall();
  assert.equal(call.init.headers.Authorization, 'Bearer owner-token');
  assert.deepEqual(call.body, {
    model: 'Dua', stream: true, mode: 'auto', messages: [{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }, { role: 'user', text: 'c' }],
    useMemory: false, personality: 'Short.', memory: '- likes tea', context: { summary: 'Earlier talk' }, replyUsage: true,
  });
});

test('first with Reasoning: the mode is passed on and thinking is shown', async () => {
  const w = world();
  const { events } = await run(w, first, body({ mode: 'reasoning' }));
  assert.equal(w.engineCall().body.mode, 'reasoning');
  assert.deepEqual(events.filter(event => event.type === 'thinking'), [{ type: 'thinking', delta: 'hmm' }]);
});

test('web search: engine sources arrive after the text with one footer, in the same shape as the direct call', async () => {
  const url = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc';
  const engine = () => sseResponse([
    sse({ type: 'text', delta: 'Rain today.' }),
    sse({ type: 'sources', sources: [{ id: 1, title: 'weather.com', url, domain: 'weather.com' }], queries: ['rain today'], citations: [{ start: 0, end: 11, sourceIds: [1], text: 'Rain today.' }] }),
    sse({ type: 'text', delta: '\n\nSources:\n[1] weather.com\n' + url }),
    sse({ type: 'done', usage: USAGE }),
  ]);
  const gemini = () => sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Rain today.' }] }, finishReason: 'STOP', groundingMetadata: {
    webSearchQueries: ['rain today'], groundingChunks: [{ web: { uri: url, title: 'weather.com' } }],
    groundingSupports: [{ segment: { startIndex: 0, endIndex: 11, text: 'Rain today.' }, groundingChunkIndices: [0] }] } }],
  usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 20, thoughtsTokenCount: 7 } })]);
  const viaEngine = world({ engine });
  const answered = await run(viaEngine, first, body({ web: 'search' }));
  assert.equal(viaEngine.engineCall().body.web, true);
  assert.deepEqual(answered.events, (await run(world({ gemini }), env, body({ web: 'search' }))).events);
});

test('turns the engine cannot answer the same way stay on the direct call, in both modes', async () => {
  const turns = {
    'inline file': body({ attachments: [{ name: 'a.txt', mimeType: 'text/plain', data: b64('hi') }] }),
    'run code': body({ code: true }),
  };
  for (const [name, data] of Object.entries(turns)) {
    const w = world();
    assert.equal((await run(w, first, data)).text, 'direct reply', name);
    assert.deepEqual(w.order(), ['gemini'], name);
    const limited = world({ gemini: dailyLimit });
    const { events } = await run(limited, afterLimit, data);
    assert.deepEqual(limited.order(), ['gemini'], name);
    assert.equal(events.at(-1).code, CHAT_TOKEN_LIMIT_CODE, name);
  }
  const json = world({ gemini: () => Response.json({ candidates: [{ content: { parts: [{ text: 'json' }] }, finishReason: 'STOP' }] }) });
  assert.equal((await handleChat(chatRequest(body({ stream: false })), { env: first, fetcher: json.fetcher, auth })).status, 200);
  assert.deepEqual(json.order(), ['gemini']);
  const base = { provider: { type: 'gemini' }, data: body(), messages: body().messages };
  assert.ok(engineChatBody(base));
  for (const [name, change] of Object.entries({
    'other provider': { provider: { type: 'responses' } }, 'stored file': { turnParts: new Map([[0, [{ text: 'file' }]]]) },
    'read link': { webContext: 'page text' }, 'brave search': { search: { brave: true } }, 'x search': { data: body({ xSearch: true }) },
    'style over the engine limit': { data: body({ personality: 'x'.repeat(1001) }) }, 'memory over the engine limit': { data: body({ memory: 'x'.repeat(8193) }) },
  })) assert.equal(engineChatBody({ ...base, ...change }), null, name);
});

test('first: an engine failure before any text falls back to the direct call, with no error shown and no private text logged', async () => {
  const failures = {
    down: () => { throw new TypeError('fetch failed'); },
    'http 503': () => Response.json({ error: 'secret detail' }, { status: 503 }),
    'http 403': () => Response.json({ error: 'secret detail' }, { status: 403 }),
    'not a stream': () => Response.json({ text: 'x' }),
    'error event': () => sseResponse([': heartbeat\n\n', sse({ type: 'error', message: 'secret detail', status: 429, code: 'rate_limited' })]),
    'no search there': () => sseResponse([sse({ type: 'notice', message: 'Web search is not available' }), sse({ type: 'text', delta: 'guess' }), sse({ type: 'done' })]),
    'empty stream': () => sseResponse([': heartbeat\n\n']),
  };
  for (const [name, engine] of Object.entries(failures)) {
    const w = world({ engine });
    const { events, text, logs } = await run(w, first);
    assert.deepEqual(w.order(), ['engine', 'gemini'], name);
    assert.equal(text, 'direct reply', name);
    assert.equal(events.some(event => event.type === 'error'), false, name);
    assert.equal(logs.filter(line => line.startsWith('[chat-engine] fallback ')).length, 1, name);
    assert.doesNotMatch(logs.join('\n'), /secret detail|owner-token|hello/, name);
  }
});

test('first: an engine that only sends heartbeats is dropped after the first-event limit', async () => {
  const saved = engineChatTiming.firstEventMs;
  engineChatTiming.firstEventMs = 40;
  try {
    const engine = init => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        init.signal.addEventListener('abort', () => controller.error(init.signal.reason));
      },
    }), { headers: { 'content-type': 'text/event-stream' } });
    const w = world({ engine });
    assert.equal((await run(w, first)).text, 'direct reply');
    assert.deepEqual(w.order(), ['engine', 'gemini']);
  } finally { engineChatTiming.firstEventMs = saved; }
});

test('first: once text was shown a failure ends the reply; the direct call never writes a second answer', async () => {
  for (const tail of [[], [sse({ type: 'error', message: 'x', status: 502 })]]) {
    const w = world({ engine: () => sseResponse([sse({ type: 'text', delta: 'half' }), ...tail]) });
    const { events, text } = await run(w, first);
    assert.deepEqual(w.order(), ['engine']);
    assert.equal(text, 'half');
    assert.equal(events.at(-1).type, 'error');
    assert.match(events.at(-1).message, /Partial reply kept/);
  }
});

test('first: a stop while waiting for the engine does not start the direct call', async () => {
  const stop = new AbortController();
  const w = world({ engine: init => new Promise((resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
    stop.abort();
  }) });
  await run(w, first, body(), { signal: stop.signal });
  assert.deepEqual(w.order(), ['engine']);
});

test('after_limit: Gemini first; the engine answers only after the daily Google limit', async () => {
  const free = world();
  assert.equal((await run(free, afterLimit)).text, 'direct reply');
  assert.deepEqual(free.order(), ['gemini']);
  const used = world({ gemini: dailyLimit });
  const { events, text } = await run(used, afterLimit);
  assert.deepEqual(used.order(), ['gemini', 'engine']);
  assert.equal(text, 'engine reply');
  assert.equal(events.some(event => event.type === 'error'), false);
  // A per-minute limit or an outage is not the daily limit: no paid call.
  for (const gemini of [geminiQuota('GenerateRequestsPerMinutePerProjectPerModel-FreeTier'), () => new Response('{}', { status: 503 })]) {
    const w = world({ gemini });
    assert.equal((await run(w, afterLimit)).events.at(-1).type, 'error');
    assert.deepEqual(w.order(), ['gemini']);
  }
});

test('after_limit: when the engine fails too, the daily-limit message is shown', async () => {
  const w = world({ gemini: dailyLimit, engine: () => new Response(null, { status: 503 }) });
  const { events } = await run(w, afterLimit);
  assert.deepEqual(w.order(), ['gemini', 'engine']);
  assert.equal(events.at(-1).code, CHAT_TOKEN_LIMIT_CODE);
  assert.equal(events.at(-1).retryable, false);
});

test('daily token limit: an engine reply is added once, and at the limit neither path is called', async () => {
  const limitEnv = { ...first, SUPABASE_URL: 'https://project.supabase.co', SUPABASE_ANON_KEY: 'public-key', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake', DUA_CHAT_DAILY_TOKEN_LIMIT: '1000' };
  const added = [];
  const extra = today => (href, call) => {
    if (href.endsWith('/rpc/dua_chat_tokens_today')) return Response.json(today);
    if (href.endsWith('/rpc/dua_add_chat_tokens')) { added.push(call.body.tokens); return Response.json(today + call.body.tokens); }
    return null;
  };
  await run(world({ extra: extra(0) }), limitEnv);
  assert.deepEqual(added, [527]);
  const full = world({ extra: extra(1000) });
  const { events } = await run(full, limitEnv);
  assert.equal(events.at(-1).code, CHAT_TOKEN_LIMIT_CODE);
  assert.deepEqual(full.order(), ['other']);
});

test('metrics line says which path answered and with which model', async () => {
  const line = async (engine) => {
    const lines = [];
    const w = world({ engine });
    const request = chatRequest(body());
    const warn = console.warn;
    console.warn = () => {};
    try { await (await withChatMetrics(request, () => handleChat(request, { env: first, fetcher: w.fetcher, auth }), { env: first, writer: text => lines.push(JSON.parse(text)) })).text(); }
    finally { console.warn = warn; }
    return lines[0];
  };
  const answered = await line(engineOk);
  assert.equal(answered.chatEngine, 'engine');
  assert.equal(answered.model, 'gemini-engine-model');
  assert.equal(answered.totalTokens, 527);
  const failed = await line(() => new Response(null, { status: 500 }));
  assert.equal(failed.chatEngine, 'fallback');
  assert.equal(failed.model, 'gemini-3.8-flash');
});

// ---------------------------------------------------------------- a saved conversation, through the real service
const CONV = '44444444-4444-4444-8444-444444444444';
const RUN = '55555555-5555-4555-8555-555555555555';
function saved(agents = []) {
  const messages = [];
  const engineBodies = [];
  const rows = { dua_conversations: [{ id: CONV, owner_id: UID, agent_id: 'dua-ai', kind: 'chat', title: 'Dua AI' }], dua_agents: agents };
  const fetcher = router([
    [url => isEngine(url), (url, init) => { engineBodies.push(JSON.parse(init.body)); return engineOk(); }],
    [url => url.includes(':streamGenerateContent'), () => geminiOk()],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_messages`), (url, init) => {
      if ((init.method || 'GET') !== 'POST') return Response.json([]);
      const row = { id: crypto.randomUUID(), created_at: '2026-12-27T00:00:00Z', ...JSON.parse(init.body) };
      messages.push(row);
      return Response.json([row], { status: 201 });
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/`), url => Response.json(rows[new URL(url).pathname.split('/').pop()] || [])],
  ]);
  const send = text => handleService(new Request('https://dua.test/api/chat', {
    method: 'POST', headers: { authorization: 'Bearer user-token', 'content-type': 'application/json', 'x-dua-native': '1' },
    body: JSON.stringify({ model: 'Dua', stream: true, conversation_id: CONV, runId: RUN, messages: [{ role: 'user', text }] }),
  }), { env: { ...filesEnv, DUA_CHAT_ENGINE: 'first', DISABLE_MEMORY_EXTRACTION: '1', DISABLE_ARTIFACT_AUTOSAVE: '1' }, fetcher });
  return { messages, engineBodies, send };
}

test('a saved chat: dua-api alone saves both turns once, with the engine model; the label stays Normal', async () => {
  const db = saved();
  const events = await readEvents(await db.send('hello'));
  assert.deepEqual(events.slice(-2).map(event => event.type), ['answered_by', 'done']);
  assert.equal(events.at(-2).kind, 'normal');
  assert.deepEqual(db.messages.map(row => row.role), ['user', 'assistant']);
  assert.equal(db.messages[1].content, 'engine reply');
  assert.equal(db.messages[1].model, 'gemini-engine-model');
  const [sent] = db.engineBodies;
  assert.equal(sent.stopConversationId, CONV);
  assert.equal(sent.runId, RUN);
  assert.equal(sent.useMemory, false);
  for (const field of ['conversation_id', 'conversationId', 'projectId', 'persistence']) assert.equal(field in sent, false, field);
});

test('an @mentioned own agent stays on the direct call', async () => {
  const db = saved([{ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: 'You review code.' }]);
  const events = await readEvents(await db.send('@CodeHelper check this'));
  assert.equal(events.find(event => event.type === 'text').delta, 'direct reply');
  assert.deepEqual(db.engineBodies, []);
});
