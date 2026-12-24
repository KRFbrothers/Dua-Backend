import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import {
  authCacheTtlMs,
  DEFAULT_TOKEN_CACHE_TTL_SECONDS,
  MAX_TOKEN_CACHE_TTL_SECONDS,
  resetTokenCache,
  TOKEN_CACHE_EXP_SAFETY_MARGIN_MS,
  TOKEN_CACHE_MAX_ENTRIES,
  TOKEN_CACHE_TTL_MS,
} from '../src/core/account.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';
import { resolveOwner } from '../src/core/storage.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { messagesHash } from '../src/core/reply-persistence.mjs';
import { filesEnv, path as storagePath, router, SUPA, UID } from './files-helpers.mjs';

const OWNER_EMAIL = 'owner@example.com';
const OTHER_ID = '99999999-2222-4333-8444-555555555555';
const CONV_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ARTIFACT_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/';

const makeJwt = (expSeconds) => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: UID, exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.signature`;
};

const authHeaders = (token = 'user-token', extra = {}) => ({
  authorization: `Bearer ${token}`,
  'x-dua-native': '1',
  ...extra,
});

const jsonRequest = (pathname, body, { method = 'POST', token = 'user-token', headers = {} } = {}) =>
  new Request(`https://dua.test${pathname}`, {
    method,
    headers: {
      ...(token ? authHeaders(token) : { 'x-dua-native': '1' }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const authCalls = (fetcher) => fetcher.calls.filter((c) => c.url === `${SUPA}/auth/v1/user`);

const geminiOk = (text = 'Hello from Gemini.') =>
  Response.json({ candidates: [{ content: { parts: [{ text }] } }] });

const geminiSse = (text = 'Hello from Gemini.') =>
  new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] })}\n\n`, {
    headers: { 'Content-Type': 'text/event-stream' },
  });

const baseEnv = {
  ...filesEnv,
  GEMINI_API_KEY: 'test-gemini-key',
  GEMINI_MODEL: 'gemini-2.5-flash',
  DUA_MINUTE_REQUEST_LIMIT: '100',
};

test('token cache serves consecutive requests within default 60s TTL with zero extra /auth/v1/user calls and expires after TTL', async (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);

  const first = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(first.status, 200);
  assert.equal(authCalls(fetcher).length, 1);

  now += TOKEN_CACHE_TTL_MS - 1;
  const second = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(second.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'warm cache serves request without calling /auth/v1/user');

  now += 1;
  const third = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(third.status, 200);
  assert.equal(authCalls(fetcher).length, 2, 'expired cache entry re-verifies against /auth/v1/user');
});

test('token cache clamps TTL to JWT exp minus 5s safety margin when exp is shorter than DUA_AUTH_CACHE_TTL_SECONDS', async (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const shortToken = makeJwt(Math.floor(now / 1000) + 10);
  const env60 = { ...baseEnv, DUA_AUTH_CACHE_TTL_SECONDS: '60' };
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);

  const first = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: shortToken }), { env: env60, fetcher });
  assert.equal(first.status, 200);
  assert.equal(authCalls(fetcher).length, 1);

  // Within exp - 5s safety margin (10s - 5s = 5s): served from cache.
  now += 4_000;
  const second = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: shortToken }), { env: env60, fetcher });
  assert.equal(second.status, 200);
  assert.equal(authCalls(fetcher).length, 1);

  // At exp - 5s boundary (now + 5s): entry must expire and re-verify.
  now += 1_000;
  const third = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: shortToken }), { env: env60, fetcher });
  assert.equal(third.status, 200);
  assert.equal(authCalls(fetcher).length, 2, 'cache entry expires at JWT exp minus 5s safety margin rather than 60s');

  // Past exp boundary (now + 10s): never served from cache.
  now += 5_000;
  const fourth = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: shortToken }), { env: env60, fetcher });
  assert.equal(fourth.status, 200);
  assert.equal(authCalls(fetcher).length, 3, 'JWT is never served past its exp boundary');
});

test('token cache is bounded to 64 entries and evicts oldest entry when full', async () => {
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);

  for (let i = 0; i < TOKEN_CACHE_MAX_ENTRIES; i++) {
    const res = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: `tok-${i}` }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
  }
  assert.equal(authCalls(fetcher).length, TOKEN_CACHE_MAX_ENTRIES);

  // Adding a 65th token evicts tok-0.
  const extra = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'tok-overflow' }), { env: baseEnv, fetcher });
  assert.equal(extra.status, 200);
  assert.equal(authCalls(fetcher).length, TOKEN_CACHE_MAX_ENTRIES + 1);

  // tok-1 is still cached; tok-0 must miss.
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'tok-1' }), { env: baseEnv, fetcher });
  assert.equal(authCalls(fetcher).length, TOKEN_CACHE_MAX_ENTRIES + 1);

  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'tok-0' }), { env: baseEnv, fetcher });
  assert.equal(authCalls(fetcher).length, TOKEN_CACHE_MAX_ENTRIES + 2);
});

test('token cache isolates entries by Supabase URL and custom fetcher and never caches failed auth responses', async () => {
  const otherSupa = 'https://other-project.supabase.co';
  let userCalls = 0;
  const fetcherA = async (url) => {
    if (String(url).endsWith('/auth/v1/user')) {
      userCalls++;
      return Response.json({ id: UID, email: OWNER_EMAIL });
    }
    return Response.json([]);
  };
  const fetcherB = async (url) => {
    if (String(url).endsWith('/auth/v1/user')) {
      userCalls++;
      return Response.json({ id: UID, email: OWNER_EMAIL });
    }
    return Response.json([]);
  };

  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'shared-tok' }), { env: baseEnv, fetcher: fetcherA });
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'shared-tok' }), { env: { ...baseEnv, SUPABASE_URL: otherSupa }, fetcher: fetcherA });
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'shared-tok' }), { env: baseEnv, fetcher: fetcherB });
  assert.equal(userCalls, 3, 'different Supabase URLs and different mock fetchers must not share cache entries');

  for (const status of [401, 403, 500]) {
    let failedCalls = 0;
    const failingFetcher = async (url) => {
      if (String(url).endsWith('/auth/v1/user')) {
        failedCalls++;
        return Response.json({ error: 'nope' }, { status });
      }
      return Response.json([]);
    };
    const r1 = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: `bad-${status}` }), { env: baseEnv, fetcher: failingFetcher });
    const r2 = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: `bad-${status}` }), { env: baseEnv, fetcher: failingFetcher });
    assert.ok(r1.status >= 400 && r2.status >= 400);
    assert.equal(failedCalls, 2, `status ${status} must never be cached`);
  }
});

test('direct GET /api/account/session bypasses cross-request cache and returns fresh user data', async () => {
  let displayName = 'Before Edit';
  const fetcher = async (url) => {
    if (String(url) === `${SUPA}/auth/v1/user`) {
      fetcher.userCalls++;
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: displayName } });
    }
    return Response.json([]);
  };
  fetcher.userCalls = 0;

  // Warm the cache via /api/cloud
  const cloud = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(cloud.status, 200);
  assert.equal(fetcher.userCalls, 1);

  displayName = 'After Edit';
  const session = await handleService(jsonRequest('/api/account/session', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
  assert.equal(session.status, 200);
  const body = await session.json();
  assert.equal(body.user.displayName, 'After Edit');
  assert.equal(fetcher.userCalls, 2, 'direct GET /api/account/session must bypass the cross-request cache');
});

test('logout, profile, phone, password, and delete immediately evict the cached token entry', async () => {
  const cases = [
    {
      name: 'logout',
      run: (fetcher) => handleService(jsonRequest('/api/account/logout', {}, { method: 'POST' }), { env: baseEnv, fetcher }),
      routes: [[`${SUPA}/auth/v1/logout?scope=local`, () => new Response(null, { status: 204 })]],
      expectedStatus: 200,
    },
    {
      name: 'profile',
      run: (fetcher) => handleService(jsonRequest('/api/account/profile', { expectedAccountId: UID, displayName: 'New Name' }, { method: 'PUT' }), { env: baseEnv, fetcher }),
      putUser: () => Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'New Name' } }),
      routes: [],
      expectedStatus: 200,
    },
    {
      name: 'phone',
      run: (fetcher) => handleService(jsonRequest('/api/account/phone', { expectedAccountId: UID, phoneNumber: '+14155550100' }, { method: 'PUT' }), { env: baseEnv, fetcher }),
      putUser: () => Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { dua_phone_number: '+14155550100' } }),
      routes: [],
      expectedStatus: 200,
    },
    {
      name: 'password',
      run: (fetcher) => handleService(jsonRequest('/api/account/password', { expectedAccountId: UID, password: 'NewPassword123!' }, { method: 'PUT' }), { env: baseEnv, fetcher }),
      putUser: () => Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {} }),
      routes: [[`${SUPA}/auth/v1/settings`, () => Response.json({ external: { email: true }, mailer_autoconfirm: false })]],
      expectedStatus: 200,
    },
    {
      name: 'delete',
      run: (fetcher) => handleService(
        jsonRequest('/api/account/delete', { expectedAccountId: UID, confirmation: 'DELETE MY ACCOUNT' }, { method: 'DELETE' }),
        { env: { ...baseEnv, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_admin_key' }, fetcher },
      ),
      routes: [
        [`${SUPA}/storage/v1/object/list/dua-files`, () => Response.json([])],
        [`${SUPA}/auth/v1/admin/users/${UID}`, () => new Response(null, { status: 200 })],
      ],
      expectedStatus: 200,
    },
  ];

  for (const tc of cases) {
    let getAuthCount = 0;
    const base = router([
      [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
      ...tc.routes,
    ]);
    const fetcher = async (url, init = {}) => {
      if (String(url) === `${SUPA}/auth/v1/user` && init.method === 'PUT' && tc.putUser) {
        return tc.putUser();
      }
      if (String(url) === `${SUPA}/auth/v1/user` && (!init.method || init.method === 'GET')) {
        getAuthCount++;
      }
      return base(url, init);
    };

    // 1. Warm the cache
    const warm = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
    assert.equal(warm.status, 200, `${tc.name}: warm read`);
    assert.equal(getAuthCount, 1, `${tc.name}: initial auth call`);

    // 2. Run account mutation
    const mutated = await tc.run(fetcher);
    assert.equal(mutated.status, tc.expectedStatus, `${tc.name}: mutation status`);
    const afterMutationCount = getAuthCount;

    // 3. Immediately call /api/cloud again: must miss cache and call /auth/v1/user
    const after = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET' }), { env: baseEnv, fetcher });
    assert.equal(after.status, 200, `${tc.name}: post-mutation read`);
    assert.equal(getAuthCount, afterMutationCount + 1, `${tc.name}: cache must be evicted immediately`);
  }
});

test('fail-closed owner lock and minute/daily quota enforcement remain intact when identity is reused', async () => {
  // Missing DUA_ALLOWED_EMAIL in production fails closed with 503
  const prodDenied = await handleService(jsonRequest('/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] }), {
    env: { ...baseEnv, NODE_ENV: 'production', DUA_ALLOWED_EMAIL: '' },
    fetcher: router([]),
  });
  assert.equal(prodDenied.status, 503);

  // Non-owner gets 403
  const strangerRes = await handleService(jsonRequest('/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] }), {
    env: baseEnv,
    fetcher: router([], { email: 'stranger@example.com' }),
  });
  assert.equal(strangerRes.status, 403);

  // Invalid/expired token gets 401
  const expiredRes = await handleService(jsonRequest('/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] }), {
    env: baseEnv,
    fetcher: async () => Response.json({ error: 'invalid' }, { status: 401 }),
  });
  assert.equal(expiredRes.status, 401);

  // Minute and daily quotas still run once per AI request even when verified identity is reused
  let dailyCalls = 0;
  const quotaFetcher = router([
    [`${SUPA}/rest/v1/rpc/dua_consume_daily_request`, () => {
      dailyCalls++;
      return Response.json({ allowed: true, used: dailyCalls, resetAt: Math.floor(Date.now() / 1000) + 3600 });
    }],
  ]);
  const quotaEnv = {
    ...baseEnv,
    DUA_MINUTE_REQUEST_LIMIT: '2',
    DUA_DAILY_REQUEST_LIMIT: '10',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_admin_key',
  };
  const limiter = new RequestRateLimiter();
  const req = jsonRequest('/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] });
  const owner = await resolveOwner(req, { env: quotaEnv, fetcher: quotaFetcher });
  assert.equal(authCalls(quotaFetcher).length, 1);

  const g1 = await guardChatAccess(req, { env: quotaEnv, fetcher: quotaFetcher, rateLimiter: limiter, auth: owner });
  assert.equal(g1.allowed, true);
  assert.equal(dailyCalls, 1);
  assert.equal(authCalls(quotaFetcher).length, 1, 'reused owner skips /auth/v1/user');

  const g2 = await guardChatAccess(req, { env: quotaEnv, fetcher: quotaFetcher, rateLimiter: limiter, auth: owner });
  assert.equal(g2.allowed, true);
  assert.equal(dailyCalls, 2);

  const g3 = await guardChatAccess(req, { env: quotaEnv, fetcher: quotaFetcher, rateLimiter: limiter, auth: owner });
  assert.equal(g3.allowed, false);
  assert.equal(g3.response.status, 429, 'minute rate limit still enforces even with reused auth');
  assert.equal(authCalls(quotaFetcher).length, 1);

  // DUA_AI_OWNER_USER_ID mismatch still returns 403 even when reusing resolveOwner identity
  const wrongId = await guardChatAccess(req, {
    env: { ...quotaEnv, DUA_AI_OWNER_USER_ID: OTHER_ID },
    fetcher: quotaFetcher,
    rateLimiter: new RequestRateLimiter(),
    auth: owner,
  });
  assert.equal(wrongId.allowed, false);
  assert.equal(wrongId.response.status, 403);
});

test('POST /api/chat with conversation_id makes 1 /auth/v1/user call on cold cache and 0 on warm cache', async () => {
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_conversations`, () => Response.json([{ id: CONV_ID, owner_id: UID, agent_id: 'dua-ai', title: 'Test' }])],
    [`${SUPA}/rest/v1/dua_memories`, () => Response.json([])],
    [`${SUPA}/rest/v1/dua_agents`, () => Response.json([])],
    [`${SUPA}/rest/v1/dua_messages`, () => Response.json([{ id: 'msg-1' }], { status: 201 })],
    [GEMINI_URL, () => geminiOk('Conversation answer.')],
  ]);

  const body = { model: 'Dua', conversation_id: CONV_ID, messages: [{ role: 'user', text: 'Hello' }] };
  const r1 = await handleService(jsonRequest('/api/chat', body), { env: baseEnv, fetcher });
  assert.equal(r1.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'cold cache POST /api/chat with conversation_id makes 1 auth call');

  const r2 = await handleService(jsonRequest('/api/chat', body), { env: baseEnv, fetcher });
  assert.equal(r2.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'warm cache POST /api/chat with conversation_id makes 0 additional auth calls');
});

