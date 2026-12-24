import test from 'node:test';
import assert from 'node:assert/strict';
import { handleAccount } from '../src/core/account.mjs';
import { mockFetch } from './helpers.mjs';
import { handleService } from '../src/server/service-handler.mjs';

const env = fetcher => ({ url: 'https://project.supabase.co', key: 'public-anon-key', allowedEmail: 'fareed@example.com', fetcher });
const id = '11111111-1111-4111-8111-111111111111';
const CONFIRMED = '2026-01-01T00:00:00Z';
const session = metadata => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, user: { id, email: 'fareed@example.com', email_confirmed_at: CONFIRMED, user_metadata: metadata } });
const googleSignIn = fetcher => handleAccount(new Request('https://dua.example/api/account/google-token', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-dua-native': '1' },
  body: JSON.stringify({ idToken: 'header.payload.signature', nonce: 'raw-nonce-0123456789abcdef' })
}), env(fetcher));

test('Google sign-in names the account from Google metadata, falling back to a saved display name', async () => {
  const cases = [
    [{ full_name: 'Fareed Ahmad', name: 'Other', display_name: 'Old' }, 'Fareed Ahmad'],
    [{ name: ' Fareed ', display_name: 'Old' }, 'Fareed'],
    [{ full_name: '  ', display_name: 'Saved Name' }, 'Saved Name'],
    [{}, ''],
    [undefined, ''],
  ];
  for (const [metadata, expected] of cases) {
    const fetcher = mockFetch(session(metadata));
    const response = await googleSignIn(fetcher);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.user.displayName, expected);
    assert.equal(body.user.email, 'fareed@example.com');
    assert.match(fetcher.calls[0].url, /\/auth\/v1\/token\?grant_type=id_token$/);
    assert.equal(fetcher.calls[0].body.nonce, 'raw-nonce-0123456789abcdef');
  }
});

test('the removed profile-name route is no longer served', async () => {
  const response = await handleAccount(new Request('https://dua.example/api/account/profile', {
    method: 'PATCH', headers: { 'content-type': 'application/json', 'x-dua-native': '1' }, body: JSON.stringify({ displayName: 'New' })
  }), env(mockFetch()));
  assert.equal(response.status, 405);
});

// Owner lock (DUA_ALLOWED_EMAIL) for account and cloud routes, through the real service router.
const serviceEnv = { SUPABASE_URL: 'https://project.supabase.co', SUPABASE_ANON_KEY: 'public-anon-key', DUA_ALLOWED_EMAIL: ' Fareed@Example.com ' };
const strangerId = '22222222-2222-4222-8222-222222222222';
const userJson = (email, userId = id) => Response.json({ id: userId, email, email_confirmed_at: CONFIRMED, user_metadata: {} });
const sessionFor = email => Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, user: { id: email.startsWith('fareed') ? id : strangerId, email, email_confirmed_at: CONFIRMED, user_metadata: {} } });
const call = (path, { method = 'GET', body, token = 'access', env = serviceEnv } = {}, fetcher) => handleService(new Request('https://dua.example' + path, {
  method, headers: { 'x-dua-native': '1', ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
}), { env, fetcher });
const googleBody = { idToken: 'header.payload.signature', nonce: 'raw-nonce-0123456789abcdef' };

test('Google sign-in is limited to the allowed email and revokes a stranger session', async () => {
  const owner = mockFetch(sessionFor('fareed@example.com'));
  const ok = await call('/api/account/google-token', { method: 'POST', body: googleBody, token: null }, owner);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).session.accessToken, 'access');

  const stranger = mockFetch(sessionFor('someone@else.com'), new Response(null, { status: 204 }));
  const denied = await call('/api/account/google-token', { method: 'POST', body: googleBody, token: null }, stranger);
  assert.equal(denied.status, 403);
  const body = await denied.json();
  assert.equal(body.session, undefined);
  assert.match(body.error, /Only the configured personal account/);
  assert.match(stranger.calls[1].url, /\/auth\/v1\/logout\?scope=local$/);
  assert.equal(stranger.calls[1].init.headers.Authorization, 'Bearer access');
});

test('refresh, cloud read/write and delete reject a non-owner account', async () => {
  const refresh = await call('/api/account/refresh', { method: 'POST', body: { refreshToken: 'refresh' }, token: null }, mockFetch(sessionFor('someone@else.com')));
  assert.equal(refresh.status, 403);
  assert.equal((await refresh.json()).session, undefined);

  const write = mockFetch(userJson('someone@else.com', strangerId));
  const put = await call('/api/cloud', { method: 'PUT', body: { expectedRevision: 0, snapshot: { format: 'dua-cloud-snapshot', version: 1, chats: [], memory: [] } } }, write);
  assert.equal(put.status, 403);
  assert.equal(write.calls.length, 1, 'no cloud RPC for a non-owner');

  const read = mockFetch(userJson('someone@else.com', strangerId));
  const get = await call('/api/cloud', {}, read);
  assert.equal(get.status, 403);
  assert.equal(read.calls.length, 1, 'no snapshot query for a non-owner');

  const del = await call('/api/account/delete', { method: 'DELETE', body: { expectedAccountId: strangerId, confirmation: 'DELETE MY ACCOUNT' } }, mockFetch(userJson('someone@else.com', strangerId)));
  assert.equal(del.status, 403);
});

