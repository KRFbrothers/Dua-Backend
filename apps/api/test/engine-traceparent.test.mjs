// W3C Trace Context on every dua-api -> dua-ai-engine request (engine-client.mjs traceHeaders).
import test from 'node:test';
import assert from 'node:assert/strict';
import { engineHeaders, mintTraceparent, resolveEngineHeaders, traceHeaders, validTraceparent, validTracestate } from '../src/core/engine-client.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { mockFetch, sse, sseResponse } from './helpers.mjs';

const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const SHAPE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/;

test('a valid incoming traceparent is passed through unchanged, with its valid tracestate', () => {
  assert.deepEqual(traceHeaders({ traceparent: VALID, tracestate: 'congo=t61rcWkgMzE, rojo=00f067aa0ba902b7' }),
    { traceparent: VALID, tracestate: 'congo=t61rcWkgMzE,rojo=00f067aa0ba902b7' });
  const headers = new Headers({ traceparent: VALID, tracestate: 'vendor@tenant=x1' });
  assert.deepEqual(traceHeaders(headers), { traceparent: VALID, tracestate: 'vendor@tenant=x1' });
  assert.deepEqual(traceHeaders({ traceparent: VALID }), { traceparent: VALID });
});

test('a missing or invalid traceparent is replaced by a freshly minted one and drops tracestate', () => {
  const invalid = [undefined, '', 'garbage', VALID.toUpperCase(), '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`, `00-4bf92f3577b34da6a3ce929d0e0e4736-${'0'.repeat(16)}-01`,
    `${VALID}-extra`, '00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01'];
  for (const value of invalid) {
    const out = traceHeaders({ traceparent: value, tracestate: 'congo=t61rcWkgMzE' });
    assert.match(out.traceparent, SHAPE, String(value));
    assert.notEqual(out.traceparent, value);
    assert.equal(Object.hasOwn(out, 'tracestate'), false, 'tracestate never travels without its own traceparent');
    assert.equal(validTraceparent(value), null, String(value));
  }
  assert.match(traceHeaders(null).traceparent, SHAPE);
  assert.notEqual(mintTraceparent(), mintTraceparent());
});

test('minting never returns an all-zero trace or parent id', () => {
  const draws = [Buffer.alloc(16), Buffer.alloc(8), Buffer.alloc(16, 0xab), Buffer.alloc(8, 0xcd)];
  assert.equal(mintTraceparent({ random: () => draws.shift() }), `00-${'ab'.repeat(16)}-${'cd'.repeat(8)}-01`);
});

test('an invalid tracestate is dropped while the valid traceparent is kept', () => {
  for (const state of ['Bad=Upper', 'a=1,a=2', 'novalue', 'k=' + 'v'.repeat(600), Array.from({ length: 33 }, (_, i) => `k${i}=v`).join(',')]) {
    assert.equal(validTracestate(state), null, state);
    assert.deepEqual(traceHeaders({ traceparent: VALID, tracestate: state }), { traceparent: VALID });
  }
});

test('engineHeaders and resolveEngineHeaders always carry a traceparent', async () => {
  assert.match(engineHeaders({}, 't').traceparent, SHAPE);
  assert.equal(engineHeaders({}, 't', { incoming: { traceparent: VALID } }).traceparent, VALID);
  const headers = await resolveEngineHeaders({}, 't', { incoming: new Headers({ traceparent: VALID, tracestate: 'a=b' }) });
  assert.equal(headers.traceparent, VALID);
  assert.equal(headers.tracestate, 'a=b');
});

const origin = 'https://dua.test';
const chat = headers => new Request(origin + '/api/web/chat', { method: 'POST', body: JSON.stringify({ model: 'Dua', mode: 'agent', messages: [{ role: 'user', text: 'hi' }] }),
  headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin', cookie: 'dua_access=fake-access; dua_refresh=fake-refresh', ...headers } });

test('the web chat route forwards the caller traceparent and tracestate to the engine', async () => {
  const fetcher = mockFetch(sseResponse([sse({ type: 'done' }, 'done')]));
  const response = await handleService(chat({ traceparent: VALID, tracestate: 'congo=t61rcWkgMzE' }), { env: { DUA_ENGINE_URL: 'https://engine.test' }, fetcher, logWriter: () => {} });
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(fetcher.calls[0].init.headers.traceparent, VALID);
  assert.equal(fetcher.calls[0].init.headers.tracestate, 'congo=t61rcWkgMzE');
});

test('the web chat route mints a traceparent when the caller sends none', async () => {
  const fetcher = mockFetch(sseResponse([sse({ type: 'done' }, 'done')]));
  const response = await handleService(chat({ tracestate: 'congo=t61rcWkgMzE' }), { env: { DUA_ENGINE_URL: 'https://engine.test' }, fetcher, logWriter: () => {} });
  await response.text();
  assert.match(fetcher.calls[0].init.headers.traceparent, SHAPE);
  assert.equal(Object.hasOwn(fetcher.calls[0].init.headers, 'tracestate'), false);
});
