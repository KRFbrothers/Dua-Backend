// Step 1A: Dua AI is 100% owner-only. GET /api/account/session tells the app whether to show Dua AI
// (`ai_access`), and the AI gate (guardChatAccess) agrees with it. Friends keep sign-in, DMs and groups.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { aiOwnerProblem, isAiOwner } from '../src/core/account.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { filesEnv, router, UID } from './files-helpers.mjs';

const OWNER = 'owner@example.com';
const FRIEND = 'friend@example.com';
const OTHER_ID = '99999999-2222-4333-8444-555555555555';
const session = (headers = { authorization: 'Bearer user-token', 'x-dua-native': '1' }) =>
  new Request('https://dua.test/api/account/session', { headers });
const aiAccess = async (env, fetcher) => {
  const response = await handleService(session(), { env, fetcher });
  assert.equal(response.status, 200);
  return (await response.json()).ai_access;
};

test('isAiOwner: every configured identifier must match; nothing configured or malformed is false', () => {
  const owner = { id: UID, email: 'Owner@Example.com' };
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: ` ${OWNER.toUpperCase()} ` }), true);
  assert.equal(isAiOwner(owner, { DUA_AI_OWNER_USER_ID: ` ${UID.toUpperCase()} ` }), true);
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), true);
  assert.equal(isAiOwner(owner, { allowedEmail: OWNER, aiOwnerUserId: UID }), true);
  assert.equal(isAiOwner({ ...owner, id: OTHER_ID }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ ...owner, email: FRIEND }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ id: UID, email: FRIEND }, { DUA_ALLOWED_EMAIL: OWNER }), false);
  assert.equal(isAiOwner(owner, {}), false);
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: 'not-an-email' }), false);
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: 'not-a-uuid' }), false);
  assert.equal(isAiOwner(null, { DUA_ALLOWED_EMAIL: OWNER }), false);
  assert.equal(aiOwnerProblem({ DUA_AI_OWNER_USER_ID: 'nope' }) !== null, true);
  assert.equal(aiOwnerProblem({ DUA_AI_OWNER_USER_ID: UID }), null);
  assert.equal(aiOwnerProblem({}), null);
});

test('session: ai_access is true for the owner (by email, by user id, or both)', async () => {
  assert.equal(await aiAccess(filesEnv, router([])), true);
  assert.equal(await aiAccess({ ...filesEnv, DUA_AI_OWNER_USER_ID: UID }, router([])), true);
  assert.equal(await aiAccess({ ...filesEnv, DUA_ALLOWED_EMAIL: '', DUA_AI_OWNER_USER_ID: UID }, router([])), true);
});

test('session: ai_access is false for a listed friend, an invited member and a stranger', async () => {
  const friends = { ...filesEnv, DUA_FRIEND_EMAILS: FRIEND };
  assert.equal(await aiAccess(friends, router([], { email: FRIEND })), false);
  // An invited member (dua_members row) is still not the owner.
  const member = router([[url => url.includes('/rest/v1/dua_members'), () => Response.json([{ user_id: UID }])]], { email: 'member@example.com' });
  assert.equal(await aiAccess(filesEnv, member), false);
  assert.equal(await aiAccess(filesEnv, router([], { email: 'stranger@example.com' })), false);
  // The owner's email with another account id is not the owner once DUA_AI_OWNER_USER_ID is set.
  assert.equal(await aiAccess({ ...filesEnv, DUA_AI_OWNER_USER_ID: OTHER_ID }, router([])), false);
});

test('session: ai_access is false when signed out or when Supabase is not configured', async () => {
  const signedOut = await handleService(session({ 'x-dua-native': '1' }), { env: filesEnv, fetcher: router([]) });
  assert.deepEqual(await signedOut.json(), { configured: true, user: null, ai_access: false });
  const unconfigured = await handleService(session(), { env: { DUA_ALLOWED_EMAIL: OWNER }, fetcher: router([]) });
  assert.deepEqual(await unconfigured.json(), { configured: false, user: null, ai_access: false });
});

test('the AI gate agrees with ai_access: owner passes, friend and member get 403, bad owner id fails closed', async () => {
  const gate = (env, fetcher) => guardChatAccess(new Request('https://dua.test/api/chat', { headers: { authorization: 'Bearer user-token' } }),
    { env: { ...env, DUA_REQUIRE_LOGIN: '1' }, fetcher, rateLimiter: new RequestRateLimiter() });
  assert.equal((await gate({ ...filesEnv, DUA_AI_OWNER_USER_ID: UID }, router([]))).allowed, true);
  assert.equal((await gate({ ...filesEnv, DUA_AI_OWNER_USER_ID: OTHER_ID }, router([]))).response.status, 403);
  assert.equal((await gate({ ...filesEnv, DUA_FRIEND_EMAILS: FRIEND }, router([], { email: FRIEND }))).response.status, 403);
  const member = router([[url => url.includes('/rest/v1/dua_members'), () => Response.json([{ user_id: UID }])]], { email: 'member@example.com' });
  assert.equal((await gate(filesEnv, member)).response.status, 403);
  assert.equal(member.calls.some(call => call.url.includes('/rest/v1/dua_members')), false, 'membership is never consulted for AI');
  const bad = await gate({ ...filesEnv, DUA_AI_OWNER_USER_ID: 'not-a-uuid' }, router([]));
  assert.equal(bad.response.status, 503);
});