test('the owner keeps refresh, cloud read/write; session, features and logout stay open', async () => {
  const refresh = await call('/api/account/refresh', { method: 'POST', body: { refreshToken: 'refresh' }, token: null }, mockFetch(sessionFor('fareed@example.com')));
  assert.equal(refresh.status, 200);

  const put = await call('/api/cloud', { method: 'PUT', body: { expectedRevision: 0, snapshot: { format: 'dua-cloud-snapshot', version: 1, chats: [], memory: [] } } },
    mockFetch(userJson('FAREED@example.com'), Response.json([]), Response.json({ revision: 1 })));
  assert.equal(put.status, 200);
  assert.equal((await put.json()).revision, 1);

  const get = await call('/api/cloud', {}, mockFetch(userJson('fareed@example.com'), Response.json([])));
  assert.equal(get.status, 200);
  assert.equal((await get.json()).revision, 0);

  const session = await call('/api/account/session', {}, mockFetch(userJson('someone@else.com', strangerId)));
  assert.equal(session.status, 200);
  assert.equal((await session.json()).user.email, 'someone@else.com');

  const features = await call('/api/account/features', { token: null }, mockFetch());
  assert.deepEqual(await features.json(), { passwordReset: true, emailAuth: true, accountDeletion: false });

  const logout = await call('/api/account/logout', { method: 'POST', body: {} }, mockFetch(new Response(null, { status: 204 })));
  assert.equal(logout.status, 200);
  assert.equal((await logout.json()).revoked, true);
});

test('unset or malformed owner config fails closed for account actions, cloud reads, and realtime; session and logout stay usable', async () => {
  const unset = { ...serviceEnv, DUA_ALLOWED_EMAIL: '', DUA_AI_OWNER_USER_ID: '' };
  const unsetSession = await call('/api/account/session', { env: unset }, mockFetch(userJson('someone@else.com', strangerId)));
  assert.equal(unsetSession.status, 200);
  const unsetSessionBody = await unsetSession.json();
  assert.equal(unsetSessionBody.configured, true);
  assert.equal(unsetSessionBody.ai_access, false);
  assert.equal(unsetSessionBody.realtime, undefined);

  const unsetProfile = mockFetch();
  assert.equal((await call('/api/account/profile', { method: 'PUT', body: { expectedAccountId: id, displayName: 'New' }, env: unset }, unsetProfile)).status, 503);
  assert.equal(unsetProfile.calls.length, 0);

  const unsetCloud = mockFetch();
  assert.equal((await call('/api/cloud', { env: unset }, unsetCloud)).status, 503);
  assert.equal(unsetCloud.calls.length, 0);

  assert.equal((await call('/api/account/logout', { method: 'POST', body: {}, env: unset }, mockFetch(new Response(null, { status: 204 })))).status, 200);

  const broken = { ...serviceEnv, DUA_ALLOWED_EMAIL: 'not-an-email' };
  assert.equal((await call('/api/account/google-token', { method: 'POST', body: googleBody, token: null, env: broken }, mockFetch())).status, 503);
  assert.equal((await call('/api/cloud', { env: broken }, mockFetch(userJson('fareed@example.com')))).status, 503);
  assert.equal((await call('/api/account/logout', { method: 'POST', body: {}, env: broken }, mockFetch(new Response(null, { status: 204 })))).status, 200);

  const badId = { ...serviceEnv, DUA_AI_OWNER_USER_ID: 'not-a-uuid' };
  assert.equal((await call('/api/account/profile', { method: 'PUT', body: { expectedAccountId: id, displayName: 'New' }, env: badId }, mockFetch())).status, 503);
  assert.equal((await call('/api/cloud', { env: badId }, mockFetch())).status, 503);
  assert.equal((await call('/api/account/logout', { method: 'POST', body: {}, env: badId }, mockFetch(new Response(null, { status: 204 })))).status, 200);

  // Matching email with mismatched DUA_AI_OWNER_USER_ID is denied realtime config, profile writes, and cloud reads with 403.
  const mismatchedId = { ...serviceEnv, DUA_AI_OWNER_USER_ID: strangerId };
  const mismatchSession = await call('/api/account/session', { env: mismatchedId }, mockFetch(userJson('fareed@example.com', id)));
  assert.equal(mismatchSession.status, 200);
  const mismatchSessionBody = await mismatchSession.json();
  assert.equal(mismatchSessionBody.ai_access, false);
  assert.equal(mismatchSessionBody.realtime, undefined);

  const mismatchProfile = mockFetch(userJson('fareed@example.com', id));
  assert.equal((await call('/api/account/profile', { method: 'PUT', body: { expectedAccountId: id, displayName: 'New' }, env: mismatchedId }, mismatchProfile)).status, 403);
  assert.equal(mismatchProfile.calls.length, 1);

  const mismatchCloud = mockFetch(userJson('fareed@example.com', id));
  assert.equal((await call('/api/cloud', { env: mismatchedId }, mismatchCloud)).status, 403);
  assert.equal(mismatchCloud.calls.length, 1);
});

