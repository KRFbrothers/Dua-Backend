// Step 1B: dua-api -> dua-ai-engine with Cloud Run IAM. DUA_ENGINE_IAM_AUTH (opt-in) adds a metadata-server
// OIDC token in X-Serverless-Authorization next to the caller's own Authorization header, caches it until
// 60s before `exp`, and fails closed (503, no engine call) when the token cannot be fetched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ENGINE_URL, EngineAuthError, engineIamAuthEnabled, fetchCloudRunIdToken, resetCloudRunIdTokenCache,
  resolveEngineHeaders,
} from '../src/core/engine-client.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { readinessResponse } from '../src/core/health.mjs';
import { filesEnv, router } from './files-helpers.mjs';

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const ENGINE = 'https://engine.example.run.app';
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (payload, sig = 'c2lnbmF0dXJl') => `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.${sig}`;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);

/** Fake metadata server: hands out `tokens` in order and records every call. */
function metadataServer(tokens, { status = 200 } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), init });
    if (!String(url).startsWith(METADATA)) throw new Error('Unexpected fetch ' + url);
    return new Response(tokens[Math.min(calls.length - 1, tokens.length - 1)], { status });
  };
  fetcher.calls = calls;
  return fetcher;
}

test.beforeEach(() => resetCloudRunIdTokenCache());

test('engineIamAuthEnabled: only 1 or true turn it on; unset and anything else are off', () => {
  for (const value of ['1', 'true', 'TRUE', ' 1 ']) assert.equal(engineIamAuthEnabled({ DUA_ENGINE_IAM_AUTH: value }), true, value);
  for (const value of [undefined, '', '0', 'false', 'yes', 'on']) assert.equal(engineIamAuthEnabled({ DUA_ENGINE_IAM_AUTH: value }), false, String(value));
  assert.equal(engineIamAuthEnabled(undefined), false);
});

