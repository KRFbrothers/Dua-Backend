import test from 'node:test';
import assert from 'node:assert/strict';
import { RequestRateLimiter, clientKeyFromRequest } from '../src/core/request-rate-limit.mjs';
import { guardChatAccess } from '../src/core/access-policy.mjs';

test('burst bucket isolates accounts, refills gradually and expires idle entries', () => {
  let now = 0;
  const limiter = new RequestRateLimiter({ clock: () => now });
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.deepEqual(limiter.consume('one', 2), { allowed: false, retryAfterSeconds: 30 });
  assert.equal(limiter.consume('two', 2).allowed, true);
  now = 15000;
  assert.deepEqual(limiter.consume('one', 2), { allowed: false, retryAfterSeconds: 15 });
  now = 30000;
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.equal(limiter.consume('one', 2).allowed, false);
  now = 90000;
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.equal(limiter.accounts.has('two'), false);
});

test('full limiter evicts the least-recently-used account instead of locking out new callers', () => {
  const limiter = new RequestRateLimiter({ clock: () => 0, maxAccounts: 2 });
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.equal(limiter.consume('two', 2).allowed, true);
  // Touch 'one' so 'two' becomes the least-recently-used entry.
  assert.equal(limiter.consume('one', 2).allowed, true);
  assert.equal(limiter.consume('three', 2).allowed, true);
  assert.equal(limiter.accounts.size, 2);
  assert.equal(limiter.accounts.has('two'), false);
  assert.equal(limiter.accounts.has('one'), true);
  assert.equal(limiter.accounts.has('three'), true);
  // 'one' retained its exhausted bucket rather than being reset.
  assert.equal(limiter.consume('one', 2).allowed, false);
});

test('clientKeyFromRequest reads the trailing valid x-forwarded-for entry and falls back to unknown', () => {
  const req = xff => new Request('https://dua.test/api/test', {
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  });
  assert.equal(clientKeyFromRequest(req('198.51.100.1, 203.0.113.7')), '203.0.113.7');
  assert.equal(clientKeyFromRequest(req(' 2001:db8::1 , , ')), '2001:db8::1');
  assert.equal(clientKeyFromRequest(req('bad value with spaces')), 'unknown');
  assert.equal(clientKeyFromRequest(req('')), 'unknown');
  assert.equal(clientKeyFromRequest(req(undefined)), 'unknown');
});

test('access guard rejects bursts before charging daily quota and preserves refreshed cookies', async () => {
  const env = {
    DUA_REQUIRE_LOGIN: '1', DUA_MINUTE_REQUEST_LIMIT: '1', DUA_DAILY_REQUEST_LIMIT: '5',
    SUPABASE_URL: 'https://project.supabase.co', SUPABASE_ANON_KEY: 'public-key',
    SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake',
  };
  const request = () => new Request('https://dua.test/api/chat', {
    headers: { cookie: 'dua_access=old-access; dua_refresh=old-refresh' },
  });
  const rateLimiter = new RequestRateLimiter({ clock: () => 0 });
  const user = { id: '11111111-1111-4111-8111-111111111111', email: 'owner@example.test' };
  let quotaCalls = 0;
  const fetcher = async (url) => {
    if (url.includes('/auth/v1/user')) return Response.json({ error: 'expired' }, { status: 401 });
    if (url.includes('/auth/v1/token')) return Response.json({
      access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, user,
    });
    assert.ok(url.endsWith('/rest/v1/rpc/dua_consume_daily_request'));
    quotaCalls++;
    return Response.json({ allowed: true, used: quotaCalls, resetAt: Math.floor(Date.now() / 1000) + 3600 });
  };
  assert.equal((await guardChatAccess(request(), { env, fetcher, rateLimiter })).allowed, true);
  const denied = await guardChatAccess(request(), { env, fetcher, rateLimiter });
  assert.equal(denied.response.status, 429);
  assert.equal(denied.response.headers.get('Retry-After'), '60');
  assert.ok(denied.response.headers.getSetCookie().some(cookie => cookie.startsWith('dua_access=new-access')));
  assert.equal(quotaCalls, 1);
});

test('invalid minute limit fails closed before authentication', async () => {
  for (const value of ['', '0', '-1', '1.5', 'NaN', '100001']) {
    const result = await guardChatAccess(new Request('https://dua.test/api/chat'), {
      env: { DUA_MINUTE_REQUEST_LIMIT: value },
      fetcher: () => { throw Error('Must not contact auth'); },
    });
    assert.equal(result.response.status, 503);
  }
});