test('legacy sign-in/signup and recovery routes remain unserved', async () => {
  for (const route of ['signin', 'signup', 'verify-recovery']) {
    const fetcher = mockFetch();
    const response = await call('/api/account/' + route, { method: 'POST', body: { email: 'fareed@example.com', password: 'secret-password', token: '123456' }, token: null }, fetcher);
    assert.equal(response.status, 404, route);
    assert.equal(fetcher.calls.length, 0, route + ' must not reach Supabase');
  }
});

test('password reset sends recovery email for owner and validates redirect URL', async () => {
  const envWithOrigins = { ...serviceEnv, WEB_ORIGINS: 'https://ui.example.com,https://app.example.com' };

  // 1. Successful reset with no redirect
  const okFetcher = mockFetch(Response.json({}));
  const ok = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'fareed@example.com' }, token: null, env: envWithOrigins
  }, okFetcher);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, message: 'Password reset email sent.' });
  assert.equal(okFetcher.calls.length, 1);
  assert.match(okFetcher.calls[0].url, /\/auth\/v1\/recover$/);
  assert.equal(okFetcher.calls[0].body.email, 'fareed@example.com');

  // 2. Also works on /api/account/reset-password alias
  const aliasFetcher = mockFetch(Response.json({}));
  const aliasRes = await call('/api/account/reset-password', {
    method: 'POST', body: { email: 'fareed@example.com' }, token: null, env: envWithOrigins
  }, aliasFetcher);
  assert.equal(aliasRes.status, 200);

  // 3. Allowed redirect URL is passed through
  const redirectFetcher = mockFetch(Response.json({}));
  const redirectRes = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'fareed@example.com', redirectTo: 'https://ui.example.com/reset-callback' }, token: null, env: envWithOrigins
  }, redirectFetcher);
  assert.equal(redirectRes.status, 200);
  assert.match(redirectFetcher.calls[0].url, /\/auth\/v1\/recover\?redirect_to=https%3A%2F%2Fui\.example\.com%2Freset-callback$/);
  assert.equal(redirectFetcher.calls[0].body.redirect_to, 'https://ui.example.com/reset-callback');

  // 4. Disallowed open-redirect URL is rejected without calling Supabase
  const phishingFetcher = mockFetch();
  const phishing = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'fareed@example.com', redirectTo: 'https://evil-phishing.com/steal-token' }, token: null, env: envWithOrigins
  }, phishingFetcher);
  assert.equal(phishing.status, 400);
  assert.match((await phishing.json()).error, /Redirect URL is not allowed/);
  assert.equal(phishingFetcher.calls.length, 0);

  // 5. Malformed redirect URL is rejected
  const malformedFetcher = mockFetch();
  const malformed = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'fareed@example.com', redirectTo: 'not-a-valid-url' }, token: null, env: envWithOrigins
  }, malformedFetcher);
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error, /Invalid redirect URL/);
  assert.equal(malformedFetcher.calls.length, 0);

  // 6. Non-owner email is rejected 403 without reaching Supabase
  const strangerFetcher = mockFetch();
  const stranger = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'attacker@evil.com' }, token: null, env: envWithOrigins
  }, strangerFetcher);
  assert.equal(stranger.status, 403);
  assert.match((await stranger.json()).error, /Only the configured personal account/);
  assert.equal(strangerFetcher.calls.length, 0);

  // 7. Invalid email format is rejected 400
  const invalidEmail = await call('/api/auth/reset-password', {
    method: 'POST', body: { email: 'not-an-email' }, token: null, env: envWithOrigins
  }, mockFetch());
  assert.equal(invalidEmail.status, 400);
  assert.match((await invalidEmail.json()).error, /Enter a valid email address/);

  // 8. Redirect URL matching only an unvalidated request host is rejected when WEB_ORIGINS=off
  const unvalidatedHostFetcher = mockFetch();
  const unvalidatedHost = await handleService(new Request('https://marker.example/api/account/reset-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://marker.example' },
    body: JSON.stringify({ email: 'fareed@example.com', redirectTo: 'https://marker.example/callback' }),
  }), { env: { ...serviceEnv, WEB_ORIGINS: 'off' }, fetcher: unvalidatedHostFetcher });
  assert.equal(unvalidatedHost.status, 400);
  assert.match((await unvalidatedHost.json()).error, /Redirect URL is not allowed/);
  assert.equal(unvalidatedHostFetcher.calls.length, 0);

  // 9. Redirect URL matching configured DUA_PUBLIC_ORIGIN is allowed even when WEB_ORIGINS=off
  const canonicalFetcher = mockFetch(Response.json({}));
  const canonicalRes = await handleService(new Request('https://dua-api.example.run.app/api/account/reset-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://dua-api.example.run.app' },
    body: JSON.stringify({ email: 'fareed@example.com', redirectTo: 'https://dua-api.example.run.app/callback' }),
  }), { env: { ...serviceEnv, WEB_ORIGINS: 'off', DUA_PUBLIC_ORIGIN: 'https://dua-api.example.run.app' }, fetcher: canonicalFetcher });
  assert.equal(canonicalRes.status, 200);
  assert.equal(canonicalFetcher.calls.length, 1);
  assert.equal(canonicalFetcher.calls[0].body.redirect_to, 'https://dua-api.example.run.app/callback');

  // 10. Malformed DUA_PUBLIC_ORIGIN fails closed for redirectTo
  const wildcardFetcher = mockFetch();
  const wildcardRes = await handleService(new Request('https://marker.example/api/account/reset-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'fareed@example.com', redirectTo: 'https://marker.example/callback' }),
  }), { env: { ...serviceEnv, WEB_ORIGINS: 'off', DUA_PUBLIC_ORIGIN: '*' }, fetcher: wildcardFetcher });
  assert.equal(wildcardRes.status, 400);
  assert.equal(wildcardFetcher.calls.length, 0);
});

