import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { gatewayHeaders } from '../src/core/engine-client.mjs';
import { PAUSED } from '../src/core/kill-switches.mjs';
import { mockFetch, sseResponse, sse } from './helpers.mjs';

// Option A: the native Dua Work request goes through dua-api (one gate), then to the engine.
const origin = 'https://dua.test';
const SUPA = 'https://project.supabase.co';
const GATEWAY = 'g'.repeat(40);
const env = { DUA_ENGINE_URL: 'https://engine.test', DUA_GATEWAY_TOKEN: GATEWAY };
const quotaEnv = { ...env, DUA_ALLOWED_EMAIL: 'owner@example.com', SUPABASE_URL: SUPA, SUPABASE_ANON_KEY: 'public-key', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake' };
const body = { model: 'Dua', mode: 'agent', stream: true, skills: ['code-reviewer'], conversation_id: '22222222-2222-4222-8222-222222222222', messages: [{ role: 'user', text: 'hi' }] };
const req = (payload = body, headers = {}, method = 'POST') => new Request(origin + '/api/agent/chat', {
  method, headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1', ...headers },
  body: method === 'POST' ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : undefined
});
const run = (request, fetcher, extra = env) => handleService(request, { env: extra, fetcher, logWriter: () => {} });
const user = email => Response.json({ id: '11111111-1111-4111-8111-111111111111', email });
const usage = (used = 1) => Response.json({ allowed: true, used, resetAt: Math.floor(Date.now() / 1000) + 3600 });
const done = () => sseResponse([sse({ type: 'text', delta: 'Hi' }, 'text'), sse({ type: 'done' }, 'done')]);

test('agent gateway needs a bearer token and POST before anything else', async () => {
  const fetcher = mockFetch();
  assert.equal((await run(req(body, { authorization: '' }), fetcher)).status, 401);
  assert.equal((await run(req(body, { authorization: 'Basic x' }), fetcher)).status, 401);
  assert.equal((await run(req(body, {}, 'GET'), fetcher)).status, 405);
  assert.equal(fetcher.calls.length, 0);
});

test('agent gateway forwards the body unchanged with the caller token and the gateway secret', async () => {
  const fetcher = mockFetch(done());
  const response = await run(req(), fetcher, { ...env, DUA_APP_TOKEN: 'app-token' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(await response.text(), /event: done/);
  const call = fetcher.calls[0];
  assert.equal(call.url, 'https://engine.test/api/chat');
  assert.equal(call.init.headers.Authorization, 'Bearer user.token');
  assert.equal(call.init.headers['X-Dua-Gateway-Token'], GATEWAY);
  assert.equal(call.init.headers['X-Dua-App-Token'], 'app-token');
  assert.equal(call.init.headers['x-dua-native'], '1');
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(call.body, body);
});

test('agent gateway sends no gateway header when the secret is not configured', async () => {
  const fetcher = mockFetch(done());
  const response = await run(req(), fetcher, { DUA_ENGINE_URL: 'https://engine.test' });
  await response.text();
  assert.equal(Object.hasOwn(fetcher.calls[0].init.headers, 'X-Dua-Gateway-Token'), false);
  assert.deepEqual(gatewayHeaders({ DUA_GATEWAY_TOKEN: '  ' }), {});
});

test('agent gateway admits a friend, counts the daily quota and reports what is left', async () => {
  const fetcher = mockFetch(user('friend@example.com'), Response.json([{ user_id: '11111111-1111-4111-8111-111111111111' }]), usage(3), done());
  const response = await run(req(), fetcher, quotaEnv);
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(response.headers.get('x-dua-requests-remaining'), '47');
  assert.ok(fetcher.calls.some(c => c.url.endsWith('/rest/v1/rpc/dua_consume_daily_request')));
  assert.equal(fetcher.calls.at(-1).url, 'https://engine.test/api/chat');
});

test('agent gateway refuses an account outside the circle before the engine', async () => {
  const fetcher = mockFetch(user('stranger@example.com'), Response.json([]));
  const response = await run(req(), fetcher, quotaEnv);
  assert.equal(response.status, 403);
  assert.ok(!fetcher.calls.some(c => new URL(c.url).origin === 'https://engine.test'));
});

test('agent gateway returns 429 when the daily quota is used up', async () => {
  const fetcher = mockFetch(user('friend@example.com'), Response.json([{ user_id: '11111111-1111-4111-8111-111111111111' }]),
    Response.json({ allowed: false, used: 50, resetAt: Math.floor(Date.now() / 1000) + 3600 }));
  const response = await run(req(), fetcher, quotaEnv);
  assert.equal(response.status, 429);
  assert.ok(!fetcher.calls.some(c => new URL(c.url).origin === 'https://engine.test'));
});

test('agent gateway honours maintenance and the Agent kill switch before the quota', async () => {
  const fetcher = mockFetch();
  const maintenance = await run(req(), fetcher, { ...quotaEnv, DUA_MAINTENANCE: '1' });
  assert.equal(maintenance.status, 503);
  assert.equal((await maintenance.json()).maintenance, true);
  const paused = await run(req(), fetcher, { ...quotaEnv, DUA_DISABLE_AGENT: '1' });
  assert.equal(paused.status, 503);
  assert.deepEqual(await paused.json(), { error: PAUSED.agent, paused: 'agent' });
  assert.equal(fetcher.calls.length, 0);
});

test('agent gateway validates size and shape before the quota', async () => {
  const fetcher = mockFetch();
  for (const bad of ['not json', '[]', '{"messages":"x"}', '{"messages":[]}'])
    assert.equal((await run(req(bad), fetcher, quotaEnv)).status, 400);
  const many = { messages: Array.from({ length: 201 }, () => ({ role: 'user', text: 'x' })) };
  assert.equal((await run(req(many), fetcher, quotaEnv)).status, 413);
  assert.equal((await run(req(body, { 'content-length': String(6 * 1024 * 1024) }), fetcher, quotaEnv)).status, 413);
  assert.equal(fetcher.calls.length, 0);
});

test('agent gateway passes engine JSON errors with their status and only the error text', async () => {
  const fetcher = mockFetch(Response.json({ code: 'tool_unavailable', error: 'One or more selected tools are owner-only.', detail: 'x' }, { status: 422 }));
  const response = await run(req(), fetcher);
  assert.equal(response.status, 422);
  assert.deepEqual(await response.json(), { error: 'One or more selected tools are owner-only.' });
  const json = await run(req({ ...body, stream: false, mode: 'auto' }), mockFetch(Response.json({ text: 'ok' })));
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { text: 'ok' });
  const down = await run(req(), mockFetch(() => { throw new Error('offline'); }));
  assert.equal(down.status, 502);
});