test('DUA_ENGINE_IAM_AUTH off: no metadata call and no X-Serverless-Authorization header', async () => {
  for (const env of [{}, { DUA_ENGINE_IAM_AUTH: '0' }, { DUA_ENGINE_IAM_AUTH: 'false' }]) {
    const fetcher = () => assert.fail('the metadata server must not be called');
    const { traceparent, ...headers } = await resolveEngineHeaders({ ...env, DUA_ENGINE_URL: ENGINE }, 'user-token', { fetcher, native: true });
    assert.deepEqual(headers, { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Bearer user-token', 'x-dua-native': '1' });
    assert.match(traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  }
});

test('DUA_ENGINE_IAM_AUTH=1: metadata token with Metadata-Flavor: Google, both bearer headers kept', async () => {
  const idToken = jwt({ aud: ENGINE, exp: T0 / 1000 + 3600 });
  const fetcher = metadataServer([idToken]);
  const env = { DUA_ENGINE_IAM_AUTH: '1', DUA_ENGINE_URL: ENGINE, DUA_APP_TOKEN: 'app-token' };
  const headers = await resolveEngineHeaders(env, 'user-token', { fetcher, now: () => T0, accept: 'text/event-stream' });
  assert.equal(fetcher.calls.length, 1);
  assert.equal(fetcher.calls[0].url, `${METADATA}?audience=${encodeURIComponent(ENGINE)}`);
  assert.equal(fetcher.calls[0].headers.get('metadata-flavor'), 'Google');
  assert.equal(fetcher.calls[0].init.redirect, 'error');
  assert.ok(fetcher.calls[0].init.signal instanceof AbortSignal, 'the metadata call has a timeout signal');
  assert.equal(headers.Authorization, 'Bearer user-token');
  assert.equal(headers['X-Serverless-Authorization'], 'Bearer ' + idToken);
  assert.equal(headers['X-Dua-App-Token'], 'app-token');
  assert.equal(headers.Accept, 'text/event-stream');
});

test('audience is the engine origin; the default engine URL is used when DUA_ENGINE_URL is unset', async () => {
  const fetcher = metadataServer([jwt({ exp: T0 / 1000 + 3600 })]);
  await resolveEngineHeaders({ DUA_ENGINE_IAM_AUTH: 'true' }, 'user-token', { fetcher, now: () => T0 });
  assert.equal(new URL(fetcher.calls[0].url).searchParams.get('audience'), new URL(DEFAULT_ENGINE_URL).origin);
});

test('token is cached per audience and refreshed once within 60s of exp', async () => {
  const exp = T0 / 1000 + 3600;
  const first = jwt({ exp, n: 1 });
  const second = jwt({ exp: exp + 3600, n: 2 });
  const fetcher = metadataServer([first, second]);
  let clock = T0;
  const now = () => clock;
  assert.equal(await fetchCloudRunIdToken(ENGINE, { fetcher, now }), first);
  clock = T0 + 30 * 60_000;
  assert.equal(await fetchCloudRunIdToken(ENGINE, { fetcher, now }), first, 'still cached half way');
  clock = exp * 1000 - 61_000;
  assert.equal(await fetchCloudRunIdToken(ENGINE, { fetcher, now }), first, 'still cached 61s before exp');
  assert.equal(fetcher.calls.length, 1);
  clock = exp * 1000 - 59_000;
  assert.equal(await fetchCloudRunIdToken(ENGINE, { fetcher, now }), second, 'refreshed inside the 60s window');
  assert.equal(await fetchCloudRunIdToken(ENGINE, { fetcher, now }), second);
  assert.equal(fetcher.calls.length, 2, 'refreshed exactly once');
  // Another audience never reuses this token.
  await fetchCloudRunIdToken('https://other.example.run.app', { fetcher, now });
  assert.equal(fetcher.calls.length, 3);
});

test('a token without exp is cached for 5 minutes', async () => {
  const fetcher = metadataServer([jwt({ aud: ENGINE }, 'a'), jwt({ aud: ENGINE }, 'b')]);
  let clock = T0;
  const now = () => clock;
  await fetchCloudRunIdToken(ENGINE, { fetcher, now });
  clock = T0 + 5 * 60_000 - 1;
  await fetchCloudRunIdToken(ENGINE, { fetcher, now });
  assert.equal(fetcher.calls.length, 1);
  clock = T0 + 5 * 60_000;
  await fetchCloudRunIdToken(ENGINE, { fetcher, now });
  assert.equal(fetcher.calls.length, 2);
});

test('metadata failure fails closed with a 503 EngineAuthError that never carries the response', async () => {
  const env = { DUA_ENGINE_IAM_AUTH: '1', DUA_ENGINE_URL: ENGINE };
  const failures = [
    metadataServer(['SECRET-METADATA-BODY'], { status: 500 }),
    metadataServer(['not a jwt SECRET-METADATA-BODY']),
    metadataServer(['']),
    async () => { throw new Error('connect ECONNREFUSED SECRET-METADATA-BODY'); },
  ];
  for (const fetcher of failures) {
    await assert.rejects(resolveEngineHeaders(env, 'user-token', { fetcher, now: () => T0 }), error => {
      assert.ok(error instanceof EngineAuthError);
      assert.equal(error.status, 503);
      assert.doesNotMatch(String(error.message) + String(error.stack), /SECRET-METADATA-BODY|user-token/);
      return true;
    });
  }
  // An unsafe engine URL never asks the metadata server for a token.
  await assert.rejects(resolveEngineHeaders({ DUA_ENGINE_IAM_AUTH: '1', DUA_ENGINE_URL: 'http://engine.example' }, 'user-token', {
    fetcher: () => assert.fail('no metadata call'),
  }), EngineAuthError);
});

test('a failed refresh is not hidden by the old token', async () => {
  const exp = T0 / 1000 + 120;
  let fail = false;
  const fetcher = async () => fail ? new Response('', { status: 503 }) : new Response(jwt({ exp }));
  let clock = T0;
  await fetchCloudRunIdToken(ENGINE, { fetcher, now: () => clock });
  fail = true;
  clock = exp * 1000 - 30_000;
  await assert.rejects(fetchCloudRunIdToken(ENGINE, { fetcher, now: () => clock }), EngineAuthError);
});

// --- Route level: GET /api/agent/connectors (owner-only engine call) ---------------------------------

const connectors = () => new Request('https://dua.test/api/agent/connectors', { headers: { authorization: 'Bearer user-token', 'x-dua-native': '1' } });
const engineRoute = [url => url.startsWith(ENGINE + '/api/agent/connectors'), () => Response.json({ connectors: [{ name: 'github', kind: 'mcp' }] })];

test('route: IAM off sends no identity header and never calls the metadata server', async () => {
  const fetcher = router([engineRoute]);
  const response = await handleService(connectors(), { env: { ...filesEnv, DUA_ENGINE_URL: ENGINE }, fetcher });
  assert.equal(response.status, 200);
  assert.equal(fetcher.calls.filter(call => call.url.startsWith(METADATA)).length, 0);
  const [engine] = fetcher.find(ENGINE);
  assert.equal(engine.headers.get('authorization'), 'Bearer user-token');
  assert.equal(engine.headers.has('x-serverless-authorization'), false);
});

test('route: IAM on sends X-Serverless-Authorization next to the user bearer token', async () => {
  const idToken = jwt({ aud: ENGINE, exp: Math.floor(Date.now() / 1000) + 3600 });
  const fetcher = router([[url => url.startsWith(METADATA), () => new Response(idToken)], engineRoute]);
  const response = await handleService(connectors(), { env: { ...filesEnv, DUA_ENGINE_URL: ENGINE, DUA_ENGINE_IAM_AUTH: '1' }, fetcher });
  assert.equal(response.status, 200);
  const [metadata] = fetcher.find(METADATA);
  assert.equal(metadata.headers.get('metadata-flavor'), 'Google');
  const [engine] = fetcher.find(ENGINE);
  assert.equal(engine.headers.get('authorization'), 'Bearer user-token');
  assert.equal(engine.headers.get('x-serverless-authorization'), 'Bearer ' + idToken);
});

test('route: IAM on with a metadata failure returns 503 and never calls the engine without the header', async () => {
  const fetcher = router([[url => url.startsWith(METADATA), () => new Response('SECRET-METADATA-BODY', { status: 500 })], engineRoute]);
  const response = await handleService(connectors(), { env: { ...filesEnv, DUA_ENGINE_URL: ENGINE, DUA_ENGINE_IAM_AUTH: '1' }, fetcher });
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), { error: 'Chat engine authentication is unavailable. Try again.' });
  assert.doesNotMatch(text, /SECRET-METADATA-BODY|user-token/);
  assert.equal(fetcher.find(ENGINE).length, 0);
});

test('readiness: IAM on probes the engine with the identity token, and a missing token is not ready', async () => {
  const env = { DUA_ENGINE_URL: ENGINE, DUA_ENGINE_IAM_AUTH: '1' };
  const idToken = jwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const seen = [];
  const ok = await readinessResponse({ env, required: ['engine'], fetcher: async (url, init = {}) => {
    seen.push({ url: String(url), headers: new Headers(init.headers) });
    return String(url).startsWith(METADATA) ? new Response(idToken) : Response.json({ ok: true });
  } });
  assert.equal(ok.status, 200);
  assert.equal(seen.at(-1).url, ENGINE + '/');
  assert.equal(seen.at(-1).headers.get('x-serverless-authorization'), 'Bearer ' + idToken);
  resetCloudRunIdTokenCache();
  const down = await readinessResponse({ env, required: ['engine'], fetcher: async url => {
    if (String(url).startsWith(METADATA)) return new Response('', { status: 404 });
    return assert.fail('engine must not be probed without a token');
  } });
  assert.equal(down.status, 503);
  assert.equal((await down.json()).checks.engine.reason, 'identity_token_unavailable');
});
