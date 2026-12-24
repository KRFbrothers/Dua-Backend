// Computers Phase 1 (migration 202612270001): the owner makes a one-time pair code, the Dua helper
// pairs with it and sends heartbeats with folder names. A fake Supabase (auth + dua_computers)
// stands in for the network, so nothing leaves the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleService } from '../src/server/service-handler.mjs';
import { cleanFolders, handleComputers, pairCodeHash, pairRateLimiter, tokenHash, presentComputer, ONLINE_SECONDS, MAX_COMPUTERS, PAIR_MINUTE_LIMIT, HELPER_MINUTE_LIMIT } from '../src/core/computers.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { normalizeInviteCode } from '../src/core/members.mjs';
import { filesEnv } from './files-helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';
import { mkdtemp, mkdir as makeDir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pair as helperPair, share as helperShare, heartbeat as helperHeartbeat } from '../../dua-helper/dua-helper.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const FRIEND_ID = '22222222-2222-4333-8444-555555555555';
const env = { ...filesEnv, DUA_FRIEND_EMAILS: 'friend@example.com' };

function supabase() {
  const rows = [];
  const calls = [];
  const accounts = { 'owner-token': { id: OWNER_ID, email: 'owner@example.com' }, 'friend-token': { id: FRIEND_ID, email: 'friend@example.com' } };
  const json = (value, status = 200) => Response.json(value, { status });
  let nextId = 1;
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname + url.search, method, auth: headers.get('authorization'), body });
    if (url.pathname === '/auth/v1/user') {
      const account = accounts[headers.get('authorization')?.slice(7)];
      return account ? json({ ...account, email_confirmed_at: '2026-12-01T00:00:00Z', user_metadata: {} }) : json({ msg: 'bad jwt' }, 401);
    }
    if (url.pathname === '/rest/v1/rpc/dua_computer_heartbeat_and_claim') {
      assert.equal(method, 'POST');
      assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'heartbeat RPC uses the service key only');
      const row = rows.find(entry => entry.token_hash === body.p_token_hash);
      if (!row) return json({ found: false });
      row.last_seen_at = new Date().toISOString();
      row.folders = body.p_folders ?? [];
      return json({ found: true, computer: { ...row }, reads: [] });
    }
    assert.equal(url.pathname, '/rest/v1/dua_computers', 'only dua_computers is touched');
    assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'dua_computers uses the service key only');
    const match = row => {
      for (const [key, value] of url.searchParams) {
        if (['select', 'order', 'limit'].includes(key)) continue;
        const field = row[key] ?? null;
        if (value === 'is.null') { if (field !== null) return false; continue; }
        if (value === 'not.is.null') { if (field === null) return false; continue; }
        if (value.startsWith('eq.')) { if (String(field) !== value.slice(3)) return false; continue; }
        if (value.startsWith('gt.')) { if (!(field && Date.parse(field) > Date.parse(value.slice(3)))) return false; continue; }
        throw Error('Unexpected filter ' + key + '=' + value);
      }
      return true;
    };
    if (method === 'GET') return json(rows.filter(match));
    if (method === 'POST') {
      const row = { id: `00000000-0000-4000-8000-00000000000${nextId++}`, name: '', platform: '', folders: [], token_hash: null, paired_at: null, last_seen_at: null, created_at: new Date().toISOString(), ...body };
      rows.push(row);
      return json([row], 201);
    }
    if (method === 'PATCH') { const hit = rows.filter(match); hit.forEach(row => Object.assign(row, body)); return json(hit); }
    if (method === 'DELETE') {
      const hit = rows.filter(match);
      for (const row of hit) rows.splice(rows.indexOf(row), 1);
      return json(hit);
    }
    throw Error('Unexpected method ' + method);
  };
  const limiter = new RequestRateLimiter();
  return { fetcher, rows, calls, limiter, pairRateLimiter: limiter };
}

