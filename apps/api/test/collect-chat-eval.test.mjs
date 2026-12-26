// scripts/collect-chat-eval.mjs with a fake Gemini: no network, no real key, no paid call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { askNodeChat, chatBody, collect, evalEnv, totals } from '../scripts/collect-chat-eval.mjs';
import { mockFetch, sse, sseResponse } from './helpers.mjs';

const env = evalEnv({ GEMINI_API_KEY: 'test-gemini-key', GEMINI_MODEL: 'gemini-test' });
const answer = text => sseResponse([
  sse({ candidates: [{ content: { parts: [{ text }] } }] }),
  sse({ candidates: [{ content: { parts: [{ text: '.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 5, thoughtsTokenCount: 7 } }),
]);
const busy = () => Response.json({ error: { message: 'private provider detail' } }, { status: 503 });
const item = { id: 'chat-a', prompt: 'Main kahan rehta hoon?', history: [{ role: 'user', text: 'Main Jaipur mein rehta hoon.' }, { role: 'model', text: 'Theek hai.' }] };

test('only Gemini settings reach the run', () => {
  assert.deepEqual(evalEnv({ GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm', GEMINI_MAX_OUTPUT_TOKENS: '', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 's', DUA_ALLOWED_EMAIL: 'o@example.com', K_SERVICE: 'dua-api' }),
    { GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm', DUA_CHAT_METRICS: '0' });
  assert.throws(() => evalEnv({ GEMINI_MODEL: 'm' }), /GEMINI_API_KEY/);
});

test('a question goes through the real plain chat route with its earlier turns, and only to Gemini', async () => {
  const fetcher = mockFetch(answer('Jaipur'));
  const reply = await askNodeChat(item, { env, fetcher });
  assert.equal(reply.text, 'Jaipur.');
  assert.deepEqual(reply.usage, { inputTokens: 40, outputTokens: 5, reasoningTokens: 7 });
  assert.equal(fetcher.calls.length, 1);
  assert.match(fetcher.calls[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/.*gemini-test:streamGenerateContent/);
  assert.deepEqual(fetcher.calls[0].body.contents.map(turn => turn.parts[0].text), ['Main Jaipur mein rehta hoon.', 'Theek hai.', 'Main kahan rehta hoon?']);
  assert.match(fetcher.calls[0].body.systemInstruction.parts[0].text, /You are Dua/);
  assert.equal(chatBody(item).mode, 'auto');
});

test('a busy model is retried; a case that keeps failing is left out with its code only', async () => {
  const waits = [];
  const wait = async seconds => { waits.push(seconds); };
  const retried = await collect([item], { env, fetcher: mockFetch(busy(), answer('Jaipur')), wait });
  assert.equal(retried.responses.length, 1);
  assert.equal(waits.length, 1);
  const failed = await collect([item], { env, fetcher: mockFetch(busy(), busy(), busy()), wait });
  assert.deepEqual(failed.responses, []);
  assert.equal(failed.errors[0].id, 'chat-a');
  assert.doesNotMatch(JSON.stringify(failed.errors), /private provider detail/);
});

test('a refused key is not retried', async () => {
  const fetcher = mockFetch(Response.json({}, { status: 403 }));
  const result = await collect([item], { env, fetcher, wait: async () => assert.fail('no retry expected') });
  assert.equal(result.errors.length, 1);
  assert.equal(fetcher.calls.length, 1);
});

test('totals carry counts and times, never questions or answers', async () => {
  const result = await collect([item, { id: 'chat-b', prompt: 'Hi' }], { env, fetcher: mockFetch(answer('Jaipur'), answer('Hello')) });
  const summary = totals([item, item], result, 'gemini-test');
  assert.deepEqual(summary.tokens, { input: 80, output: 10, thinking: 14 });
  assert.equal(summary.answered, 2);
  assert.doesNotMatch(JSON.stringify(summary), /Jaipur|Hello/);
});

test('every committed question is accepted by the plain chat route', async () => {
  const { cases } = JSON.parse(await readFile(new URL('../../ai-engine/evals/chat-v1.json', import.meta.url), 'utf8'));
  const result = await collect(cases, { env, fetcher: mockFetch(...cases.map(() => answer('ok'))) });
  assert.deepEqual(result.errors, []);
  assert.equal(result.responses.length, cases.length);
});

const limited = quotaId => () => Response.json({ error: { message: 'private provider detail', details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId, quotaValue: '20' }] }] } }, { status: 429 });

test('a daily limit stops the run at once, names the limit and asks nothing more', async () => {
  const fetcher = mockFetch(answer('Jaipur'), limited('GenerateRequestsPerDayPerProjectPerModel-FreeTier'));
  const kept = [];
  const result = await collect([item, { id: 'chat-b', prompt: 'Hi' }, { id: 'chat-c', prompt: 'Hello' }],
    { env, fetcher, save: async response => { kept.push(response.id); }, wait: async () => assert.fail('no retry expected') });
  assert.equal(fetcher.calls.length, 2);
  assert.deepEqual(kept, ['chat-a']);
  assert.deepEqual(result.errors, [
    { id: 'chat-b', error: 'rate_limited', quota: { id: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', limit: 20 } },
    { id: 'chat-c', error: 'not_asked' }]);
});

test('a per-minute limit is waited out', async () => {
  const waits = [];
  const result = await collect([item], { env, fetcher: mockFetch(limited('GenerateRequestsPerMinutePerProjectPerModel'), answer('Jaipur')), wait: async seconds => { waits.push(seconds); } });
  assert.equal(result.responses.length, 1);
  assert.equal(waits.length, 1);
});

test('saved answers are kept and only the missing question is asked', async () => {
  const fetcher = mockFetch(answer('Hello'));
  const saved = [{ id: 'chat-a', text: 'Jaipur.', tools: [], usage: null, firstTextMs: 1, totalMs: 2 }];
  const result = await collect([item, { id: 'chat-b', prompt: 'Hi' }], { env, fetcher, saved });
  assert.equal(fetcher.calls.length, 1);
  assert.deepEqual(result.responses.map(entry => entry.id), ['chat-a', 'chat-b']);
  assert.deepEqual(result.errors, []);
});
