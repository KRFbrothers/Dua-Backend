// Friends part removed (owner decision 2026-12-15): only the owner email signs in. These tests pin what
// replaced the friend features: friend emails are refused, the friend routes are gone (404), teams take no
// people, a chat reply loads the owner's global memories, chat reads select no friend columns, and an owner
// multi-agent chat still uses team run when DUA_TEAM_RUN=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { handleAccount } from '../src/core/account.mjs';
import { handleChat } from '../src/core/providers.mjs';
import { CONVERSATION_COLUMNS, MESSAGE_COLUMNS } from '../src/core/conversations.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';
import { mockFetch } from './helpers.mjs';

const FRIEND = 'friend@example.com';
const CONVERSATION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const GONE_NAMES = ['kind', 'dm_user_a', 'dm_user_b', 'sender_id'];
const call = (method, path, body) => new Request('https://dua.test' + path, {
  method,
  headers: { authorization: 'Bearer user-token', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

test('a DUA_FRIEND_EMAILS address can no longer sign in or use the API', async () => {
  const env = { ...filesEnv, DUA_FRIEND_EMAILS: FRIEND };
  // Email login is refused before Supabase is contacted.
  const loginFetch = mockFetch();
  const login = await handleAccount(new Request('https://dua.test/api/account/email-login', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-dua-native': '1' },
    body: JSON.stringify({ email: FRIEND, password: 'test-password-only' }),
  }), { url: 'https://project.supabase.co', key: 'public-anon-key', allowedEmail: 'owner@example.com', friendEmails: FRIEND, fetcher: loginFetch });
  assert.equal(login.status, 403);
  assert.equal(loginFetch.calls.length, 0);
  // The session probe stays open (it says who is signed in) but grants nothing: no AI, no realtime.
  const probe = await handleService(call('GET', '/api/account/session'), { env, fetcher: router([], { email: FRIEND }) });
  assert.equal(probe.status, 200);
  const details = await probe.json();
  assert.equal(details.ai_access, false);
  assert.equal(details.realtime, undefined);
  // A friend's existing session is refused everywhere else, with no table read.
  for (const path of ['/api/conversations', '/api/memories', '/api/agents']) {
    const fetcher = router([], { email: FRIEND });
    const response = await handleService(call('GET', path), { env, fetcher });
    assert.equal(response.status, 403, path);
    assert.deepEqual(fetcher.find(SUPA + '/rest/v1/').map(c => c.url.split('?')[0]), [], path);
  }
  // The owner still signs in.
  const owner = router([[SUPA + '/rest/v1/', () => Response.json([])]]);
  assert.equal((await handleService(call('GET', '/api/conversations'), { env, fetcher: owner })).status, 200);
});

test('the friend routes are gone: invites, profiles, members and DMs answer 404', async () => {
  for (const [method, path] of [
    ['GET', '/api/invites'], ['POST', '/api/invites'], ['GET', '/api/profiles'], ['GET', '/api/members/x'],
    ['DELETE', '/api/members/x'], ['POST', '/api/conversations/dms'],
    ['GET', '/api/conversations/' + CONVERSATION_ID + '/members'],
  ]) {
    const fetcher = router([[SUPA + '/rest/v1/', () => Response.json([])]]);
    const response = await handleService(call(method, path, method === 'GET' || method === 'DELETE' ? undefined : {}), { env: filesEnv, fetcher });
    assert.equal(response.status, 404, method + ' ' + path);
  }
});

test('conversation and message reads no longer select kind, dm_user_a, dm_user_b or sender_id', async () => {
  for (const name of GONE_NAMES) {
    assert.equal(CONVERSATION_COLUMNS.split(',').includes(name), false, 'conversation ' + name);
    assert.equal(MESSAGE_COLUMNS.split(',').includes(name), false, 'message ' + name);
  }
  const fetcher = router([[SUPA + '/rest/v1/', () => Response.json([])]]);
  assert.equal((await handleService(call('GET', '/api/conversations'), { env: filesEnv, fetcher })).status, 200);
  assert.equal((await handleService(call('GET', '/api/conversations/' + CONVERSATION_ID + '/messages'), { env: filesEnv, fetcher })).status < 500, true);
  const urls = fetcher.find(SUPA + '/rest/v1/').map(c => decodeURIComponent(c.url));
  assert.ok(urls.length >= 1);
  for (const url of urls) {
    const select = (/[?&]select=([^&]*)/.exec(url)?.[1] || '').split(',');
    for (const name of GONE_NAMES) assert.equal(select.includes(name), false, name + ' in ' + url);
    assert.equal(/dm_user_|sender_id|kind=/.test(url), false, url);
  }
});

function chatFixture({ assigned, team } = {}) {
  const memoryUrls = [];
  const engineCalls = [];
  let providerCalls = 0;
  const database = [url => url.startsWith(SUPA + '/rest/v1/'), (url, init) => {
    const table = new URL(url).pathname.split('/').at(-1);
    if ((init.method || 'GET') === 'GET') {
      if (table === 'dua_conversations') return Response.json([{ id: CONVERSATION_ID, owner_id: UID, agent_id: 'dua-ai', title: 'Chat' }]);
      if (table === 'dua_conversation_agents') return Response.json(assigned.map(agent_id => ({ agent_id })));
      if (table === 'dua_agents') return Response.json([{ id: 'agent-a', name: 'Agent A', mode: 'auto', system_prompt: 'Prompt A' }]);
      if (table === 'dua_memories') memoryUrls.push(decodeURIComponent(url));
      return Response.json([]);
    }
    if (init.method === 'POST') { const row = JSON.parse(init.body); return Response.json([row], { status: 201 }); }
    return Response.json([]);
  }];
  const provider = [url => url.includes(':generateContent') || url.includes(':streamGenerateContent'), () => {
    providerCalls++;
    return Response.json({ candidates: [{ content: { parts: [{ text: 'Provider ' + providerCalls }] }, finishReason: 'STOP' }] });
  }];
  const engine = ['https://engine.test/api/team/run', async (url, init) => { engineCalls.push(JSON.parse(init.body)); return team; }];
  return { fetcher: router([engine, provider, database]), memoryUrls, engineCalls, providerCalls: () => providerCalls };
}
const chat = () => new Request('https://dua.test/api/chat', {
  method: 'POST', headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'Dua', messages: [{ role: 'user', text: 'Hello there.' }], conversation_id: CONVERSATION_ID, stream: false }),
});
const chatEnv = extra => ({ ...filesEnv, DUA_ENGINE_URL: 'https://engine.test', DISABLE_MEMORY_EXTRACTION: '1', ...extra });

