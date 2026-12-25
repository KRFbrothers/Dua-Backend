import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { noteChatMetrics, withChatMetrics, chatMetricsEnabled } from '../src/core/chat-metrics.mjs';
import { mockFetch, chatRequest, sseResponse, sse, env } from './helpers.mjs';

// Phase 0 (Dual Provider Path): one timing + token line per chat, the reply itself unchanged.
const SECRET_TEXT = 'private question text';
const REPLY_TEXT = 'private reply text';
const body = (extra = {}) => ({ model: 'Dua', messages: [{ role: 'user', text: SECRET_TEXT }], ...extra });
const capture = () => {
  const lines = [];
  return { lines, metricsWriter: line => lines.push(line), records: () => lines.map(line => JSON.parse(line)) };
};
const ALLOWED = ['source', 'event', 'path', 'route', 'requestId', 'provider', 'model', 'mode', 'teamRun', 'status', 'streamed', 'outcome',
  'errorCode', 'errorStatus', 'totalMs', 'firstEventMs', 'firstTextMs', 'tokenSource', 'inputTokens', 'outputTokens', 'reasoningTokens',
  'totalTokens', 'modelCalls', 'agents', 'usageComplete', 'engineModels'];
const assertSafe = (lines, secrets) => {
  for (const line of lines) {
    for (const secret of secrets) assert.ok(!line.includes(secret), `metrics line must not contain ${secret}`);
    const record = JSON.parse(line);
    assert.ok(Object.keys(record).every(key => ALLOWED.includes(key)), `unexpected key in ${line}`);
    assert.ok(Number.isInteger(record.totalMs) && record.totalMs >= 0);
  }
};
const geminiStream = () => sseResponse([
  sse({ candidates: [{ content: { parts: [{ text: 'private ' }] } }] }),
  sse({ candidates: [{ content: { parts: [{ text: 'reply text' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 5 } }),
], { delayMs: 5 });

test('Node /api/chat stream: one metrics line with provider, model, first text time and tokens; reply bytes unchanged', async () => {
  const plain = await (await handleService(chatRequest(body({ stream: true })), { env: { ...env, DUA_CHAT_METRICS: '0' }, fetcher: mockFetch(geminiStream()) })).text();
  const { lines, metricsWriter, records } = capture();
  const response = await handleService(chatRequest(body({ stream: true })), { env, fetcher: mockFetch(geminiStream()), metricsWriter });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.ok(response.headers.get('x-request-id'));
  const text = await response.text();
  assert.equal(text, plain, 'the measured stream is byte for byte the same reply');
  assert.equal(lines.length, 1);
  const [record] = records();
  assert.equal(record.source, 'dua-chat-metrics');
  assert.equal(record.event, 'chat.metrics');
  assert.equal(record.path, 'node');
  assert.equal(record.route, '/api/chat');
  assert.equal(record.requestId, response.headers.get('x-request-id'));
  assert.equal(record.provider, 'Dua');
  assert.equal(record.model, 'gemini-3.8-flash');
  assert.equal(record.mode, 'chat');
  assert.equal(record.status, 200);
  assert.equal(record.streamed, true);
  assert.equal(record.outcome, 'ok');
  assert.equal(record.tokenSource, 'done');
  assert.deepEqual([record.inputTokens, record.outputTokens, record.reasoningTokens, record.totalTokens], [40, 12, 5, 57]);
  assert.ok(Number.isInteger(record.firstTextMs) && record.firstTextMs <= record.totalMs);
  assertSafe(lines, [SECRET_TEXT, REPLY_TEXT, 'test-gemini-key']);
});

test('Node /api/chat JSON reply: metrics line without stream fields, body unchanged', async () => {
  const { lines, metricsWriter, records } = capture();
  const fetcher = mockFetch(Response.json({ candidates: [{ content: { parts: [{ text: REPLY_TEXT }] }, finishReason: 'STOP' }] }));
  const response = await handleService(chatRequest(body()), { env, fetcher, metricsWriter });
  assert.deepEqual(await response.json(), { text: REPLY_TEXT });
  const [record] = records();
  assert.equal(record.path, 'node');
  assert.equal(record.streamed, false);
  assert.equal(record.status, 200);
  assert.equal(record.outcome, 'ok');
  assert.equal(record.firstTextMs, undefined);
  assertSafe(lines, [SECRET_TEXT, REPLY_TEXT]);
});

test('Node /api/chat provider error: outcome error with status, no text logged', async () => {
  const { lines, metricsWriter, records } = capture();
  const fetcher = mockFetch(Response.json({ error: { message: 'quota for ' + SECRET_TEXT } }, { status: 429 }));
  const response = await handleService(chatRequest(body()), { env, fetcher, metricsWriter });
  assert.equal(response.status, 429);
  const [record] = records();
  assert.equal(record.outcome, 'error');
  assert.equal(record.status, 429);
  assertSafe(lines, [SECRET_TEXT]);
});

test('Node /api/chat stream error event: errorCode and errorStatus are recorded', async () => {
  const { lines, metricsWriter, records } = capture();
  const fetcher = mockFetch(sseResponse([sse({ candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] })]));
  const response = await handleService(chatRequest(body({ stream: true })), { env, fetcher, metricsWriter });
  assert.match(await response.text(), /event: error/);
  const [record] = records();
  assert.equal(record.outcome, 'error');
  assert.equal(record.errorCode, 'empty_reply');
  assert.equal(record.errorStatus, 422);
  assertSafe(lines, [SECRET_TEXT]);
});

const engineEnv = { DUA_ENGINE_URL: 'https://engine.test' };
const agentRequest = payload => new Request('https://dua.test/api/agent/chat', {
  method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' }, body: JSON.stringify(payload),
});

test('engine /api/agent/chat stream: engine usage event gives tokens and models; stream unchanged', async () => {
  const events = [
    sse({ type: 'progress', step: 'think', label: 'Thinking', state: 'active' }, 'progress'),
    sse({ type: 'text', delta: REPLY_TEXT }, 'text'),
    sse({ type: 'usage', requestId: 'r1', calls: 2, usageComplete: true, tokens: { input: 900, output: 80, cached_input: 0, thinking: 20, total: 1000 }, models: ['gemini-3.8-flash'] }, 'usage'),
    sse({ type: 'done' }, 'done'),
  ];
  const { lines, metricsWriter, records } = capture();
  const response = await handleService(agentRequest(body({ mode: 'agent', stream: true })), { env: engineEnv, fetcher: mockFetch(sseResponse(events, { delayMs: 2 })), metricsWriter });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), events.join(''), 'engine bytes are forwarded as they were');
  const [record] = records();
  assert.equal(record.path, 'engine');
  assert.equal(record.route, '/api/agent/chat');
  assert.equal(record.mode, 'agent');
  assert.equal(record.outcome, 'ok');
  assert.equal(record.tokenSource, 'engine_usage');
  assert.deepEqual([record.inputTokens, record.outputTokens, record.reasoningTokens, record.totalTokens, record.modelCalls], [900, 80, 20, 1000, 2]);
  assert.equal(record.usageComplete, true);
  assert.deepEqual(record.engineModels, ['gemini-3.8-flash']);
  assert.ok(record.firstEventMs <= record.firstTextMs && record.firstTextMs <= record.totalMs);
  assertSafe(lines, [SECRET_TEXT, REPLY_TEXT, 'user.token']);
});

test('engine not reachable still gets one line (status, no tokens)', async () => {
  const { metricsWriter, records } = capture();
  const fetcher = async () => { throw new TypeError('fetch failed'); };
  const response = await handleService(agentRequest(body({ mode: 'agent', stream: true })), { env: engineEnv, fetcher, metricsWriter });
  assert.equal(response.status, 502);
  const [record] = records();
  assert.equal(record.path, 'engine');
  assert.equal(record.status, 502);
  assert.equal(record.outcome, 'error');
  assert.equal(record.inputTokens, undefined);
});

test('a client that stops reading is logged as cancelled, once', async () => {
  const { metricsWriter, records } = capture();
  const slow = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(sse({ type: 'text', delta: 'a' }, 'text'))); },
  });
  const fetcher = mockFetch(new Response(slow, { headers: { 'content-type': 'text/event-stream' } }));
  const response = await handleService(agentRequest(body({ mode: 'agent', stream: true })), { env: engineEnv, fetcher, metricsWriter });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise(resolve => setImmediate(resolve));
  const rows = records();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'cancelled');
});

