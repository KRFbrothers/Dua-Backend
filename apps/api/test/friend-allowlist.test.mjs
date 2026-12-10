// Phase 1 friend circle: DUA_FRIEND_EMAILS lets up to MAX_FRIENDS named accounts sign in and use their
// own chats, DMs and groups. Dua AI is 100% owner-only: friends get 403 on every AI route. Nothing touches the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { friendEmails, handleAccount, MAX_FRIENDS } from '../src/core/account.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';
import { resolveOwner } from '../src/core/storage.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv, router, authedChat, SUPA } from './files-helpers.mjs';
import { mockFetch } from './helpers.mjs';

const OWNER = 'owner@example.com';
const FRIEND = 'friend@example.com';
const friendsEnv = { ...filesEnv, DUA_FRIEND_EMAILS: ` ${FRIEND.toUpperCase()}, second@example.com;bad-email ` };
// The quota RPC answers, so a 403 proves the owner gate (not a missing RPC) refused the friend.
const withQuota = email => router([[url => url.endsWith('/rest/v1/rpc/dua_consume_daily_request'), () => Response.json({ allowed: true, used: 1, resetAt: Math.floor(Date.now() / 1000) + 3600 })]], { email });
const bearer = path => new Request('https://dua.test' + path, { headers: { authorization: 'Bearer user-token' } });

test('friendEmails trims, lowercases, drops invalid entries and the owner, and caps the list', () => {
  assert.deepEqual([...friendEmails(friendsEnv.DUA_FRIEND_EMAILS, OWNER)], [FRIEND, 'second@example.com']);
  assert.deepEqual([...friendEmails(`${OWNER} ${FRIEND}`, OWNER)], [FRIEND]);
  assert.equal(friendEmails('', OWNER).size, 0);
  assert.equal(friendEmails(undefined, OWNER).size, 0);
  const many = Array.from({ length: MAX_FRIENDS + 5 }, (_, i) => `f${i}@example.com`).join(',');
  assert.equal(friendEmails(many, OWNER).size, MAX_FRIENDS);
});

test('resolveOwner admits a friend only where the feature allows friends', async () => {
  const friend = router([], { email: FRIEND });
  const ok = await resolveOwner(bearer('/api/conversations'), { env: friendsEnv, fetcher: friend, feature: 'conversations', allowFriends: true });
  assert.equal(ok.role, 'friend');
  await assert.rejects(resolveOwner(bearer('/api/files'), { env: friendsEnv, fetcher: friend }), error => error.status === 403);
  const owner = await resolveOwner(bearer('/api/files'), { env: friendsEnv, fetcher: router([]) });
  assert.equal(owner.role, 'owner');
  // A stranger stays out even where friends are allowed, and an empty list admits nobody new.
  await assert.rejects(resolveOwner(bearer('/api/conversations'), { env: friendsEnv, fetcher: router([], { email: 'stranger@example.com' }), allowFriends: true }), error => error.status === 403);
  await assert.rejects(resolveOwner(bearer('/api/conversations'), { env: filesEnv, fetcher: router([], { email: FRIEND }), allowFriends: true }), error => error.status === 403);
});

