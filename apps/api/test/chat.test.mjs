import test from 'node:test';
import assert from 'node:assert/strict';
import { handleChat, providerConfiguration, relayStream, validateChat } from '../src/core/providers.mjs';
import { eventStreamResponse } from '../src/core/sse.mjs';
import { handleService, chatDeadlineMs } from '../src/server/service-handler.mjs';
import { validateCloudSnapshot } from '../src/core/cloud-snapshot.mjs';
import { mockFetch, chatRequest, readEvents, sseResponse, sse, env, b64 } from './helpers.mjs';

const geminiJson = parts => Response.json({ candidates: [{ content: { parts }, finishReason: 'STOP' }] });
const body = (extra = {}) => ({ model: 'Dua', messages: [{ role: 'user', text: 'Hello' }], ...extra });

test('configuration advertises support for persisted chat renaming', async () => {
  const response = await handleChat(new Request('https://dua.test/api/config'), { env });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).history, { rename: true, pin: true, delete: false, persistReplies: false, edit: false, regenerate: false });
});
test('server chat deletion, edit, and regenerate are advertised only with owner and cloud setup', async () => {
  const configured = { ...env, DUA_ALLOWED_EMAIL: 'owner@example.com', SUPABASE_URL: 'https://project.supabase.co', SUPABASE_ANON_KEY: 'public-anon-key' };
  const response = await handleChat(new Request('https://dua.test/api/config'), { env: configured });
  const { history } = await response.json();
  assert.equal(history.delete, true);
  assert.equal(history.edit, true);
  assert.equal(history.regenerate, true);
});

test('legacy JSON path is unchanged for older apps (no stream, no mode)', async () => {
  const fetcher = mockFetch(geminiJson([{ text: 'secret plan', thought: true }, { text: 'Hi there' }]));
  const response = await handleChat(chatRequest(body({ attachments: [], memory: '' })), { env, fetcher });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), { text: 'Hi there' });
  assert.match(fetcher.calls[0].url, /:generateContent$/);
  assert.equal(fetcher.calls[0].body.generationConfig, undefined);
});

test('legacy JSON path returns thinking only when Reasoning was requested', async () => {
  const fetcher = mockFetch(geminiJson([{ text: 'plan', thought: true }, { text: 'Answer' }]));
  const response = await handleChat(chatRequest(body({ mode: 'reasoning' })), { env, fetcher });
  assert.deepEqual(await response.json(), { text: 'Answer', thinking: 'plan' });
  assert.equal(fetcher.calls[0].body.generationConfig.thinkingConfig.includeThoughts, true);
});

test('stream: Gemini thinking and text arrive as separate events, then done', async () => {
  const fetcher = mockFetch(sseResponse([
    sse({ candidates: [{ content: { parts: [{ text: 'Considering', thought: true }] } }] }),
    sse({ candidates: [{ content: { parts: [{ text: 'Hel' }] } }] }),
    sse({ candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, thoughtsTokenCount: 10 } })
  ]));
  const response = await handleChat(chatRequest(body({ stream: true, mode: 'reasoning' })), { env, fetcher });
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await readEvents(response), [
    { type: 'thinking', delta: 'Considering' }, { type: 'text', delta: 'Hel' }, { type: 'text', delta: 'lo' },
    { type: 'done', truncated: false, usage: { inputTokens: 4, outputTokens: 2, reasoningTokens: 10 } }]);
  assert.match(fetcher.calls[0].url, /:streamGenerateContent\?alt=sse$/);
});

test('stream: Auto mode hides thought deltas', async () => {
  const fetcher = mockFetch(sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'hidden', thought: true }, { text: 'Visible' }] }, finishReason: 'STOP' }] })]));
  const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env, fetcher }));
  assert.deepEqual(events.map(e => e.type), ['text', 'done']);
});

test('stream: Grok reasoning summaries via xAI Responses', async () => {
  const fetcher = mockFetch(sseResponse([
    sse({ type: 'response.created' }, 'response.created'),
    sse({ type: 'response.reasoning_summary_text.delta', delta: 'Checking primes' }, 'response.reasoning_summary_text.delta'),
    sse({ type: 'response.output_text.delta', delta: 'p = 3' }, 'response.output_text.delta'),
    sse({ type: 'response.completed', response: { usage: { input_tokens: 9, output_tokens: 30 } } }, 'response.completed')
  ]));
  const events = await readEvents(await handleChat(chatRequest(body({ model: 'Grok', stream: true, mode: 'reasoning' })), { env, fetcher }));
  assert.deepEqual(events.map(e => e.delta ?? e.type), ['Checking primes', 'p = 3', 'done']);
  assert.equal(fetcher.calls[0].url, 'https://api.x.ai/v1/responses');
  assert.deepEqual(fetcher.calls[0].body.reasoning, { effort: 'high' });
});