test('DUA_CHAT_METRICS=0 writes nothing; other routes are never measured', async () => {
  const { lines, metricsWriter } = capture();
  const fetcher = mockFetch(Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }));
  await (await handleService(chatRequest(body()), { env: { ...env, DUA_CHAT_METRICS: '0' }, fetcher, metricsWriter })).text();
  await (await handleService(new Request('https://dua.test/api/config'), { env, metricsWriter })).text();
  assert.equal(lines.length, 0);
  assert.equal(chatMetricsEnabled({}), true);
  assert.equal(chatMetricsEnabled({ DUA_CHAT_METRICS: '0' }), false);
});

test('a broken log sink or bad labels never change the reply', async () => {
  const response = await withChatMetrics(new Request('https://dua.test/api/chat', { method: 'POST' }), async () => {
    noteChatMetrics({ provider: 'has spaces and ' + SECRET_TEXT, model: 'x'.repeat(500), mode: 'agent', other: 'ignored' });
    return Response.json({ ok: true }, { status: 201 });
  }, { env: {}, writer: () => { throw new Error('sink down'); } });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { ok: true });
  const lines = [];
  await withChatMetrics(new Request('https://dua.test/api/chat', { method: 'POST' }), async () => {
    noteChatMetrics({ provider: 'has spaces and ' + SECRET_TEXT, model: 'x'.repeat(500), mode: 'agent', other: 'ignored' });
    return Response.json({ ok: true });
  }, { env: {}, writer: line => lines.push(line) });
  const record = JSON.parse(lines[0]);
  assert.equal(record.provider, undefined, 'labels that are not short ids are dropped');
  assert.equal(record.model, undefined);
  assert.equal(record.mode, 'agent');
  assert.equal(record.other, undefined);
  assert.equal(noteChatMetrics({ mode: 'chat' }), undefined, 'no-op outside a measured chat');
});