test('POST /api/chat with persistence reuses auth for guard and preflight but re-verifies the session fresh at commit', async () => {
  let revision = 1;
  let snapshot = { format: 'dua-cloud-snapshot', version: 1, chats: [], memory: [] };
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([{ revision, payload: structuredClone(snapshot) }])],
    [`${SUPA}/rest/v1/rpc/dua_write_cloud_snapshot`, (_url, init) => {
      const payload = JSON.parse(init.body);
      snapshot = payload.next_payload;
      revision++;
      return Response.json({ revision });
    }],
    [GEMINI_URL, () => geminiSse('Saved reply text.')],
  ]);

  const turn1 = {
    model: 'Dua',
    stream: true,
    projectId: 'personal',
    context: { id: 'chat-persist-1' },
    messages: [{ role: 'user', text: 'Hello' }],
    persistence: {
      ownerId: UID,
      chatId: 'chat-persist-1',
      baseHash: messagesHash([]),
      replyId: 'reply-1',
      replaceReply: false,
      turnIds: ['user-1'],
      submittedDraft: 'Hello',
      user: { id: 'user-1', role: 'user', state: 'complete', text: 'Hello' },
    },
  };
  const r1 = await handleService(jsonRequest('/api/chat', turn1), { env: baseEnv, fetcher });
  assert.equal(r1.status, 200);
  const text1 = await r1.text();
  assert.match(text1, /"type":"saved"/);
  assert.equal(authCalls(fetcher).length, 2, 'cold cache POST /api/chat with persistence makes 2 auth calls: guard/preflight reuse plus a fresh commit check');

  const turn2 = {
    model: 'Dua',
    stream: true,
    projectId: 'personal',
    context: { id: 'chat-persist-2' },
    messages: [{ role: 'user', text: 'Second' }],
    persistence: {
      ownerId: UID,
      chatId: 'chat-persist-2',
      baseHash: messagesHash([]),
      replyId: 'reply-2',
      replaceReply: false,
      turnIds: ['user-2'],
      submittedDraft: 'Second',
      user: { id: 'user-2', role: 'user', state: 'complete', text: 'Second' },
    },
  };
  const r2 = await handleService(jsonRequest('/api/chat', turn2), { env: baseEnv, fetcher });
  assert.equal(r2.status, 200);
  assert.match(await r2.text(), /"type":"saved"/);
  assert.equal(authCalls(fetcher).length, 3, 'warm cache POST /api/chat with persistence still re-verifies the session fresh at commit (1 additional auth call)');
});