test('email login lets a listed friend through and still refuses a stranger before Supabase', async () => {
  const settings = () => Response.json({ external: { email: true }, mailer_autoconfirm: false });
  const session = Response.json({ access_token: 'fake-access', refresh_token: 'fake-refresh', expires_in: 3600,
    user: { id: '11111111-1111-4111-8111-111111111111', email: FRIEND, email_confirmed_at: '2026-10-12T00:00:00Z' } });
  const req = email => new Request('https://dua.test/api/account/email-login', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dua-native': '1' }, body: JSON.stringify({ email, password: 'test-password-only' }) });
  const account = fetcher => ({ url: SUPA, key: 'public-anon-key', allowedEmail: OWNER, friendEmails: FRIEND, fetcher });
  const fetcher = mockFetch(settings(), session);
  const allowed = await handleAccount(req(FRIEND), account(fetcher));
  assert.equal(allowed.status, 200);
  assert.equal((await allowed.json()).session.accessToken, 'fake-access');
  const none = mockFetch();
  assert.equal((await handleAccount(req('stranger@example.com'), account(none))).status, 403);
  assert.equal(none.calls.length, 0);
});

test('Dua AI is owner-only: a friend and a stranger get 403 from the AI gate; the owner passes', async () => {
  const env = { ...friendsEnv, DUA_REQUIRE_LOGIN: '1' };
  const request = () => bearer('/api/chat');
  for (const ownerOnly of [undefined, false, true]) {
    const friend = await guardChatAccess(request(), { env, fetcher: withQuota(FRIEND), rateLimiter: new RequestRateLimiter(), ownerOnly });
    assert.equal(friend.allowed, false, String(ownerOnly));
    assert.equal(friend.response.status, 403);
    assert.equal(friend.response.headers.get('Cache-Control'), 'no-store');
    assert.match((await friend.response.json()).error, /only for the owner account/);
  }
  const owner = await guardChatAccess(request(), { env, fetcher: router([]), rateLimiter: new RequestRateLimiter() });
  assert.equal(owner.allowed, true);
  assert.equal(owner.role, 'owner');
  const stranger = await guardChatAccess(request(), { env, fetcher: router([], { email: 'stranger@example.com' }), rateLimiter: new RequestRateLimiter() });
  assert.equal(stranger.response.status, 403);
});

test('a friend cannot use chat, Build mode, projects, cloud reply saving or the GitHub connector', async () => {
  const env = { ...friendsEnv, ENABLE_GITHUB_CONNECTOR: '1', GITHUB_CONNECTOR_TOKEN: 'ghp_connector_secret_test' };
  const message = { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] };
  for (const body of [
    message,
    { ...message, mode: 'build', repository: 'KRFbrothers/Dua-ai' },
    { ...message, projectId: '11111111-2222-4333-8444-555555555555', context: { id: '11111111-2222-4333-8444-555555555555' } },
  ]) {
    const fetcher = withQuota(FRIEND);
    const response = await handleService(authedChat(body), { env, fetcher });
    assert.equal(response.status, 403, JSON.stringify(body));
    assert.match((await response.json()).error, /only for the owner account/);
    // Only sign-in runs: no quota RPC, data table, project or GitHub call.
    assert.deepEqual(fetcher.calls.filter(call => !call.url.startsWith(SUPA + '/auth/')).map(call => call.url), []);
  }
  const fetcher = router([], { email: FRIEND });
  const connector = await handleService(new Request('https://dua.test/api/connectors/github', { method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user-token' },
    body: JSON.stringify({ action: 'get-tree', repository: 'KRFbrothers/Dua-ai' }) }), { env, fetcher });
  assert.equal(connector.status, 403);
  assert.match((await connector.json()).error, /only for the owner account/);
  assert.equal(fetcher.calls.some(call => new URL(call.url).hostname === 'api.github.com'), false);
});

test('friends have no AI quota at all; the owner is counted only when DUA_DAILY_REQUEST_LIMIT is set', async () => {
  const quota = [];
  const counting = email => router([[url => url.endsWith('/rest/v1/rpc/dua_consume_daily_request'), (url, init) => {
    const body = JSON.parse(init.body);
    quota.push(body);
    return Response.json({ allowed: body.daily_limit > 1, used: 2, resetAt: Math.floor(Date.now() / 1000) + 3600 });
  }]], { email });
  const env = { ...friendsEnv, DUA_REQUIRE_LOGIN: '1' };

  const owner = await guardChatAccess(bearer('/api/chat'), { env, fetcher: counting(OWNER), rateLimiter: new RequestRateLimiter() });
  assert.equal(owner.allowed, true);
  assert.equal(quota.length, 0, 'the owner is not counted without DUA_DAILY_REQUEST_LIMIT');

  const capped = await guardChatAccess(bearer('/api/chat'), { env: { ...env, DUA_DAILY_REQUEST_LIMIT: '50' }, fetcher: counting(OWNER), rateLimiter: new RequestRateLimiter() });
  assert.equal(capped.allowed, true);
  assert.equal(quota.at(-1).daily_limit, 50);
  assert.equal(capped.headers.get('X-Dua-Requests-Remaining'), '48');

  const full = await guardChatAccess(bearer('/api/chat'), { env: { ...env, DUA_DAILY_REQUEST_LIMIT: '1' }, fetcher: counting(OWNER), rateLimiter: new RequestRateLimiter() });
  assert.equal(full.response.status, 429);

  // The old friend cap setting no longer admits anyone and is never read.
  for (const value of ['', '5', '0', 'many']) {
    const before = quota.length;
    const friend = await guardChatAccess(bearer('/api/chat'), { env: { ...env, DUA_FRIEND_DAILY_REQUEST_LIMIT: value }, fetcher: counting(FRIEND), rateLimiter: new RequestRateLimiter() });
    assert.equal(friend.response.status, 403, value);
    assert.equal(quota.length, before, 'a friend never reaches the quota RPC');
  }
});