test('stream: Claude in Reasoning mode gets a notice and normal streaming', async () => {
  const fetcher = mockFetch(sseResponse([sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi' } }, 'content_block_delta'), sse({ type: 'message_stop' }, 'message_stop')]));
  const events = await readEvents(await handleChat(chatRequest(body({ model: 'Claude', stream: true, mode: 'reasoning' })), { env, fetcher }));
  assert.deepEqual(events.map(e => e.type), ['notice', 'text', 'done']);
  assert.match(events[0].message, /Claude has no visible thinking/);
});

test('stream: upstream that ignores stream falls back to one text event', async () => {
  const fetcher = mockFetch(Response.json({ choices: [{ message: { content: 'Whole reply' }, finish_reason: 'stop' }] }));
  const events = await readEvents(await handleChat(chatRequest(body({ model: 'Kimi', stream: true })), { env, fetcher }));
  assert.deepEqual(events, [{ type: 'text', delta: 'Whole reply' }, { type: 'done', truncated: false }]);
});

test('stream: provider failure mid-reply ends with an error event after partial text', async () => {
  const fetcher = mockFetch(sseResponse([sse({ type: 'response.output_text.delta', delta: 'Partial' }), sse({ type: 'response.failed', response: { error: { message: 'raw upstream detail' } } })]));
  const events = await readEvents(await handleChat(chatRequest(body({ model: 'ChatGPT', stream: true })), { env, fetcher }));
  assert.deepEqual(events.map(e => e.type), ['text', 'error']);
  assert.doesNotMatch(events[1].message, /raw upstream detail/);
});

test('stream: provider errors use error events while setup errors stay JSON', async () => {
  const fetcher = mockFetch(new Response('{"error":{"message":"quota"}}', { status: 429, headers: { 'retry-after': '30', 'content-type': 'application/json' } }));
  const response = await handleChat(chatRequest(body({ model: 'Grok', stream: true })), { env, fetcher });
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].status, 429);
  assert.equal(events[0].code, 'rate_limited');
  assert.equal(events[0].retryable, true);
  assert.equal(events[0].upstreamStatus, 429);
  assert.equal(events[0].retryAfterSeconds, 30);
  assert.match(events[0].message, /Grok quota limit/);
  const missing = await handleChat(chatRequest(body({ stream: true })), { env: {}, fetcher: mockFetch() });
  assert.equal(missing.status, 503);
});

test('stream: web search emits sources and keeps the Sources footer the app parses', async () => {
  const fetcher = mockFetch(
    Response.json({ web: { results: [{ title: 'Example', url: 'https://example.com/a', description: 'Snippet' }] } }),
    sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Answer [1]' }] }, finishReason: 'STOP' }] })]));
  const events = await readEvents(await handleChat(chatRequest(body({ stream: true, web: 'search' })), { env: { ...env, BRAVE_SEARCH_API_KEY: 'brave', DUA_SEARCH_PREFER_BRAVE: '1' }, fetcher }));
  assert.deepEqual(events[0], {
    type: 'sources',
    sources: [{ id: 1, title: 'Example', url: 'https://example.com/a', snippet: 'Snippet', domain: 'example.com' }],
    queries: ['Hello'],
  });
  assert.equal(events.filter(e => e.type === 'text').map(e => e.delta).join(''), 'Answer [1]\n\nSources:\n[1] Example\nhttps://example.com/a');
  assert.match(JSON.stringify(fetcher.calls[1].body), /External source material/);
});

test('Grok rejects WebP with a conversion hint even if opted in; text/code files work everywhere', async () => {
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]).toString('base64');
  const response = await handleChat(chatRequest(body({ model: 'Grok', attachments: [{ name: 'a.webp', mimeType: 'image/webp', data: webp }] })), { env: { ...env, GROK_ATTACHMENT_TYPES: 'image/webp,image/jpeg' }, fetcher: mockFetch() });
  assert.equal(response.status, 415);
  assert.match((await response.json()).error, /JPEG or PNG/);
  const fetcher = mockFetch(Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Sum is 3' }] }] }));
  const csv = await handleChat(chatRequest(body({ model: 'Grok', attachments: [{ name: 'n.csv', mimeType: 'text/csv', data: b64('a\n1\n2') }] })), { env, fetcher });
  assert.deepEqual(await csv.json(), { text: 'Sum is 3' });
  assert.match(JSON.stringify(fetcher.calls[0].body.input.at(-1)), /Attached text file \(n\.csv\)/);
});

test('request validation covers the new optional fields', () => {
  assert.equal(validateChat(body({ stream: true, mode: 'reasoning' })), null);
  assert.deepEqual(validateChat(body({ stream: 'yes' })), ['Invalid stream option.', 400]);
  assert.deepEqual(validateChat(body({ mode: 'genius' })), ['Choose Auto, Reasoning or Build mode.', 400]);
  assert.deepEqual(validateChat(body({ extra: 1 })), ['Invalid request.', 400]);
  assert.equal(validateChat(body({ messages: [{ role: 'user', text: 'a', attachmentText: 'x' }, { role: 'model', text: 'b' }, { role: 'user', text: 'c' }] })), null);
  assert.deepEqual(validateChat(body({ messages: [{ role: 'model', text: 'b', attachmentText: 'x' }, { role: 'user', text: 'c' }] })), ['Invalid messages.', 400]);
  assert.deepEqual(validateChat(body({ messages: [{ role: 'user', text: 'c', attachmentText: 'x'.repeat(65537) }] })), ['Invalid messages.', 400]);
});

test('config advertises reasoning support and Grok image types without WebP', () => {
  const providers = providerConfiguration({ ...env, GROK_ATTACHMENT_TYPES: 'image/webp,image/png' });
  const grok = providers.find(p => p.name === 'Grok');
  assert.deepEqual(grok.attachmentTypes, ['text/plain', 'image/png']);
  assert.deepEqual(providers.map(p => [p.name, p.reasoning]), [['Dua', true], ['Gemini', true], ['ChatGPT', true], ['Claude', false], ['Grok', true], ['Kimi', false]]);
  assert.equal(providers.find(p => p.name === 'Gemini').model, 'gemini-3.8-flash');
});

test('service handler applies the configurable chat deadline', async () => {
  assert.equal(chatDeadlineMs({}), 280000);
  assert.equal(chatDeadlineMs({ DUA_CHAT_DEADLINE_SECONDS: '120' }), 120000);
  assert.equal(chatDeadlineMs({ K_SERVICE: 'dua-api', DUA_CHAT_DEADLINE_SECONDS: '780' }), 780000);
  assert.equal(chatDeadlineMs({ DUA_CHAT_DEADLINE_SECONDS: '5000' }), 280000);
  const hanging = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  const started = Date.now();
  const response = await handleService(chatRequest(body({ stream: true })), { env: { ...env, DUA_CHAT_DEADLINE_SECONDS: '10' }, fetcher: hanging });
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'error');
  assert.equal(events[0].status, 504);
  assert.ok(Date.now() - started >= 9500);
});