test('POST /api/chat with stored files makes 1 /auth/v1/user call on cold cache and 0 on warm cache', async () => {
  const filePath = storagePath(undefined, 'txt');
  const fetcher = router([
    [(url, init) => url === `${SUPA}/storage/v1/object/sign/dua-files` && init.method === 'POST', (_, init) => Response.json(
      JSON.parse(init.body).paths.map((p) => ({ path: p, signedURL: `/object/sign/dua-files/${p}?token=dl-tok` })),
    )],
    [`${SUPA}/storage/v1/object/sign/dua-files/`, (url) => Response.json({ signedURL: new URL(url).pathname.replace('/storage/v1', '') + '?token=dl-tok' })],
    [`${SUPA}/storage/v1/object/sign/dua-files/${filePath}?token=dl-tok`, () => new Response('File body text', { headers: { 'Content-Type': 'text/plain' } })],
    [GEMINI_URL, () => geminiOk('Read the file.')],
  ]);

  const body = {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Summarize', files: [{ path: filePath, name: 'notes.txt', mimeType: 'text/plain', size: 14 }] }],
  };
  const r1 = await handleService(jsonRequest('/api/chat', body), { env: baseEnv, fetcher });
  assert.equal(r1.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'cold cache POST /api/chat with files makes 1 auth call');

  const r2 = await handleService(jsonRequest('/api/chat', body), { env: baseEnv, fetcher });
  assert.equal(r2.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'warm cache POST /api/chat with files makes 0 additional auth calls');
});