const request = (path, { method = 'GET', token, body, headers = {} } = {}) => new Request('https://dua.test' + path, {
  method,
  headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const send = (fake, path, options = {}) => handleService(request(path, options), {
  env: { ...env, computersRateLimiter: options.limiter || fake.limiter, ...(options.env || {}) },
  fetcher: fake.fetcher,
});

async function pairOne(fake, name = 'Fareed PC') {
  const made = await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  assert.equal(made.status, 201);
  const { code } = await made.json();
  const paired = await send(fake, '/api/computers/pair', { method: 'POST', body: { code, name, platform: 'windows' } });
  assert.equal(paired.status, 201);
  return paired.json();
}

test('owner makes a code, the helper pairs once, sends folder names and shows as on', async () => {
  const fake = supabase();
  const made = await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  assert.equal(made.status, 201);
  const { code, expiresAt } = await made.json();
  assert.match(code, /^DUA-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.ok(Date.parse(expiresAt) > Date.now());
  assert.equal(fake.rows[0].pair_code_hash, pairCodeHash(normalizeInviteCode(code)));
  assert.ok(!JSON.stringify(fake.rows).includes(code), 'the code itself is never stored');

  const listedBefore = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.deepEqual(listedBefore.computers, [], 'an unused code is not listed as a computer');

  const paired = await send(fake, '/api/computers/pair', { method: 'POST', body: { code: code.toLowerCase(), name: 'Fareed PC', platform: 'Windows' } });
  assert.equal(paired.status, 201);
  const { token, computer } = await paired.json();
  assert.match(token, /^duapc_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(computer, { id: fake.rows[0].id, name: 'Fareed PC', platform: 'windows' });
  assert.equal(fake.rows[0].token_hash, tokenHash(token));
  assert.equal(fake.rows[0].pair_code_hash, null, 'the code is cleared once used');
  assert.ok(!JSON.stringify(fake.rows).includes(token), 'the token itself is never stored');

  const again = await send(fake, '/api/computers/pair', { method: 'POST', body: { code, name: 'Other PC', platform: 'linux' } });
  assert.equal(again.status, 403, 'a code pairs only one computer');

  const beat = await send(fake, '/api/computers/heartbeat', { method: 'POST', token, body: { folders: ['Projects', 'Notes', 'Projects'] } });
  assert.equal(beat.status, 200);
  assert.deepEqual((await beat.json()).computer.folders, ['Projects', 'Notes']);

  const listed = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(listed.computers.length, 1);
  assert.equal(listed.computers[0].online, true);
  assert.equal(listed.computers[0].folderCount, 2);
  assert.equal(listed.computers[0].name, 'Fareed PC');
  assert.ok(!('token_hash' in listed.computers[0]) && !('tokenHash' in listed.computers[0]));
  assert.ok(Date.parse(listed.checkedAt) > 0);
});

test('a friend gets nothing: every owner route answers 403 and touches no computer row', async () => {
  const fake = supabase();
  await pairOne(fake);
  for (const [path, method] of [['/api/computers', 'GET'], ['/api/computers/pair-code', 'POST'], [`/api/computers/${fake.rows[0].id}`, 'DELETE']]) {
    fake.calls.length = 0;
    const response = await send(fake, path, { method, token: 'friend-token' });
    assert.equal(response.status, 403, `${method} ${path}`);
    assert.equal(fake.calls.filter(call => call.path.startsWith('/rest/v1/dua_computers')).length, 0, `${method} ${path} read no computer`);
  }
  assert.equal(fake.rows.length, 1);
  assert.equal((await send(fake, '/api/computers')).status, 401, 'no session is refused');
});

test('removing a computer stops its token, and a wrong or missing token is refused', async () => {
  const fake = supabase();
  const { token, computer } = await pairOne(fake);
  assert.equal((await send(fake, '/api/computers/heartbeat', { method: 'POST', token: 'duapc_' + 'x'.repeat(43), body: { folders: [] } })).status, 401);
  assert.equal((await send(fake, '/api/computers/heartbeat', { method: 'POST', token: 'owner-token', body: { folders: [] } })).status, 401, 'a user session is not a computer token');
  assert.equal((await send(fake, '/api/computers/heartbeat', { method: 'POST', body: { folders: [] } })).status, 401);
  const removed = await send(fake, `/api/computers/${computer.id}`, { method: 'DELETE', token: 'owner-token' });
  assert.deepEqual(await removed.json(), { removed: true, id: computer.id });
  assert.equal((await send(fake, '/api/computers/heartbeat', { method: 'POST', token, body: { folders: [] } })).status, 401);
  assert.equal((await send(fake, `/api/computers/${computer.id}`, { method: 'DELETE', token: 'owner-token' })).status, 404);
});

test('expired, malformed and bad pair requests are refused', async () => {
  const fake = supabase();
  const { code } = await (await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' })).json();
  let caseIndex = 0;
  for (const body of [{ code: 'nope', name: 'PC', platform: 'windows' }, { code, name: '', platform: 'windows' }, { code, name: 'C:\\Users', platform: 'windows' },
    { code, name: 'PC', platform: 'android' }, { code, name: 'x'.repeat(81), platform: 'linux' }]) {
    assert.equal((await send(fake, '/api/computers/pair', { method: 'POST', body, headers: { 'x-forwarded-for': `203.0.113.${++caseIndex}` } })).status, 400, JSON.stringify(body).slice(0, 60));
  }
  fake.rows[0].pair_expires_at = new Date(Date.now() - 1000).toISOString();
  assert.equal((await send(fake, '/api/computers/pair', { method: 'POST', body: { code, name: 'PC', platform: 'macos' }, headers: { 'x-forwarded-for': '203.0.113.99' } })).status, 403);
  assert.equal((await send(fake, '/api/computers/pair', { method: 'GET' })).status, 405);
});

test('a new code drops the earlier unused one, and the limit is enforced', async () => {
  const fake = supabase();
  await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  assert.equal(fake.rows.filter(row => row.token_hash === null).length, 1, 'one live code at a time');
  for (let i = fake.rows.length; i < MAX_COMPUTERS + 1; i++) fake.rows.push({ id: `10000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, owner_id: OWNER_ID, token_hash: 'a'.repeat(64), paired_at: '2026-12-14T00:00:00Z', folders: [] });
  assert.equal((await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' })).status, 409);
});

test('folder names are names, not paths, and online follows the last heartbeat', () => {
  assert.deepEqual(cleanFolders(['A', ' B ']), ['A', 'B']);
  for (const bad of [['a/b'], ['C:\\x'], [''], ['x'.repeat(101)], Array(21).fill('x').map((x, i) => x + i), 'Projects', [3]]) assert.equal(cleanFolders(bad), null);
  const now = Date.parse('2026-12-14T07:00:00Z');
  const at = seconds => new Date(now - seconds * 1000).toISOString();
  assert.equal(presentComputer({ id: 'x', last_seen_at: at(ONLINE_SECONDS) }, now).online, true);
  assert.equal(presentComputer({ id: 'x', last_seen_at: at(ONLINE_SECONDS + 1) }, now).online, false);
  assert.equal(presentComputer({ id: 'x', last_seen_at: null }, now).online, false);
});

test('202612270001 keeps dua_computers service_role only, and its rollback drops it', async () => {
  const sql = (await readFile(MIGRATIONS + '202612270001_dua_computers.sql', 'utf8')).replace(/^\s*--.*$/gm, '');
  assert.match(sql, /enable row level security/);
  assert.match(sql, /revoke all on public\.dua_computers from public, anon, authenticated;/);
  assert.match(sql, /grant all on public\.dua_computers to service_role;/);
  assert.doesNotMatch(sql, /create\s+policy/i, 'no policy: no app token can reach a row');
  assert.match(sql, /references auth\.users\(id\) on delete cascade/);
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202612270001_dua_computers.rollback.sql', 'utf8');
  assert.match(rollback, /drop table if exists public\.dua_computers;/);
});

test('the Dua helper pairs, reports folder names and stops after removal, against the real routes', async t => {
  const fake = supabase();
  const root = await mkdtemp(join(tmpdir(), 'dua-helper-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'settings');
  const toService = (url, init) => handleService(new Request(url, init), { env: { ...env, computersRateLimiter: fake.limiter }, fetcher: fake.fetcher });
  const made = await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  const { code } = await made.json();
  const linked = await helperPair(code.toLowerCase(), { name: 'Fareed/PC', server: 'https://dua.test', home, fetcher: toService, platform: 'win32' });
  assert.equal(linked.ok, true, linked.message);
  const folder = join(root, 'Projects');
  await makeDir(folder);
  assert.equal((await helperShare(folder, { home })).ok, true);
  assert.equal((await helperHeartbeat({ home, fetcher: toService })).ok, true);
  const listed = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(listed.computers.length, 1);
  assert.equal(listed.computers[0].name, 'Fareed PC');
  assert.equal(listed.computers[0].platform, 'windows');
  assert.equal(listed.computers[0].online, true);
  assert.deepEqual(listed.computers[0].folders, ['Projects']);
  assert.equal((await send(fake, '/api/computers/' + listed.computers[0].id, { method: 'DELETE', token: 'owner-token' })).status, 200);
  const after = await helperHeartbeat({ home, fetcher: toService });
  assert.equal(after.stop, true, 'a removed computer stops its helper');
});

test('POST /api/computers/disconnect marks the computer offline immediately and enforces helper token auth', async () => {
  const fake = supabase();
  const { token, computer } = await pairOne(fake);

  const beat = await send(fake, '/api/computers/heartbeat', { method: 'POST', token, body: { folders: ['Projects'] } });
  assert.equal(beat.status, 200);
  const onlineList = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(onlineList.computers[0].online, true);

  assert.equal((await send(fake, '/api/computers/disconnect', { method: 'GET', token })).status, 405);
  assert.equal((await send(fake, '/api/computers/disconnect', { method: 'POST', token: 'duapc_' + 'x'.repeat(43) })).status, 401);
  assert.equal((await send(fake, '/api/computers/disconnect', { method: 'POST', token: 'owner-token' })).status, 401);
  assert.equal((await send(fake, '/api/computers/disconnect', { method: 'POST' })).status, 401);

  const disc = await send(fake, '/api/computers/disconnect', { method: 'POST', token, body: {} });
  assert.equal(disc.status, 200);
  const discBody = await disc.json();
  assert.equal(discBody.disconnected, true);
  assert.equal(discBody.computer.id, computer.id);
  assert.equal(discBody.computer.online, false);
  assert.equal(discBody.computer.lastSeenAt, null);
  assert.ok(!('token_hash' in discBody.computer) && !('tokenHash' in discBody.computer));

  const offlineList = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(offlineList.computers[0].online, false);
  assert.equal(offlineList.computers[0].lastSeenAt, null);

  // A subsequent heartbeat marks the computer back online.
  assert.equal((await send(fake, '/api/computers/heartbeat', { method: 'POST', token, body: { folders: ['Projects'] } })).status, 200);
  const backOnline = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(backOnline.computers[0].online, true);

  // Removing the computer revokes the token for disconnect as well.
  assert.equal((await send(fake, `/api/computers/${computer.id}`, { method: 'DELETE', token: 'owner-token' })).status, 200);
  assert.equal((await send(fake, '/api/computers/disconnect', { method: 'POST', token })).status, 401);
});

test('POST /api/computers/pair enforces strict per-IP rate limits before Supabase calls', async () => {
  const fake = supabase();
  const limiter = new RequestRateLimiter({ clock: () => 0 });
  const pairBody = { code: 'DUA-AAAA-BBBB', name: 'PC', platform: 'linux' };
  for (let i = 0; i < PAIR_MINUTE_LIMIT; i++) {
    const res = await send(fake, '/api/computers/pair', {
      method: 'POST', body: pairBody, headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' }, limiter,
    });
    assert.equal(res.status, 403);
  }
  fake.calls.length = 0;
  const blocked = await send(fake, '/api/computers/pair', {
    method: 'POST', body: pairBody, headers: { 'x-forwarded-for': '203.0.113.10' }, limiter,
  });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) >= 1);
  assert.equal(fake.calls.length, 0, 'rate-limited pair request must not call Supabase');

  // A different client IP is not blocked by the exhausted IP.
  const otherIp = await send(fake, '/api/computers/pair', {
    method: 'POST', body: pairBody, headers: { 'x-forwarded-for': '203.0.113.11' }, limiter,
  });
  assert.equal(otherIp.status, 403);
});

test('POST /api/computers/heartbeat and reads/* enforce per-IP helper rate limits before Supabase calls', async () => {
  const fake = supabase();
  const { token } = await pairOne(fake);
  const limiter = new RequestRateLimiter({ clock: () => 0 });
  for (let i = 0; i < HELPER_MINUTE_LIMIT; i++) {
    const res = await send(fake, '/api/computers/heartbeat', {
      method: 'POST', token, body: { folders: ['Projects'] }, headers: { 'x-forwarded-for': '203.0.113.20' }, limiter,
    });
    assert.equal(res.status, 200);
  }
  fake.calls.length = 0;
  const blockedBeat = await send(fake, '/api/computers/heartbeat', {
    method: 'POST', token, body: { folders: ['Projects'] }, headers: { 'x-forwarded-for': '203.0.113.20' }, limiter,
  });
  assert.equal(blockedBeat.status, 429);
  assert.ok(Number(blockedBeat.headers.get('retry-after')) >= 1);
  assert.equal(fake.calls.length, 0);

  const blockedReads = await send(fake, '/api/computers/reads/next', {
    method: 'POST', token, body: {}, headers: { 'x-forwarded-for': '203.0.113.20' }, limiter,
  });
  assert.equal(blockedReads.status, 429);
  assert.ok(Number(blockedReads.headers.get('retry-after')) >= 1);
  assert.equal(fake.calls.length, 0);
});

test('POST /api/computers/pair rate-limits repeated attempts per IP before querying Supabase and isolates other IPs', async () => {
  assert.ok(pairRateLimiter instanceof RequestRateLimiter);
  let now = 1000;
  const fake = supabase();
  const limiter = new RequestRateLimiter({ clock: () => now });
  const testEnv = { ...env, DUA_PAIR_MINUTE_LIMIT: '3' };

  const made = await send(fake, '/api/computers/pair-code', { method: 'POST', token: 'owner-token' });
  assert.equal(made.status, 201);
  const { code } = await made.json();
  fake.calls.length = 0;

  // Three attempts from one client IP reach Supabase (403 on wrong code).
  for (let i = 0; i < 3; i++) {
    const res = await handleComputers(
      request('/api/computers/pair', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.1, 203.0.113.10' },
        body: { code: 'DUA-AAAA-2222', name: 'Probe', platform: 'linux' },
      }),
      { env: testEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
    );
    assert.equal(res.status, 403);
  }
  assert.equal(fake.calls.length, 3);

  // Fourth attempt from the same IP is throttled with 429 + Retry-After + no-store and does NOT hit Supabase.
  const blocked = await handleComputers(
    request('/api/computers/pair', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { code, name: 'Probe', platform: 'linux' },
    }),
    { env: testEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
  );
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('cache-control'), 'no-store');
  const retryAfter = Number(blocked.headers.get('retry-after'));
  assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1, `expected positive Retry-After, got ${blocked.headers.get('retry-after')}`);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.retryAfter, retryAfter);
  assert.equal(fake.calls.length, 3, 'throttled request must not call Supabase');

  // A different client IP is unaffected and pairs successfully with the live code.
  const otherIp = await handleComputers(
    request('/api/computers/pair', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.20' },
      body: { code, name: 'Real PC', platform: 'linux' },
    }),
    { env: testEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
  );
  assert.equal(otherIp.status, 201);
  assert.equal(fake.calls.length, 4);

  // Advancing the clock refills the first IP's bucket.
  now += 60_000;
  const afterWindow = await handleComputers(
    request('/api/computers/pair', {
      method: 'POST',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      body: { code: 'DUA-AAAA-2222', name: 'Probe', platform: 'linux' },
    }),
    { env: testEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
  );
  assert.equal(afterWindow.status, 403);
});

test('POST /api/computers/pair falls back to DUA_AUTH_MINUTE_LIMIT, rejects invalid limits with 503, and falls back invalid X-Forwarded-For to unknown', async () => {
  const fake = supabase();
  const limiter = new RequestRateLimiter({ clock: () => 5000 });
  const authLimitEnv = { ...env, DUA_AUTH_MINUTE_LIMIT: '2' };

  for (let i = 0; i < 2; i++) {
    const res = await handleComputers(
      request('/api/computers/pair', {
        method: 'POST',
        headers: { 'x-forwarded-for': 'bad header!@#' },
        body: { code: 'DUA-AAAA-2222', name: 'Probe', platform: 'linux' },
      }),
      { env: authLimitEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
    );
    assert.equal(res.status, 403);
  }

  // Omitting X-Forwarded-For shares the 'unknown' bucket with malformed X-Forwarded-For.
  const unknownBlocked = await handleComputers(
    request('/api/computers/pair', {
      method: 'POST',
      body: { code: 'DUA-AAAA-2222', name: 'Probe', platform: 'linux' },
    }),
    { env: authLimitEnv, fetcher: fake.fetcher, pairRateLimiter: limiter },
  );
  assert.equal(unknownBlocked.status, 429);

  // Invalid limit configuration fails closed with 503 before touching Supabase.
  fake.calls.length = 0;
  for (const bad of ['0', '-5', 'abc', '100001']) {
    const res = await handleComputers(
      request('/api/computers/pair', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.99' },
        body: { code: 'DUA-AAAA-2222', name: 'Probe', platform: 'linux' },
      }),
      { env: { ...env, DUA_PAIR_MINUTE_LIMIT: bad }, fetcher: fake.fetcher, pairRateLimiter: new RequestRateLimiter() },
    );
    assert.equal(res.status, 503, `expected 503 for DUA_PAIR_MINUTE_LIMIT=${bad}`);
  }
  assert.equal(fake.calls.length, 0);
});
