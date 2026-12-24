// Step 1A: Dua AI is 100% owner-only. GET /api/account/session tells the app whether to show Dua AI
// (`ai_access`), and the AI gate (guardChatAccess) agrees with it. Friends keep sign-in, DMs and groups.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { aiOwnerProblem, isAiOwner } from '../src/core/account.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';
import { resolveOwner, StorageError } from '../src/core/storage.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';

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

test('isAiOwner: every configured identifier must match; nothing configured, malformed, unconfirmed, or anonymous is false', () => {
  const owner = { id: UID, email: 'Owner@Example.com', email_confirmed_at: '2026-01-01T00:00:00Z', is_anonymous: false };
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: ` ${OWNER.toUpperCase()} ` }), true);
  assert.equal(isAiOwner(owner, { DUA_AI_OWNER_USER_ID: ` ${UID.toUpperCase()} ` }), true);
  assert.equal(isAiOwner(owner, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), true);
  assert.equal(isAiOwner(owner, { allowedEmail: OWNER, aiOwnerUserId: UID }), true);
  assert.equal(isAiOwner({ ...owner, id: OTHER_ID }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ ...owner, email: FRIEND }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ id: UID, email: FRIEND, email_confirmed_at: '2026-01-01T00:00:00Z' }, { DUA_ALLOWED_EMAIL: OWNER }), false);
  assert.equal(isAiOwner({ ...owner, email_confirmed_at: null }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ ...owner, email_confirmed_at: '   ' }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ id: UID, email: OWNER }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
  assert.equal(isAiOwner({ ...owner, is_anonymous: true }, { DUA_ALLOWED_EMAIL: OWNER, DUA_AI_OWNER_USER_ID: UID }), false);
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
  assert.equal((await gate({ ...filesEnv, DUA_AI_OWNER_USER_ID: UID }, router([], { emailConfirmedAt: null }))).response.status, 403);
  assert.equal((await gate({ ...filesEnv, DUA_AI_OWNER_USER_ID: UID }, router([], { isAnonymous: true }))).response.status, 403);
});

test('session: ai_access is false for unconfirmed or anonymous accounts and public user payload omits internal fields', async () => {
  const env = { ...filesEnv, DUA_AI_OWNER_USER_ID: UID };
  const confirmedRes = await handleService(session(), { env, fetcher: router([]) });
  assert.equal(confirmedRes.status, 200);
  const confirmedBody = await confirmedRes.json();
  assert.equal(confirmedBody.ai_access, true);
  assert.equal(Object.hasOwn(confirmedBody.user, 'email_confirmed_at'), false);
  assert.equal(Object.hasOwn(confirmedBody.user, 'is_anonymous'), false);

  assert.equal(await aiAccess(env, router([], { emailConfirmedAt: null })), false);
  assert.equal(await aiAccess(env, router([], { emailConfirmedAt: '   ' })), false);
  assert.equal(await aiAccess(env, router([], { isAnonymous: true })), false);
});

test('resolveOwner and GET /api/conversations enforce DUA_AI_OWNER_USER_ID, email_confirmed_at, and is_anonymous', async () => {
  const env = { ...filesEnv, DUA_AI_OWNER_USER_ID: UID };
  const convReq = () => new Request('https://dua.test/api/conversations', { headers: { authorization: 'Bearer user-token', 'x-dua-native': '1' } });

  // Confirmed owner with matching email and UUID -> 200
  const okFetcher = router([[`${SUPA}/rest/v1/dua_conversations`, () => Response.json([])]]);
  const okRes = await handleService(convReq(), { env, fetcher: okFetcher });
  assert.equal(okRes.status, 200);

  // Case 1: Matching email but mismatched UUID -> 403 before any DB call
  const mismatchFetcher = router([], { id: OTHER_ID, email: OWNER });
  const mismatchRes = await handleService(convReq(), { env, fetcher: mismatchFetcher });
  assert.equal(mismatchRes.status, 403);
  assert.equal(mismatchFetcher.find(`${SUPA}/rest/v1/`).length, 0);

  // Case 2: Null email_confirmed_at -> 403 before any DB call
  const unconfirmedFetcher = router([], { id: UID, email: OWNER, emailConfirmedAt: null });
  const unconfirmedRes = await handleService(convReq(), { env, fetcher: unconfirmedFetcher });
  assert.equal(unconfirmedRes.status, 403);
  assert.equal(unconfirmedFetcher.find(`${SUPA}/rest/v1/`).length, 0);

  // Case 3: Blank email_confirmed_at -> 403
  const blankFetcher = router([], { id: UID, email: OWNER, emailConfirmedAt: '   ' });
  const blankRes = await handleService(convReq(), { env, fetcher: blankFetcher });
  assert.equal(blankRes.status, 403);

  // Case 4: is_anonymous: true -> 403 before any DB call
  const anonFetcher = router([], { id: UID, email: OWNER, isAnonymous: true });
  const anonRes = await handleService(convReq(), { env, fetcher: anonFetcher });
  assert.equal(anonRes.status, 403);
  assert.equal(anonFetcher.find(`${SUPA}/rest/v1/`).length, 0);

  // Case 5: Malformed DUA_AI_OWNER_USER_ID -> 503 before calling Supabase at all
  const badEnvFetcher = router([]);
  const badEnvRes = await handleService(convReq(), { env: { ...filesEnv, DUA_AI_OWNER_USER_ID: 'not-a-uuid' }, fetcher: badEnvFetcher });
  assert.equal(badEnvRes.status, 503);
  assert.equal(badEnvFetcher.calls.length, 0);

  // Reused auth path in resolveOwner also rejects mismatched UUID, unconfirmed email, and anonymous user
  await assert.rejects(
    resolveOwner(convReq(), {
      env,
      fetcher: router([]),
      auth: { user: { id: OTHER_ID, email: OWNER, email_confirmed_at: '2026-01-01T00:00:00Z', is_anonymous: false }, token: 'user-token', url: SUPA },
    }),
    err => err instanceof StorageError && err.status === 403,
  );
  await assert.rejects(
    resolveOwner(convReq(), {
      env,
      fetcher: router([]),
      auth: { user: { id: UID, email: OWNER, email_confirmed_at: null, is_anonymous: false }, token: 'user-token', url: SUPA },
    }),
    err => err instanceof StorageError && err.status === 403,
  );
  await assert.rejects(
    resolveOwner(convReq(), {
      env,
      fetcher: router([]),
      auth: { user: { id: UID, email: OWNER, email_confirmed_at: '2026-01-01T00:00:00Z', is_anonymous: true }, token: 'user-token', url: SUPA },
    }),
    err => err instanceof StorageError && err.status === 403,
  );
});
