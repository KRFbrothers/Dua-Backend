import test from 'node:test';
import assert from 'node:assert/strict';
import { geminiDailyReset, geminiUpstreamError } from '../src/core/gemini.mjs';
import { handleChat } from '../src/core/providers.mjs';
import { readSse } from '../src/core/sse.mjs';

test('Gemini service failures identify the actual status while bodies stay private in responses and logs', async t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const [status, hint, expectedCode, expectedRetryable] of [
    [500, /internal error/, 'upstream_error', true],
    [502, /gateway error/, 'upstream_error', true],
    [503, /unavailable/, 'upstream_error', true],
    [504, /timeout/, 'timeout', true],
    [400, /rejected the request/, 'invalid_request', false],
    [401, /authentication is not valid/, 'auth_error', false],
    [403, /access is currently unavailable/, 'auth_error', false],
    [404, /model is currently unavailable/, 'model_unavailable', false],
    [418, /request fail/, 'upstream_error', false],
  ]) {
    const response = await geminiUpstreamError(Response.json({ error: { message: 'private-provider-detail', credential: 'fake-secret', prompt: 'private-question' } }, { status }));
    assert.equal(response.status, 502, 'backend transport status stays compatible');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.code, expectedCode);
    assert.equal(body.retryable, expectedRetryable);
    assert.equal(body.upstreamStatus, status);
    assert.match(body.error, hint);
    assert.doesNotMatch(JSON.stringify(body), /private-provider-detail|fake-secret|private-question/);
  }
  const loggedLines = log.mock.calls.map(call => call.arguments);
  assert.deepEqual(loggedLines, [
    ['[dua-gemini] Upstream request failed (HTTP 500).'],
    ['[dua-gemini] Upstream request failed (HTTP 502).'],
    ['[dua-gemini] Upstream request failed (HTTP 503).'],
    ['[dua-gemini] Upstream request failed (HTTP 504).'],
    ['[dua-gemini] Upstream request failed (HTTP 400).'],
    ['[dua-gemini] Upstream request failed (HTTP 401).'],
    ['[dua-gemini] Upstream request failed (HTTP 403).'],
    ['[dua-gemini] Upstream request failed (HTTP 404).'],
    ['[dua-config] code=GEMINI_MODEL_UNAVAILABLE env=GEMINI_MODEL'],
    ['[dua-gemini] Upstream request failed (HTTP 418).'],
  ]);
});

test('quota errors retain their retry guidance and safe diagnostic status', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const response = await geminiUpstreamError(Response.json({ error: { message: 'private quota details', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '45s' }] } }, { status: 429, headers: { 'Retry-After': '30' } }));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('Retry-After'), '45');
  const body = await response.json();
  assert.equal(body.code, 'rate_limited');
  assert.equal(body.retryable, true);
  assert.equal(body.retryAfterSeconds, 45);
  assert.equal(body.upstreamStatus, 429);
  assert.match(body.error, /45 second/);
  assert.doesNotMatch(body.error, /private quota details/);
  assert.deepEqual(log.mock.calls[0].arguments, ['[dua-gemini] Upstream request failed (HTTP 429).']);
});

test('a cancelled provider error read does not report a normal upstream failure', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const stop = new AbortController();
  stop.abort(new DOMException('Stopped', 'AbortError'));
  await assert.rejects(geminiUpstreamError(Response.json({ error: {} }, { status: 503 }), stop.signal), { name: 'AbortError' });
  assert.equal(log.mock.callCount(), 0);
});

const FREE_DAY = 'GenerateRequestsPerDayPerProjectPerModel-FreeTier';
const PER_MINUTE = 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier';
const quotaError = (quotaIds, quotaValue = '20') => Response.json({ error: { message: 'private quota details', details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: quotaIds.map(quotaId => ({ quotaId, quotaValue })) },
  { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '45s' }] } }, { status: 429 });

test('a used-up daily Gemini limit says when it opens again and offers no retry', async t => {
  t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  for (const [now, when, seconds, quotaIds] of [
    ['2026-12-26T19:13:00Z', 'today at 1:30 PM', 46_020, [FREE_DAY]], // 12:43 AM IST
    ['2026-12-27T09:00:00Z', 'tomorrow at 1:30 PM', 82_800, [FREE_DAY]], // 2:30 PM IST
    ['2027-07-01T20:00:00Z', 'today at 12:30 PM', 39_600, [PER_MINUTE, FREE_DAY]], // US summer time, both limits named
  ]) {
    t.mock.timers.setTime(Date.parse(now));
    const response = await geminiUpstreamError(quotaError(quotaIds));
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('Retry-After'), String(seconds));
    const body = await response.json();
    assert.deepEqual(body, {
      error: `Google's daily limit for Gemini is used up. You can use it again ${when} (India time).`,
      code: 'token_limit', retryable: false, upstreamStatus: 429, retryAfterSeconds: seconds });
    assert.ok(body.error.length <= 160, 'the app cuts a longer message');
  }
});

test('a per-minute limit and a limit of 0 keep the normal retry', async t => {
  t.mock.method(console, 'error', () => {});
  for (const response of [quotaError([PER_MINUTE]), quotaError([FREE_DAY], '0')]) {
    const body = await (await geminiUpstreamError(response)).json();
    assert.equal(body.code, 'rate_limited');
    assert.equal(body.retryable, true);
    assert.equal(body.retryAfterSeconds, 45);
  }
});

test('the daily reset is midnight Pacific time on clock-change days too', () => {
  for (const [now, reset] of [
    ['2026-12-27T07:59:59Z', '2026-12-27T08:00:00Z'],
    ['2026-12-27T08:00:00Z', '2026-12-28T08:00:00Z'],
    ['2027-03-14T08:00:00Z', '2027-03-15T07:00:00Z'], // US clocks go forward on Mar 14, 2027
    ['2027-11-07T07:00:00Z', '2027-11-08T08:00:00Z'], // and back on Nov 7, 2027
  ]) assert.equal(geminiDailyReset(Date.parse(now)), Date.parse(reset), now);
});

test('streamed plain chat relays the used-up daily limit as one error event', async t => {
  t.mock.method(console, 'error', () => {});
  let calls = 0;
  const response = await handleChat(new Request('http://localhost/api/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'Dua', mode: 'auto', stream: true, messages: [{ role: 'user', text: 'Hi' }] }),
  }), { env: { GEMINI_API_KEY: 'fake', GEMINI_MODEL: 'gemini-test' }, fetcher: async () => { calls += 1; return quotaError([FREE_DAY]); } });
  const events = [];
  for await (const record of readSse(response.body)) events.push(JSON.parse(record.data));
  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  const { type, status, code, retryable, message } = events[0];
  assert.deepEqual({ type, status, code, retryable }, { type: 'error', status: 429, code: 'token_limit', retryable: false });
  assert.match(message, /^Google's daily limit for Gemini is used up\. You can use it again (today|tomorrow) at 1?[12]:30 PM \(India time\)\.$/);
});