test('POST /api/chat with mode=build makes 1 /auth/v1/user call on cold cache and 0 on warm cache', async () => {
  const buildEnv = { ...baseEnv, ENABLE_GITHUB_CONNECTOR: '1', GITHUB_CONNECTOR_TOKEN: 'ghp_connector_secret_test' };
  const fetcher = router([
    ['https://api.github.com/repos/owner/repo/git/trees/', () => Response.json({ sha: 'abc', tree: [{ path: 'README.md', type: 'blob', size: 12 }], truncated: false })],
    ['https://api.github.com/repos/owner/repo', () => Response.json({ full_name: 'owner/repo', default_branch: 'main', private: true })],
    [GEMINI_URL, () => geminiOk('Build mode answer.')],
  ]);

  const body = { model: 'Dua', mode: 'build', repository: 'owner/repo', messages: [{ role: 'user', text: 'Explain repo' }] };
  const r1 = await handleService(jsonRequest('/api/chat', body), { env: buildEnv, fetcher });
  assert.equal(r1.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'cold cache POST /api/chat mode=build makes 1 auth call');

  const r2 = await handleService(jsonRequest('/api/chat', body), { env: buildEnv, fetcher });
  assert.equal(r2.status, 200);
  assert.equal(authCalls(fetcher).length, 1, 'warm cache POST /api/chat mode=build makes 0 additional auth calls');
});

