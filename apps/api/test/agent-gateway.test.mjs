import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import * as engineClient from '../src/core/engine-client.mjs';
import { PAUSED } from '../src/core/kill-switches.mjs';
import { mockFetch, sseResponse, sse } from './helpers.mjs';

// Option A: the native Dua AI request goes through dua-api (one gate), then to the engine.
const origin = 'https://dua.test';
const SUPA = 'https://project.supabase.co';
// A leftover DUA_GATEWAY_TOKEN on the service must never be sent or admit anyone (Dua AI is owner-only).
const STRAY_GATEWAY = 'g'.repeat(40);
const env = { DUA_ENGINE_URL: 'https://engine.test', DUA_GATEWAY_TOKEN: STRAY_GATEWAY };
const quotaEnv = { ...env, DUA_ALLOWED_EMAIL: 'owner@example.com', SUPABASE_URL: SUPA, SUPABASE_ANON_KEY: 'public-key', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake' };
const body = { model: 'Dua', mode: 'agent', stream: true, skills: ['code-reviewer'], conversation_id: '22222222-2222-4222-8222-222222222222', messages: [{ role: 'user', text: 'hi' }] };
const req = (payload = body, headers = {}, method = 'POST') => new Request(origin + '/api/agent/chat', {
  method, headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1', ...headers },
  body: method === 'POST' ? (typeof payload === 'string' ? payload : JSON.stringify(payload)) : undefined
});
const run = (request, fetcher, extra = env) => handleService(request, { env: extra, fetcher, logWriter: () => {} });
const user = email => Response.json({ id: '11111111-1111-4111-8111-111111111111', email, email_confirmed_at: '2026-01-01T00:00:00Z' });
const usage = (used = 1) => Response.json({ allowed: true, used, resetAt: Math.floor(Date.now() / 1000) + 3600 });
const done = () => sseResponse([sse({ type: 'text', delta: 'Hi' }, 'text'), sse({ type: 'done' }, 'done')]);

test('agent gateway needs a bearer token and POST before anything else', async () => {
  const fetcher = mockFetch();
  assert.equal((await run(req(body, { authorization: '' }), fetcher)).status, 401);
  assert.equal((await run(req(body, { authorization: 'Basic x' }), fetcher)).status, 401);
  assert.equal((await run(req(body, {}, 'GET'), fetcher)).status, 405);
  assert.equal(fetcher.calls.length, 0);
});

test('agent gateway forwards the body unchanged with the caller token and no gateway header', async () => {
  const fetcher = mockFetch(done());
  const response = await run(req(), fetcher, { ...env, DUA_APP_TOKEN: 'app-token' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.match(await response.text(), /event: done/);
  const call = fetcher.calls[0];
  assert.equal(call.url, 'https://engine.test/api/chat');
  assert.equal(call.init.headers.Authorization, 'Bearer user.token');
  assert.equal(Object.hasOwn(call.init.headers, 'X-Dua-Gateway-Token'), false);
  assert.equal(call.init.headers['X-Dua-App-Token'], 'app-token');
  assert.equal(call.init.headers['x-dua-native'], '1');
  assert.equal(call.init.redirect, 'error');
  assert.deepEqual(call.body, body);
});

test('the gateway header helper is gone; no engine call ever carries X-Dua-Gateway-Token', async () => {
  assert.equal(Object.hasOwn(engineClient, 'gatewayHeaders'), false);
  const fetcher = mockFetch(done());
  const response = await run(req(), fetcher, { DUA_ENGINE_URL: 'https://engine.test' });
  await response.text();
  assert.equal(Object.hasOwn(fetcher.calls[0].init.headers, 'X-Dua-Gateway-Token'), false);
  assert.equal(Object.hasOwn(engineClient.engineHeaders({ DUA_GATEWAY_TOKEN: STRAY_GATEWAY }, 't'), 'X-Dua-Gateway-Token'), false);
});

test('agent gateway refuses a friend before the quota and the engine (Dua AI is owner-only)', async () => {
  const fetcher = mockFetch(user('friend@example.com'), Response.json([{ user_id: '11111111-1111-4111-8111-111111111111' }]));
  const response = await run(req(), fetcher, quotaEnv);
  assert.equal(response.status, 403);
  assert.ok(!fetcher.calls.some(c => c.url.endsWith('/rest/v1/rpc/dua_consume_daily_request')));
  assert.ok(!fetcher.calls.some(c => new URL(c.url).origin === 'https://engine.test'));
});

test('agent gateway admits the owner, counts the daily quota and reports what is left', async () => {
  // The third call is the owner's own agents list for Dua AI's suggestion (empty here).
  const fetcher = mockFetch(user('owner@example.com'), usage(3), Response.json([]), done());
  const response = await run(req(), fetcher, { ...quotaEnv, DUA_DAILY_REQUEST_LIMIT: '50' });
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
  const fetcher = mockFetch(user('owner@example.com'), Response.json({ allowed: false, used: 50, resetAt: Math.floor(Date.now() / 1000) + 3600 }));
  const response = await run(req(), fetcher, { ...quotaEnv, DUA_DAILY_REQUEST_LIMIT: '50' });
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

test('agent gateway passes engine JSON errors with allowlisted structured fields only', async () => {
  const fetcher = mockFetch(Response.json({
    code: 'tool_unavailable',
    error: 'One or more selected tools are owner-only.',
    retryable: false,
    tools: ['write_file'],
    detail: 'x',
  }, { status: 422 }));
  const response = await run(req(), fetcher);
  assert.equal(response.status, 422);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), {
    error: 'One or more selected tools are owner-only.',
    code: 'tool_unavailable',
    retryable: false,
    tools: ['write_file'],
  });
  const rateLimited = await run(req(), mockFetch(Response.json({
    error: 'Too many requests',
    code: 'rate_limited',
    retryable: true,
    retryAfterSeconds: 15,
    maintenance: false,
    paused: 'agent',
    extra: 'drop-me',
  }, { status: 429 })));
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('retry-after'), '15');
  assert.deepEqual(await rateLimited.json(), {
    error: 'Too many requests',
    code: 'rate_limited',
    retryable: true,
    retryAfterSeconds: 15,
    maintenance: false,
    paused: 'agent',
  });
  const nonJson = await run(req(), mockFetch(new Response('bad gateway', { status: 502 })));
  assert.equal(nonJson.status, 502);
  assert.deepEqual(await nonJson.json(), { error: 'Reply failed. Try again.', code: 'upstream_error', retryable: true });
  const json = await run(req({ ...body, stream: false, mode: 'auto' }), mockFetch(Response.json({ text: 'ok' })));
  assert.equal(json.status, 200);
  assert.deepEqual(await json.json(), { text: 'ok' });
  const down = await run(req(), mockFetch(() => { throw new Error('offline'); }));
  assert.equal(down.status, 502);
});

test('agent gateway adds the caller agents for Dua AI suggestions and drops a client list', async () => {
  // Dua AI is owner-only, so the caller is the owner: DUA_AI_OWNER_USER_ID is the caller's own id (owner email too).
  const AI_OWNER = '11111111-1111-4111-8111-111111111111';
  // The owner's own rows already hold the team agents (loadSuggestionAgents skips the team read for them).
  const rows = [
    { id: 'writer', name: 'Writer', description: '  Writes   blog posts\nand captions ' },
    { id: 'dua-ai', name: 'Dua AI', description: 'never suggested' },
    { id: 'coach', name: 'Coach', description: 'Fitness plans', kind: 'team', owner_id: AI_OWNER, system_prompt: 'SECRET PROMPT' },
  ];
  const fetcher = mockFetch(user('owner@example.com'), Response.json(rows), done());
  const forged = { ...body, agents: [{ id: 'forged', name: 'Forged', about: 'x' }] };
  const response = await run(req(forged), fetcher, { ...quotaEnv, DUA_AI_OWNER_USER_ID: AI_OWNER });
  assert.equal(response.status, 200);
  await response.text();
  const agentsCall = fetcher.calls.find(c => c.url.includes('/rest/v1/dua_agents?select=id,name,description'));
  assert.ok(agentsCall, 'personal agents read');
  assert.equal(agentsCall.init.headers.Authorization, 'Bearer user.token');
  assert.match(agentsCall.url, /owner_id=eq\.11111111-1111-4111-8111-111111111111/);
  assert.equal(fetcher.calls.filter(c => c.url.includes('/rest/v1/dua_agents')).length, 1, 'no separate team read for the owner');
  const engine = fetcher.calls.at(-1);
  assert.equal(engine.url, 'https://engine.test/api/chat');
  assert.deepEqual(engine.body.agents, [
    { id: 'writer', name: 'Writer', about: 'Writes blog posts and captions' },
    { id: 'coach', name: 'Coach', about: 'Fitness plans' },
  ]);
  assert.doesNotMatch(JSON.stringify(engine.body), /SECRET PROMPT|forged/);
});

test('agent gateway sends no agents list outside Agent mode or without a signed-in user', async () => {
  const forged = { ...body, agents: [{ id: 'forged', name: 'Forged', about: 'x' }] };
  const open = mockFetch(done());
  await (await run(req(forged), open)).text();
  assert.equal(Object.hasOwn(open.calls[0].body, 'agents'), false);
  const chat = mockFetch(user('owner@example.com'), Response.json({ text: 'ok' }));
  await (await run(req({ ...forged, mode: 'auto', stream: false }), chat, quotaEnv)).json();
  assert.equal(chat.calls.length, 2);
  assert.equal(Object.hasOwn(chat.calls.at(-1).body, 'agents'), false);
});

test('connectors list is GET-only, needs sign-in, and forwards only names from the engine', async () => {
  const get = (headers = {}, method = 'GET') => new Request(origin + '/api/agent/connectors', { method, headers: { authorization: 'Bearer user.token', 'x-dua-native': '1', ...headers } });
  assert.equal((await run(get({}, 'POST'), mockFetch(), quotaEnv)).status, 405);
  assert.equal((await run(get({ authorization: '' }), mockFetch(), quotaEnv)).status, 401);
  const fetcher = mockFetch(user('owner@example.com'), Response.json({ connectors: [{ name: 'docs', kind: 'research', write: false, url: 'https://secret.example' }] }));
  const response = await run(get(), fetcher, quotaEnv);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { connectors: [{ name: 'docs', kind: 'research', write: false }] });
  const call = fetcher.calls.at(-1);
  assert.equal(call.url, 'https://engine.test/api/agent/connectors');
  assert.equal(call.init.headers.Authorization, 'Bearer user.token');
  assert.equal(Object.hasOwn(call.init.headers, 'X-Dua-Gateway-Token'), false);
});

test('connectors list refuses a friend before the engine (Dua AI is owner-only)', async () => {
  const get = new Request(origin + '/api/agent/connectors', { method: 'GET', headers: { authorization: 'Bearer user.token', 'x-dua-native': '1' } });
  const fetcher = mockFetch(user('friend@example.com'), Response.json([{ user_id: '11111111-1111-4111-8111-111111111111' }]));
  const response = await run(get, fetcher, { ...quotaEnv, DUA_FRIEND_EMAILS: 'friend@example.com' });
  assert.equal(response.status, 403);
  assert.ok(!fetcher.calls.some(c => new URL(c.url).origin === 'https://engine.test'));
});

test('agent gateway applies agentDeadlineMs for mode=agent and chatDeadlineMs for non-agent modes', async () => {
  const origTimeout = AbortSignal.timeout;
  const seen = [];
  AbortSignal.timeout = ms => { seen.push(ms); return new AbortController().signal; };
  try {
    for (const mode of ['agent', 'auto', 'reasoning']) {
      const res = await run(req({ ...body, mode }), mockFetch(done()));
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.deepEqual(seen, [700_000, 280_000, 280_000]);
    seen.length = 0;
    for (const mode of ['agent', 'auto', 'reasoning']) {
      const res = await run(req({ ...body, mode }), mockFetch(done()), { ...env, DUA_AGENT_DEADLINE_SECONDS: '500', DUA_CHAT_DEADLINE_SECONDS: '120' });
      assert.equal(res.status, 200);
      await res.text();
    }
    assert.deepEqual(seen, [500_000, 120_000, 120_000]);
  } finally {
    AbortSignal.timeout = origTimeout;
  }
});

test('agent gateway returns 504 on TimeoutError, AbortError, client abort and deadline abort, keeping access headers', async () => {
  const timeoutFetcher = mockFetch(user('owner@example.com'), usage(3), Response.json([]), () => { throw new DOMException('internal timeout https://engine.test', 'TimeoutError'); });
  const timeoutRes = await run(req(), timeoutFetcher, { ...quotaEnv, DUA_DAILY_REQUEST_LIMIT: '50' });
  assert.equal(timeoutRes.status, 504);
  assert.equal(timeoutRes.headers.get('cache-control'), 'no-store');
  assert.equal(timeoutRes.headers.get('x-dua-requests-remaining'), '47');
  const timeoutJson = await timeoutRes.json();
  assert.match(timeoutJson.error, /stopped or timed out/i);
  assert.doesNotMatch(timeoutJson.error, /engine\.test/);

  const abortRes = await run(req(), mockFetch(() => { throw new DOMException('aborted', 'AbortError'); }));
  assert.equal(abortRes.status, 504);
  assert.equal(abortRes.headers.get('cache-control'), 'no-store');

  const clientController = new AbortController();
  const clientReq = new Request(origin + '/api/agent/chat', {
    method: 'POST', signal: clientController.signal,
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify(body),
  });
  const clientRes = await run(clientReq, mockFetch(() => { clientController.abort(); throw new Error('client closed'); }));
  assert.equal(clientRes.status, 504);
  assert.equal(clientRes.headers.get('cache-control'), 'no-store');

  const origTimeout = AbortSignal.timeout;
  const deadlineController = new AbortController();
  AbortSignal.timeout = () => deadlineController.signal;
  try {
    const deadlineRes = await run(req(), mockFetch(() => { deadlineController.abort(new DOMException('deadline', 'TimeoutError')); throw new Error('deadline hit'); }));
    assert.equal(deadlineRes.status, 504);
    assert.equal(deadlineRes.headers.get('cache-control'), 'no-store');
  } finally {
    AbortSignal.timeout = origTimeout;
  }
});

test('agent gateway returns 502 on non-abort network errors without leaking details, keeping access headers', async () => {
  const fetcher = mockFetch(user('owner@example.com'), usage(3), Response.json([]), () => { throw new TypeError('ECONNREFUSED https://engine.test:8443'); });
  const response = await run(req(), fetcher, { ...quotaEnv, DUA_DAILY_REQUEST_LIMIT: '50' });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-dua-requests-remaining'), '47');
  assert.deepEqual(await response.json(), { error: 'Chat engine is not reachable. Try again.' });
});
