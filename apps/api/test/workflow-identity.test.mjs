import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkflowIdentity,
  sealSession,
  openSession,
  identityConfig,
  sessionCacheTtlMs,
  REFRESH_BUFFER_MS,
} from '../src/core/workflow-identity.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

// Synthetic fixtures only; no valid session or production secret.
const PROJECT = 'dua-test-project';
const SECRET = 'DUA_WORKFLOW_OWNER_SESSION';
const META_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const SM_ACCESS = `https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/${SECRET}/versions/latest:access`;
const SM_ADD = `https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/${SECRET}:addVersion`;
const env = { ...filesEnv, DUA_WORKFLOW_OWNER_ID: UID, DUA_WORKFLOW_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'), GOOGLE_CLOUD_PROJECT: PROJECT };
const token = seconds => 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.fixture';
const pack = value => Buffer.from(value, 'utf8').toString('base64');

function smRoutes({ latest, onAdd, addStatus = 200 }) {
  return [
    [META_TOKEN, () => Response.json({ access_token: 'metadata-token' })],
    [SM_ACCESS, () => {
      if (latest === null) return Response.json({ error: 'not found' }, { status: 404 });
      return Response.json({ payload: { data: pack(latest) } });
    }],
    [SM_ADD, (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer metadata-token');
      const text = Buffer.from(call.json.payload.data, 'base64').toString('utf8');
      onAdd?.(text);
      if (addStatus !== 200) return Response.json({ error: 'write failed' }, { status: addStatus });
      latest = text;
      return Response.json({ name: `projects/${PROJECT}/secrets/${SECRET}/versions/2` });
    }],
  ];
}

test('credential ciphertext is bound to owner/project and detects tampering', () => {
  const session = { access_token: token(3600), refresh_token: 'fixture-refresh', expires_at: 1 };
  const sealed = sealSession(session, env);
  assert.deepEqual(openSession(sealed, env), session);
  assert.throws(() => openSession(sealed, { ...env, DUA_WORKFLOW_OWNER_ID: OTHER }), /cannot be decrypted/);
  const bytes = Buffer.from(sealed, 'base64'); bytes[20] ^= 1;
  assert.throws(() => openSession(bytes.toString('base64'), env), /cannot be decrypted/);
  assert.equal(sealed.includes('fixture-refresh'), false);
  assert.throws(() => identityConfig({ ...env, DUA_WORKFLOW_OWNER_TOKEN_FILE: '/legacy-access-jwt' }), /Legacy access-token files/);
});

test('rotation persists the NEW refresh token before exposing a verified access token', async () => {
  const old = { access_token: token(30), refresh_token: 'old-fixture', expires_at: Math.floor(Date.now() / 1000) + 30 };
  const freshToken = token(3600);
  let latest = sealSession(old, env), committed = false;
  const fetcher = router([
    ...smRoutes({
      get latest() { return latest; },
      onAdd(text) {
        assert.equal(openSession(text, env).refresh_token, 'new-fixture');
        latest = text; committed = true;
      },
    }),
    [SUPA + '/auth/v1/token?grant_type=refresh_token', (_url, _init, call) => {
      assert.equal(call.json.refresh_token, 'old-fixture');
      assert.equal(committed, false);
      return Response.json({ access_token: freshToken, refresh_token: 'new-fixture', user: { email_confirmed_at: 'synthetic-confirmation' } });
    }],
  ]);
  const owner = await createWorkflowIdentity({ env, fetcher }).getOwner();
  assert.equal(committed, true);
  assert.equal(owner.user.id, UID);
  assert.equal(owner.token, freshToken);
  assert.equal(fetcher.find(SUPA + '/rest/v1/rpc/dua_workflow_identity').length, 0);
});

test('a missing, revoked or unreadable session never refreshes the old token', async () => {
  for (const latest of [null, '{"state":"reauthorize"}', 'unreadable']) {
    const fetcher = router(smRoutes({ latest }));
    await assert.rejects(createWorkflowIdentity({ env, fetcher }).getOwner());
    assert.equal(fetcher.find(SUPA + '/auth/v1/token').length, 0);
    assert.equal(fetcher.find(SM_ADD).length, 0);
  }
});

test('unknown refresh result or a failed secret write never exposes a new access token', async () => {
  const old = sealSession({ access_token: token(1), refresh_token: 'fixture', expires_at: 1 }, env);
  const lost = router([
    ...smRoutes({ latest: old }),
    [SUPA + '/auth/v1/token?grant_type=refresh_token', () => { throw Error('synthetic lost response'); }],
  ]);
  await assert.rejects(createWorkflowIdentity({ env, fetcher: lost }).getOwner(), /rotation was not confirmed/);
  assert.equal(lost.find(SM_ADD).length, 0);

  let wrote = false;
  const writeFail = router([
    ...smRoutes({ latest: old, addStatus: 503, onAdd() { wrote = true; } }),
    [SUPA + '/auth/v1/token?grant_type=refresh_token', () => Response.json({ access_token: token(3600), refresh_token: 'new-fixture', user: { email_confirmed_at: 'synthetic-confirmation' } })],
  ]);
  await assert.rejects(createWorkflowIdentity({ env, fetcher: writeFail }).getOwner(), /rotation was not confirmed/);
  assert.equal(wrote, true);
});

test('sessionCacheTtlMs defaults to 120s, caps below 360s refresh buffer, and supports 0 to disable', () => {
  assert.equal(sessionCacheTtlMs({}), 120_000);
  assert.equal(sessionCacheTtlMs({ DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS: '60' }), 60_000);
  assert.equal(sessionCacheTtlMs({ DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS: '0' }), 0);
  assert.equal(sessionCacheTtlMs({ DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS: '600' }), 300_000);
  assert.ok(sessionCacheTtlMs({ DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS: '9999' }) < REFRESH_BUFFER_MS);
  assert.equal(sessionCacheTtlMs({ DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS: 'invalid' }), 120_000);
});

test('getOwner caches verified owner session and GCP metadata within TTL, then refreshes after TTL expiry', async () => {
  const META_PROJECT = 'http://metadata.google.internal/computeMetadata/v1/project/project-id';
  let clock = 1_700_000_000_000;
  const tok = 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp: Math.floor(clock / 1000) + 3600 })).toString('base64url') + '.fixture';
  const sealed = sealSession({ access_token: tok, refresh_token: 'fixture-refresh', expires_at: Math.floor(clock / 1000) + 3600 }, env);
  const envNoProject = { ...env };
  delete envNoProject.GOOGLE_CLOUD_PROJECT;

  const fetcher = router([
    [META_PROJECT, () => new Response(PROJECT)],
    [META_TOKEN, () => Response.json({ access_token: 'metadata-token', expires_in: 600 })],
    [SM_ACCESS, () => Response.json({ payload: { data: pack(sealed) } })],
  ]);

  const identity = createWorkflowIdentity({ env: envNoProject, fetcher, now: () => clock });
  const first = await identity.getOwner();
  assert.equal(first.user.id, UID);
  assert.equal(first.token, tok);
  assert.equal(fetcher.find(SM_ACCESS).length, 1);
  assert.equal(fetcher.find(SUPA + '/auth/v1/user').length, 1);
  assert.equal(fetcher.find(META_PROJECT).length, 1);
  assert.equal(fetcher.find(META_TOKEN).length, 1);

  // Within default 120s TTL: served from memory with zero external calls.
  clock += 60_000;
  const second = await identity.getOwner();
  assert.equal(second.user.id, UID);
  assert.equal(second.token, tok);
  assert.equal(fetcher.find(SM_ACCESS).length, 1);
  assert.equal(fetcher.find(SUPA + '/auth/v1/user').length, 1);
  assert.equal(fetcher.find(META_PROJECT).length, 1);
  assert.equal(fetcher.find(META_TOKEN).length, 1);

  // After 120s session TTL expires (still within 300s metadata token TTL):
  // re-reads Secret Manager & re-verifies Auth, while reusing cached GCP metadata project & token.
  clock += 61_000;
  const third = await identity.getOwner();
  assert.equal(third.user.id, UID);
  assert.equal(fetcher.find(SM_ACCESS).length, 2);
  assert.equal(fetcher.find(SUPA + '/auth/v1/user').length, 2);
  assert.equal(fetcher.find(META_PROJECT).length, 1);
  assert.equal(fetcher.find(META_TOKEN).length, 1);
});