test('reorganize, enhance-prompt, artifact revise, and agent/skill generate make at most 1 /auth/v1/user call on cold cache; file delete re-verifies fresh', async () => {
  // 1. POST /api/memories/reorganize
  {
    const fetcher = router([
      [`${SUPA}/rest/v1/dua_memories`, () => Response.json([])],
    ]);
    const res = await handleService(jsonRequest('/api/memories/reorganize', {}), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    assert.equal(authCalls(fetcher).length, 1, 'POST /api/memories/reorganize makes 1 auth call');
  }

  // 2. POST /api/memories/enhance-prompt
  {
    const fetcher = router([
      [`${SUPA}/rest/v1/dua_memories`, () => Response.json([])],
    ]);
    const res = await handleService(jsonRequest('/api/memories/enhance-prompt', { prompt: 'Help me plan' }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    assert.equal(authCalls(fetcher).length, 1, 'POST /api/memories/enhance-prompt makes 1 auth call');
  }

  // 3. POST /api/artifacts/:id/revise
  {
    const fetcher = router([
      [`${SUPA}/rest/v1/dua_artifacts`, (_url, init) => {
        if (init?.method === 'PATCH') return Response.json([{ artifact_id: ARTIFACT_ID, owner_id: UID, title: 'Doc', kind: 'document', current_version: 2, updated_at_ms: 2 }]);
        return Response.json([{ artifact_id: ARTIFACT_ID, owner_id: UID, title: 'Doc', kind: 'document', current_version: 1, updated_at_ms: 1 }]);
      }],
      [`${SUPA}/rest/v1/dua_artifact_versions`, (_url, init) => {
        if (init?.method === 'POST') return Response.json([{ id: 2, artifact_id: ARTIFACT_ID, version_num: 2, content: 'Revised', prompt: 'Tighten', created_at_ms: 2 }], { status: 201 });
        return Response.json([{ version_num: 1, content: 'Original' }]);
      }],
      [GEMINI_URL, () => geminiOk('Revised')],
    ]);
    const res = await handleService(jsonRequest(`/api/artifacts/${ARTIFACT_ID}/revise`, { instruction: 'Tighten' }), { env: baseEnv, fetcher });
    assert.equal(res.status, 201);
    assert.equal(authCalls(fetcher).length, 1, 'POST /api/artifacts/:id/revise makes 1 auth call');
  }

  // 4. POST /api/agents/generate-prompt & POST /api/skills/generate
  {
    const fetcher = router([
      [GEMINI_URL, () => geminiOk('You are a focused reviewer.')],
    ]);
    const res = await handleService(jsonRequest('/api/agents/generate-prompt', { name: 'Reviewer', description: 'Reviews PRs' }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    assert.equal(authCalls(fetcher).length, 1, 'POST /api/agents/generate-prompt makes 1 auth call');
  }
  {
    const fetcher = router([
      [GEMINI_URL, () => geminiOk(JSON.stringify({ title: 'PR Audit', summary: 'Checks PRs', body: 'Check diff.' }))],
    ]);
    const res = await handleService(jsonRequest('/api/skills/generate', { title: 'PR Audit', description: 'Checks PRs' }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    assert.equal(authCalls(fetcher).length, 1, 'POST /api/skills/generate makes 1 auth call');
  }

  // 5. POST /api/files/delete
  {
    const filePath = storagePath(undefined, 'pdf');
    const fetcher = router([
      [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
      [`${SUPA}/storage/v1/object/dua-files`, () => Response.json([{ name: filePath }])],
    ]);
    const res = await handleService(jsonRequest('/api/files/delete', { paths: [filePath] }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    assert.equal(authCalls(fetcher).length, 2, 'POST /api/files/delete makes 2 auth calls: owner check plus a fresh reference-validation check');
  }
});

test('10 concurrent cold-start requests with the same token coalesce into 1 upstream /auth/v1/user call', async () => {
  let releaseAuth;
  const authGate = new Promise((resolve) => { releaseAuth = resolve; });
  let authCount = 0;
  const fetcher = async (url) => {
    if (String(url) === `${SUPA}/auth/v1/user`) {
      authCount++;
      await authGate;
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'Owner' } });
    }
    return Response.json([]);
  };

  const requests = Array.from({ length: 10 }, () =>
    handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'burst-token' }), { env: baseEnv, fetcher }),
  );

  // Yield a tick so all 10 concurrent requests reach the coalescing gate.
  await new Promise((r) => setImmediate(r));
  assert.equal(authCount, 1, '10 concurrent cold-start requests must issue exactly 1 /auth/v1/user call');

  releaseAuth();
  const responses = await Promise.all(requests);
  for (const res of responses) {
    assert.equal(res.status, 200);
  }
  assert.equal(authCount, 1);
});

test('100 sequential requests within TTL record 1 upstream /auth/v1/user call before expiry and 2 after expiry', async (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);

  for (let i = 0; i < 100; i++) {
    const res = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'seq-token' }), { env: baseEnv, fetcher });
    assert.equal(res.status, 200);
    if (i === 50) now += 30_000;
  }
  assert.equal(authCalls(fetcher).length, 1, '100 sequential requests within 60s TTL make 1 /auth/v1/user call');

  now += TOKEN_CACHE_TTL_MS;
  const afterExpiry = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'seq-token' }), { env: baseEnv, fetcher });
  assert.equal(afterExpiry.status, 200);
  assert.equal(authCalls(fetcher).length, 2, 'request after TTL expiry triggers 2nd /auth/v1/user call');
});