test('Google sign-in returns the https profile photo and drops unsafe ones', async () => {
  for (const [metadata, expected] of [
    [{ avatar_url: 'https://lh3.googleusercontent.com/a/photo' }, 'https://lh3.googleusercontent.com/a/photo'],
    [{ picture: 'https://lh3.googleusercontent.com/a/pic' }, 'https://lh3.googleusercontent.com/a/pic'],
    [{ avatar_url: 'http://insecure.example/p.png' }, ''],
    [{}, ''],
  ]) {
    const body = await (await googleSignIn(mockFetch(session(metadata)))).json();
    assert.equal(body.user.avatarUrl, expected);
  }
});

test('PUT /api/account/profile persists extended fields and session returns realtime config to members only', async () => {
  const initialUser = {
    id, email: 'fareed@example.com', email_confirmed_at: CONFIRMED,
    user_metadata: { full_name: 'Fareed', dua_about: 'Hi', dua_username: 'fareed', dua_links: 'https://dua.ai', dua_location: 'Delhi', dua_gender: 'Male', dua_tags: ['ai', 'android'] }
  };
  const updatedUser = {
    id, email: 'fareed@example.com', email_confirmed_at: CONFIRMED,
    user_metadata: { full_name: 'Fareed A.', dua_about: 'Builder', dua_username: 'fareed_k', dua_links: 'https://krf.dev', dua_location: 'Mumbai', dua_gender: 'Prefer not to say', dua_tags: ['android', 'ai'] }
  };
  const putRes = await call('/api/account/profile', {
    method: 'PUT',
    body: { expectedAccountId: id, displayName: 'Fareed A.', about: 'Builder', username: 'Fareed_K', links: 'https://krf.dev', location: 'Mumbai', gender: 'Prefer not to say', tags: ['android', 'ai'] }
  }, mockFetch(Response.json(initialUser), Response.json(updatedUser)));
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json();
  assert.equal(putJson.profileUpdated, true);
  assert.equal(putJson.user.about, 'Builder');
  assert.equal(putJson.user.username, 'fareed_k');
  assert.equal(putJson.user.location, 'Mumbai');
  assert.deepEqual(putJson.user.tags, ['android', 'ai']);

  // Signed-in allowed member receives realtime Supabase url & anonKey on session; stranger does not.
  const ownerSession = await (await call('/api/account/session', {}, mockFetch(Response.json(updatedUser)))).json();
  assert.equal(ownerSession.realtime.enabled, true);
  assert.equal(ownerSession.realtime.url, 'https://project.supabase.co');
  assert.equal(ownerSession.realtime.anonKey, 'public-anon-key');
  const strangerSession = await (await call('/api/account/session', {}, mockFetch(userJson('stranger@example.com', strangerId)))).json();
  assert.equal(strangerSession.realtime, undefined);
});