test('getOwner expires cache before the 360s refresh buffer and rotates before expiry', async () => {
  let clock = 1_700_000_000_000;
  const exp1 = Math.floor(clock / 1000) + 400; // 40s until 360s refresh buffer
  const tok1 = 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp: exp1 })).toString('base64url') + '.fixture';
  const exp2 = Math.floor(clock / 1000) + 3600;
  const tok2 = 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp: exp2 })).toString('base64url') + '.fixture';
  let latest = sealSession({ access_token: tok1, refresh_token: 'refresh-1', expires_at: exp1 }, env);

  const fetcher = router([
    ...smRoutes({ get latest() { return latest; }, onAdd(text) { latest = text; } }),
    [SUPA + '/auth/v1/token?grant_type=refresh_token', () => Response.json({
      access_token: tok2, refresh_token: 'refresh-2', user: { email_confirmed_at: 'synthetic-confirmation' },
    })],
  ]);

  const identity = createWorkflowIdentity({ env, fetcher, now: () => clock });
  assert.equal((await identity.getOwner()).token, tok1);
  assert.equal(fetcher.find(SM_ACCESS).length, 1);

  // 20s later: still 20s before 360s buffer -> cache hit.
  clock += 20_000;
  assert.equal((await identity.getOwner()).token, tok1);
  assert.equal(fetcher.find(SM_ACCESS).length, 1);

  // 25s later (total 45s): inside 360s refresh buffer even though 120s TTL has not elapsed -> refreshes & rotates.
  clock += 25_000;
  const rotated = await identity.getOwner();
  assert.equal(rotated.token, tok2);
  assert.equal(fetcher.find(SM_ACCESS).length, 2);
  assert.equal(fetcher.find(SM_ADD).length, 1);
});