test('DUA_AUTH_CACHE_TTL_SECONDS configures TTL (default 60s, clamped 0..300s, 0 disables caching)', async (t) => {
  assert.equal(DEFAULT_TOKEN_CACHE_TTL_SECONDS, 60);
  assert.equal(MAX_TOKEN_CACHE_TTL_SECONDS, 300);
  assert.equal(TOKEN_CACHE_EXP_SAFETY_MARGIN_MS, 5_000);
  assert.equal(authCacheTtlMs({}), 60_000);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: '' }), 60_000);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: 'not-a-number' }), 60_000);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: '-10' }), 0);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: '0' }), 0);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: '45.9' }), 45_000);
  assert.equal(authCacheTtlMs({ DUA_AUTH_CACHE_TTL_SECONDS: '999' }), 300_000);

  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);

  // DUA_AUTH_CACHE_TTL_SECONDS=0 disables caching immediately.
  const disabledEnv = { ...baseEnv, DUA_AUTH_CACHE_TTL_SECONDS: '0' };
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'zero-ttl' }), { env: disabledEnv, fetcher });
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'zero-ttl' }), { env: disabledEnv, fetcher });
  assert.equal(authCalls(fetcher).length, 2, 'DUA_AUTH_CACHE_TTL_SECONDS=0 disables caching immediately');

  // Custom TTL (15s) via service-handler and resolveOwner.
  resetTokenCache(fetcher);
  const shortEnv = { ...baseEnv, DUA_AUTH_CACHE_TTL_SECONDS: '15' };
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'custom-ttl' }), { env: shortEnv, fetcher });
  assert.equal(authCalls(fetcher).length, 3);
  now += 14_999;
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'custom-ttl' }), { env: shortEnv, fetcher });
  assert.equal(authCalls(fetcher).length, 3);
  now += 1;
  await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'custom-ttl' }), { env: shortEnv, fetcher });
  assert.equal(authCalls(fetcher).length, 4, 'custom 15s TTL expires after 15s');
});