test('cloud snapshots keep optional thinking fields and still accept old snapshots', () => {
  const chat = messages => ({ format: 'dua-cloud-snapshot', version: 1, memory: [], chats: [{ id: 'c', updatedAt: 1, model: 'Dua', draft: '', messages }] });
  const old = validateCloudSnapshot(chat([{ role: 'user', text: 'q', state: 'complete' }, { role: 'model', text: 'a', state: 'complete' }]));
  assert.deepEqual(old.chats[0].messages[1], { role: 'model', text: 'a', state: 'complete' });
  const next = validateCloudSnapshot(chat([{ role: 'model', text: 'a', state: 'complete', thinking: 't', thinkingSeconds: 12, unknown: 1 }]));
  assert.deepEqual(next.chats[0].messages[0], { role: 'model', text: 'a', state: 'complete', thinking: 't', thinkingSeconds: 12 });
  assert.throws(() => validateCloudSnapshot(chat([{ role: 'user', text: 'q', state: 'complete', thinking: 't' }])));
  assert.throws(() => validateCloudSnapshot(chat([{ role: 'model', text: 'a', state: 'complete', thinkingSeconds: -1 }])));
});

// Control-plane action `direct_reply` = POST /api/chat (API_CONTRACT.md "Dua AI tasks" action table).
test('direct_reply: POST /api/chat through the service answers directly and never creates a task', async () => {
  const fetcher = mockFetch(geminiJson([{ text: 'Hi there' }]));
  const response = await handleService(chatRequest(body()), { env, fetcher });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: 'Hi there' });
  assert.equal(fetcher.calls.length, 1);
  assert.doesNotMatch(fetcher.calls[0].url, /\/api\/tasks|dua_tasks/);
});

