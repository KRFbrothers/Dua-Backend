import test from 'node:test';
import assert from 'node:assert/strict';
import { geminiUpstreamError } from '../src/core/gemini.mjs';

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