test('POST /api/account/logout evicts cached token and next request returns 401 after Supabase revokes it', async () => {
  let revoked = false;
  let authCount = 0;
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    if (href === `${SUPA}/auth/v1/user`) {
      authCount++;
      if (revoked) return Response.json({ error: 'invalid_token' }, { status: 401 });
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {} });
    }
    if (href === `${SUPA}/auth/v1/logout?scope=local` && init.method === 'POST') {
      revoked = true;
      return new Response(null, { status: 204 });
    }
    return Response.json([]);
  };

  // Warm the cache.
  const r1 = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'logout-tok' }), { env: baseEnv, fetcher });
  assert.equal(r1.status, 200);
  assert.equal(authCount, 1);

  // Confirm warm hit.
  const r2 = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'logout-tok' }), { env: baseEnv, fetcher });
  assert.equal(r2.status, 200);
  assert.equal(authCount, 1);

  // Logout evicts cached token and revokes at Supabase.
  const out = await handleService(jsonRequest('/api/account/logout', {}, { method: 'POST', token: 'logout-tok' }), { env: baseEnv, fetcher });
  assert.equal(out.status, 200);

  // Next request hits Supabase and returns 401 immediately.
  const r3 = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'logout-tok' }), { env: baseEnv, fetcher });
  assert.equal(r3.status, 401);
  assert.equal(authCount, 2);
});

test('PUT /api/account/password and DELETE /api/account/delete always call live GET /auth/v1/user even when token is cached', async () => {
  // 1. PUT /api/account/password
  {
    let getAuthCount = 0;
    const base = router([
      [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
      [`${SUPA}/auth/v1/settings`, () => Response.json({ external: { email: true }, mailer_autoconfirm: false })],
    ]);
    const fetcher = async (url, init = {}) => {
      if (String(url) === `${SUPA}/auth/v1/user` && init.method === 'PUT') {
        return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {} });
      }
      if (String(url) === `${SUPA}/auth/v1/user` && (!init.method || init.method === 'GET')) {
        getAuthCount++;
      }
      return base(url, init);
    };

    const warm = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'pw-tok' }), { env: baseEnv, fetcher });
    assert.equal(warm.status, 200);
    assert.equal(getAuthCount, 1);

    const pw = await handleService(
      jsonRequest('/api/account/password', { expectedAccountId: UID, password: 'NewPassword123!' }, { method: 'PUT', token: 'pw-tok' }),
      { env: baseEnv, fetcher },
    );
    assert.equal(pw.status, 200);
    assert.equal(getAuthCount, 2, 'PUT /api/account/password must bypass cache and call live GET /auth/v1/user');
  }

  // 2. DELETE /api/account/delete
  {
    let getAuthCount = 0;
    const base = router([
      [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
      [`${SUPA}/storage/v1/object/list/dua-files`, () => Response.json([])],
      [`${SUPA}/auth/v1/admin/users/${UID}`, () => new Response(null, { status: 200 })],
    ]);
    const fetcher = async (url, init = {}) => {
      if (String(url) === `${SUPA}/auth/v1/user` && (!init.method || init.method === 'GET')) {
        getAuthCount++;
      }
      return base(url, init);
    };

    const warm = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'del-tok' }), { env: baseEnv, fetcher });
    assert.equal(warm.status, 200);
    assert.equal(getAuthCount, 1);

    const del = await handleService(
      jsonRequest('/api/account/delete', { expectedAccountId: UID, confirmation: 'DELETE MY ACCOUNT' }, { method: 'DELETE', token: 'del-tok' }),
      { env: { ...baseEnv, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test_admin_key' }, fetcher },
    );
    assert.equal(del.status, 200);
    assert.equal(getAuthCount, 2, 'DELETE /api/account/delete must bypass cache and call live GET /auth/v1/user');
  }
});