test('direct_reply: invalid input through the service is a 400 JSON error before any provider call', async () => {
  for (const bad of [{ model: 'Dua', messages: [] }, body({ mode: 'agent' }), body({ messages: [{ role: 'model', text: 'Last turn is not the user' }] })]) {
    const fetcher = mockFetch();
    const response = await handleService(chatRequest(bad), { env, fetcher });
    assert.equal(response.status, 400);
    assert.equal(typeof (await response.json()).error, 'string');
    assert.equal(fetcher.calls.length, 0);
  }
});

test('stream: relayStream and eventStreamResponse emit normalized code and retryable fields', async () => {
  const provider = { name: 'ChatGPT', type: 'responses' };
  const runRelay = async (response, signal) => {
    const sent = [];
    await relayStream({ provider, response, reasoning: false, signal, send: event => sent.push(event) });
    return sent;
  };

  // Empty reply -> empty_reply, retryable: true
  const emptyEvents = await runRelay(sseResponse([sse({ type: 'response.completed' })]), new AbortController().signal);
  assert.equal(emptyEvents[0].code, 'empty_reply');
  assert.equal(emptyEvents[0].retryable, true);
  assert.equal(emptyEvents[0].status, 422);

  // Mid-stream provider error -> stream_interrupted, retryable: true
  const midEvents = await runRelay(sseResponse([
    sse({ type: 'response.output_text.delta', delta: 'Partial' }),
    sse({ type: 'response.failed', response: { error: { message: 'secret' } } }),
  ]), new AbortController().signal);
  assert.equal(midEvents.at(-1).code, 'stream_interrupted');
  assert.equal(midEvents.at(-1).retryable, true);
  assert.equal(midEvents.at(-1).status, 502);

  // Timeout -> timeout, retryable: true
  const timeoutCtrl = new AbortController();
  const timeoutReason = new DOMException('Timed out', 'TimeoutError');
  const timeoutStream = new ReadableStream({
    pull() {
      timeoutCtrl.abort(timeoutReason);
      throw timeoutReason;
    },
  });
  const timeoutEvents = await runRelay(new Response(timeoutStream, { headers: { 'content-type': 'text/event-stream' } }), timeoutCtrl.signal);
  assert.equal(timeoutEvents[0].code, 'timeout');
  assert.equal(timeoutEvents[0].retryable, true);
  assert.equal(timeoutEvents[0].status, 504);

  // Client abort -> aborted, retryable: false
  const abortCtrl = new AbortController();
  const abortReason = new DOMException('Aborted', 'AbortError');
  const abortStream = new ReadableStream({
    pull() {
      abortCtrl.abort(abortReason);
      throw abortReason;
    },
  });
  const abortEvents = await runRelay(new Response(abortStream, { headers: { 'content-type': 'text/event-stream' } }), abortCtrl.signal);
  assert.equal(abortEvents[0].code, 'aborted');
  assert.equal(abortEvents[0].retryable, false);
  assert.equal(abortEvents[0].status, 504);

  // Reply too long -> reply_too_long, retryable: false
  const huge = 'x'.repeat(200001);
  const longEvents = await runRelay(Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: huge }] }] }), new AbortController().signal);
  assert.equal(longEvents[0].code, 'reply_too_long');
  assert.equal(longEvents[0].retryable, false);
  assert.equal(longEvents[0].status, 422);

  // Unexpected throw inside eventStreamResponse -> stream_interrupted, retryable: true
  const unexpectedRes = eventStreamResponse(async () => { throw new Error('boom'); }, { heartbeatMs: 60000 });
  const unexpectedEvents = await readEvents(unexpectedRes);
  assert.equal(unexpectedEvents[0].type, 'error');
  assert.equal(unexpectedEvents[0].code, 'stream_interrupted');
  assert.equal(unexpectedEvents[0].retryable, true);
  assert.equal(unexpectedEvents[0].status, 502);
});