test('a chat reply loads the owner global memories plus this chat, never a group-only scope', async () => {
  const fx = chatFixture({ assigned: ['dua-ai'] });
  const response = await handleChat(chat(), { env: chatEnv(), fetcher: fx.fetcher });
  assert.equal(response.status, 200);
  assert.ok(fx.memoryUrls.length >= 1, 'memories were loaded');
  for (const url of fx.memoryUrls) {
    assert.ok(url.includes('scope=in.(global,group:' + CONVERSATION_ID + ')'), url);
    assert.equal(url.includes('scope=eq.group:'), false, url);
  }
});

test('an owner multi-agent chat still uses team run when DUA_TEAM_RUN=1', async () => {
  const fx = chatFixture({
    assigned: ['dua-ai', 'agent-a'],
    team: Response.json({ route: 'team', plan: [{ agent_id: 'agent-a', agent_name: 'Agent A', task: 'Help.' }], answer: 'One merged answer.', usage: { total_tokens: 7 } }),
  });
  const response = await handleChat(chat(), { env: chatEnv({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  assert.equal(response.status, 200);
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  assert.deepEqual(fx.engineCalls[0].agents.map(agent => agent.id), ['dua-ai', 'agent-a']);
  assert.equal((await response.json()).text, 'One merged answer.');
});