test('DUA_ALLOWED_EMAIL and DUA_AI_OWNER_USER_ID reject non-owner tokens with 403 even when user entry is cached', async () => {
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ], { email: 'stranger@example.com' });

  // Warm the cache with stranger's verified user object under stranger's owner lock.
  const strangerEnv = { ...baseEnv, DUA_ALLOWED_EMAIL: 'stranger@example.com' };
  const warm = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'stranger-tok' }), { env: strangerEnv, fetcher });
  assert.equal(warm.status, 200);
  assert.equal(authCalls(fetcher).length, 1);

  // Now enforce DUA_ALLOWED_EMAIL: cached user is reused, and ownerAllowed rejects with 403.
  const emailDenied = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'stranger-tok' }), { env: baseEnv, fetcher });
  assert.equal(emailDenied.status, 403);
  assert.equal(authCalls(fetcher).length, 1, 'rejection ran against cached user without extra /auth/v1/user call');

  // Enforce DUA_AI_OWNER_USER_ID on AI route with owner email cached but mismatched user ID.
  const ownerFetcher = router([
    [`${SUPA}/rest/v1/dua_cloud_snapshots`, () => Response.json([])],
  ]);
  const ownerWarm = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'owner-tok' }), { env: baseEnv, fetcher: ownerFetcher });
  assert.equal(ownerWarm.status, 200);
  assert.equal(authCalls(ownerFetcher).length, 1);

  const idDenied = await handleService(
    jsonRequest('/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] }, { method: 'POST', token: 'owner-tok' }),
    { env: { ...baseEnv, DUA_AI_OWNER_USER_ID: OTHER_ID }, fetcher: ownerFetcher },
  );
  assert.equal(idDenied.status, 403);
  assert.equal(authCalls(ownerFetcher).length, 1, 'DUA_AI_OWNER_USER_ID check ran against cached user and returned 403');
});

test('eviction during an in-flight /auth/v1/user lookup prevents stale cache repopulation', async () => {
  let releaseFirst;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  let authCount = 0;
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    if (href === `${SUPA}/auth/v1/user`) {
      authCount++;
      if (authCount === 1) await firstGate;
      return Response.json({ id: UID, email: OWNER_EMAIL, email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: {} });
    }
    if (href === `${SUPA}/auth/v1/logout?scope=local` && init.method === 'POST') {
      return new Response(null, { status: 204 });
    }
    return Response.json([]);
  };

  // Start a slow cold-start auth check.
  const inFlightReq = handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'race-tok' }), { env: baseEnv, fetcher });
  await new Promise((r) => setImmediate(r));
  assert.equal(authCount, 1);

  // Logout runs while the first auth check is still in flight.
  const logoutRes = await handleService(jsonRequest('/api/account/logout', {}, { method: 'POST', token: 'race-tok' }), { env: baseEnv, fetcher });
  assert.equal(logoutRes.status, 200);

  // Now the first auth check completes; it must NOT populate the cache.
  releaseFirst();
  await inFlightReq;

  // Next request must miss cache and call /auth/v1/user fresh.
  const nextRes = await handleService(jsonRequest('/api/cloud', undefined, { method: 'GET', token: 'race-tok' }), { env: baseEnv, fetcher });
  assert.equal(nextRes.status, 200);
  assert.equal(authCount, 2, 'post-logout request must not be served from pre-logout in-flight result');
});