test('invalidate() and 401/403 revocation immediately clear cached owner session and fail closed', async () => {
  let clock = 1_700_000_000_000;
  const exp = Math.floor(clock / 1000) + 3600;
  const tok = 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp })).toString('base64url') + '.fixture';
  let latest = sealSession({ access_token: tok, refresh_token: 'fixture-refresh', expires_at: exp }, env);
  let authRevoked = false;

  const baseFetcher = router([
    [META_TOKEN, () => Response.json({ access_token: 'metadata-token' })],
    [SM_ACCESS, () => Response.json({ payload: { data: pack(latest) } })],
  ]);
  const fetcher = async (url, init) => {
    if (authRevoked && String(url) === SUPA + '/auth/v1/user') {
      return new Response(null, { status: 401 });
    }
    return baseFetcher(url, init);
  };
  fetcher.find = baseFetcher.find;

  const identity = createWorkflowIdentity({ env, fetcher, now: () => clock });
  assert.equal((await identity.getOwner()).token, tok);
  assert.equal(fetcher.find(SM_ACCESS).length, 1);

  // Simulate 401/403 from Supabase triggering invalidate() and revoking the session.
  authRevoked = true;
  identity.invalidate();
  await assert.rejects(identity.getOwner(), /verification failed/);
  assert.equal(fetcher.find(SM_ACCESS).length, 2);

  // Even if Auth recovers but Secret Manager is marked revoked, fail closed without serving stale cache.
  authRevoked = false;
  latest = '{"state":"reauthorize"}';
  await assert.rejects(identity.getOwner(), /Reauthorize/);
});
