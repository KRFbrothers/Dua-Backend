// Computers Phase 2 (migration 202701030001): Dua AI lists a shared folder or reads one file in it.
// The owner route queues one dua_computer_reads row and waits; the helper takes it with its token and
// answers. A fake Supabase (auth + dua_computers + dua_computer_reads) stands in for the network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleService } from '../src/server/service-handler.mjs';
import { cleanPath, cleanResult, tokenHash, MAX_ENTRIES, MAX_TEXT, ONLINE_SECONDS } from '../src/core/computers.mjs';
import { filesEnv } from './files-helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const FRIEND_ID = '22222222-2222-4333-8444-555555555555';
const COMPUTER_ID = '00000000-0000-4000-8000-0000000000c1';
const TOKEN = 'duapc_' + 'a'.repeat(43);
const env = { ...filesEnv, DUA_FRIEND_EMAILS: 'friend@example.com' };

function supabase({ online = true, ownerId = OWNER_ID, onBroadcast, rpcMissing = false } = {}) {
  const tables = {
    dua_computers: [{ id: COMPUTER_ID, owner_id: ownerId, name: 'Fareed PC', platform: 'windows', folders: ['Projects'],
      token_hash: tokenHash(TOKEN), paired_at: '2026-12-14T00:00:00Z',
      last_seen_at: new Date(Date.now() - (online ? 10 : ONLINE_SECONDS + 60) * 1000).toISOString() }],
    dua_computer_reads: [],
  };
  const calls = [];
  const broadcasts = [];
  const accounts = { 'owner-token': { id: ownerId, email: 'owner@example.com' }, 'friend-token': { id: FRIEND_ID, email: 'friend@example.com' } };
  const json = (value, status = 200) => Response.json(value, { status });
  let nextId = 1;
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname + url.search, method, body });
    if (url.pathname === '/auth/v1/user') {
      const account = accounts[headers.get('authorization')?.slice(7)];
      return account ? json({ ...account, email_confirmed_at: '2026-12-01T00:00:00Z', user_metadata: {} }) : json({ msg: 'bad jwt' }, 401);
    }
    if (url.pathname === '/realtime/v1/api/broadcast') {
      assert.equal(method, 'POST');
      assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'realtime broadcast uses the service key only');
      assert.equal(headers.get('apikey'), SERVICE);
      broadcasts.push(body);
      onBroadcast?.(body);
      return json({}, 202);
    }
    if (url.pathname === '/rest/v1/rpc/dua_computer_claim_reads' || url.pathname === '/rest/v1/rpc/dua_computer_heartbeat_and_claim') {
      assert.equal(method, 'POST');
      assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'RPC uses the service key only');
      if (rpcMissing) return json({ message: 'function not found' }, 404);
      const comp = tables.dua_computers.find(row => row.token_hash === body.p_token_hash);
      if (!comp) return json({ found: false, reads: [] });
      if (url.pathname.endsWith('dua_computer_heartbeat_and_claim')) {
        comp.last_seen_at = new Date().toISOString();
        comp.folders = body.p_folders ?? [];
      }
      const sinceMs = Date.parse(body.p_since);
      const claimed = tables.dua_computer_reads.filter(row =>
        row.computer_id === comp.id && row.status === 'queued' && Date.parse(row.created_at) > sinceMs);
      for (const row of claimed) row.status = 'sent';
      const reads = claimed.map(row => ({ id: row.id, kind: row.kind, folder: row.folder, path: row.path || '' }));
      if (url.pathname.endsWith('dua_computer_heartbeat_and_claim')) {
        return json({ found: true, computer: { ...comp }, reads });
      }
      return json({ found: true, computer_id: comp.id, reads });
    }
    const table = url.pathname.replace('/rest/v1/', '');
    assert.ok(table in tables, 'only the computer tables are touched: ' + table);
    assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, `${table} uses the service key only`);
    const rows = tables[table];
    const match = row => {
      for (const [key, value] of url.searchParams) {
        if (['select', 'order', 'limit'].includes(key)) continue;
        const field = row[key] ?? null;
        if (value === 'is.null') { if (field !== null) return false; continue; }
        if (value === 'not.is.null') { if (field === null) return false; continue; }
        if (value.startsWith('eq.')) { if (String(field) !== value.slice(3)) return false; continue; }
        if (value.startsWith('gt.')) { if (!(field && Date.parse(field) > Date.parse(value.slice(3)))) return false; continue; }
        if (value.startsWith('lt.')) { if (!(field && Date.parse(field) < Date.parse(value.slice(3)))) return false; continue; }
        throw Error('Unexpected filter ' + key + '=' + value);
      }
      return true;
    };
    if (method === 'GET') return json(rows.filter(match));
    if (method === 'POST') {
      const row = { id: `00000000-0000-4000-8000-00000000r00${nextId++}`.replace('r', '0'), status: 'queued', path: '', result: null, error: null,
        created_at: new Date().toISOString(), done_at: null, ...body };
      rows.push(row);
      return json([row], 201);
    }
    if (method === 'PATCH') { const hit = rows.filter(match); hit.forEach(row => Object.assign(row, body)); return json(hit); }
    if (method === 'DELETE') { const hit = rows.filter(match); for (const row of hit) rows.splice(rows.indexOf(row), 1); return json(hit); }
    throw Error('Unexpected method ' + method);
  };
  return { fetcher, tables, calls, broadcasts };
}

const request = (path, { method = 'GET', token, body, signal } = {}) => new Request('https://dua.test' + path, {
  method, signal,
  headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
  ...(body ? { body: JSON.stringify(body) } : {}),
});
const send = (fake, path, options) => handleService(request(path, options), { env, fetcher: fake.fetcher });
const files = (fake, body, options = {}) => send(fake, `/api/computers/${COMPUTER_ID}/files`, { method: 'POST', token: 'owner-token', body, ...options });

/** Plays the Dua helper: takes the next reads with its token and answers each with answer(read). */
async function helperAnswers(fake, answer, { tries = 20 } = {}) {
  const seen = [];
  for (let i = 0; i < tries; i++) {
    const next = await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} });
    assert.equal(next.status, 200);
    const { reads } = await next.json();
    for (const read of reads) {
      seen.push(read);
      const saved = await send(fake, `/api/computers/reads/${read.id}`, { method: 'POST', token: TOKEN, body: answer(read) });
      assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
    }
    if (seen.length) return seen;
    await new Promise(done => setTimeout(done, 100));
  }
  return seen;
}

test('Dua AI lists a shared folder through the helper, and the row is deleted afterwards', async () => {
  const fake = supabase();
  const [response, seen] = await Promise.all([
    files(fake, { action: 'list', folder: 'Projects', path: 'notes\\2026' }),
    helperAnswers(fake, () => ({ result: { entries: [{ name: 'plan.txt', type: 'file', size: 120 }, { name: 'old', type: 'folder', size: 9 }], truncated: false } })),
  ]);
  assert.equal(response.status, 200);
  assert.deepEqual(seen, [{ id: seen[0].id, kind: 'list', folder: 'Projects', path: 'notes/2026' }], 'the helper gets a clean relative path');
  assert.deepEqual(await response.json(), {
    computer: { id: COMPUTER_ID, name: 'Fareed PC' }, folder: 'Projects', path: 'notes/2026',
    entries: [{ name: 'plan.txt', type: 'file', size: 120 }, { name: 'old', type: 'folder' }], truncated: false,
  });
  assert.equal(fake.tables.dua_computer_reads.length, 0, 'no read row is kept after the answer');
  assert.equal(fake.tables.dua_computer_reads.length, 0);
});

test('Dua AI reads one file; a helper error comes back as 422 and the row is gone', async () => {
  const fake = supabase();
  const [ok] = await Promise.all([
    files(fake, { action: 'read', folder: 'Projects', path: 'plan.txt' }),
    helperAnswers(fake, () => ({ result: { text: 'Ship Phase 2', size: 12, truncated: false } })),
  ]);
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { computer: { id: COMPUTER_ID, name: 'Fareed PC' }, folder: 'Projects', path: 'plan.txt', text: 'Ship Phase 2', size: 12, truncated: false });
  const [refused] = await Promise.all([
    files(fake, { action: 'read', folder: 'Projects', path: 'photo.jpg' }),
    helperAnswers(fake, () => ({ error: 'Only text files can be read.\n' })),
  ]);
  assert.equal(refused.status, 422);
  assert.equal((await refused.json()).error, 'Only text files can be read.');
  assert.equal(fake.tables.dua_computer_reads.length, 0);
});

test('an off computer, an unshared folder and bad paths are refused before anything is queued', async () => {
  const off = supabase({ online: false });
  const offline = await files(off, { action: 'list', folder: 'Projects' });
  assert.equal(offline.status, 409);
  assert.equal((await offline.json()).offline, true);
  const fake = supabase();
  assert.equal((await files(fake, { action: 'list', folder: 'Photos' })).status, 404);
  for (const body of [{ action: 'list', folder: 'Projects', path: '../secret' }, { action: 'read', folder: 'Projects', path: 'C:\\Windows\\win.ini' },
    { action: 'read', folder: 'Projects', path: '/etc/passwd' }, { action: 'read', folder: 'Projects' }, { action: 'delete', folder: 'Projects', path: 'a' },
    { action: 'list', folder: 'a/b' }, { action: 'list', folder: 'Projects', path: 'a\u0000b' }]) {
    assert.equal((await files(fake, body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await send(fake, '/api/computers/00000000-0000-4000-8000-0000000000c9/files', { method: 'POST', token: 'owner-token', body: { action: 'list', folder: 'Projects' } })).status, 404);
  assert.equal(fake.tables.dua_computer_reads.length + off.tables.dua_computer_reads.length, 0, 'nothing was queued');
});

test('a friend cannot read files, and a wrong helper token gets no reads', async () => {
  const fake = supabase();
  const friend = await files(fake, { action: 'list', folder: 'Projects' }, { token: 'friend-token' });
  assert.equal(friend.status, 403);
  assert.equal((await send(fake, '/api/computers/reads/next', { method: 'POST', token: 'duapc_' + 'b'.repeat(43), body: {} })).status, 401);
  assert.equal((await send(fake, '/api/computers/reads/next', { method: 'POST', token: 'owner-token', body: {} })).status, 401, 'a user session is not a computer token');
  assert.equal((await send(fake, '/api/computers/reads/next', { method: 'GET', token: TOKEN })).status, 405);
  assert.equal(fake.calls.filter(call => call.path.startsWith('/rest/v1/dua_computer_reads')).length, 0);
});

test('when nobody answers, the wait ends, the row is deleted and the helper finds nothing late', async () => {
  const fake = supabase();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 1200);
  const response = await files(fake, { action: 'list', folder: 'Projects' }, { signal: controller.signal });
  assert.equal(response.status, 504);
  assert.equal(fake.tables.dua_computer_reads.length, 0, 'the unanswered row is deleted');
  const late = await (await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} })).json();
  assert.deepEqual(late.reads, []);
  assert.equal((await send(fake, '/api/computers/reads/00000000-0000-4000-8000-000000000099', { method: 'POST', token: TOKEN, body: { result: { entries: [] } } })).status, 404);
});

test('a read is handed over once, and an answer that does not fit its kind is refused', async () => {
  const fake = supabase();
  fake.tables.dua_computer_reads.push({ id: '00000000-0000-4000-8000-0000000000e1', owner_id: OWNER_ID, computer_id: COMPUTER_ID, kind: 'read', folder: 'Projects', path: 'a.txt', status: 'queued', created_at: new Date().toISOString() },
    { id: '00000000-0000-4000-8000-0000000000e2', owner_id: OWNER_ID, computer_id: COMPUTER_ID, kind: 'read', folder: 'Projects', path: 'old.txt', status: 'queued', created_at: new Date(Date.now() - 120000).toISOString() });
  const first = await (await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} })).json();
  assert.deepEqual(first.reads.map(read => read.path), ['a.txt'], 'a read nobody waits for any more is not handed over');
  const second = await (await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} })).json();
  assert.deepEqual(second.reads, [], 'each read goes out once');
  assert.equal((await send(fake, '/api/computers/reads/00000000-0000-4000-8000-0000000000e1', { method: 'POST', token: TOKEN, body: { result: { entries: [] } } })).status, 400);
  assert.equal((await send(fake, '/api/computers/reads/00000000-0000-4000-8000-0000000000e1', { method: 'POST', token: TOKEN, body: { result: { text: 'x'.repeat(MAX_TEXT + 1) } } })).status, 400);
  assert.equal((await send(fake, '/api/computers/reads/00000000-0000-4000-8000-0000000000e1', { method: 'POST', token: TOKEN, body: { result: { text: 'hi' } } })).status, 200);
});

test('paths stay inside the shared folder and answers are shaped and capped', () => {
  assert.equal(cleanPath(undefined), '');
  assert.equal(cleanPath(' ./notes//a.txt '), 'notes/a.txt');
  assert.equal(cleanPath('notes\\a.txt'), 'notes/a.txt');
  for (const bad of ['../a', 'a/../../b', '/a', '\\\\server\\share', 'D:a', 'a\u0007', 3, 'x'.repeat(1001)]) assert.equal(cleanPath(bad), null, String(bad));
  assert.equal(cleanResult('list', { entries: Array(MAX_ENTRIES + 1).fill({ name: 'a', type: 'file' }) }), null);
  assert.equal(cleanResult('list', { entries: [{ name: 'a/b', type: 'file' }] }), null);
  assert.equal(cleanResult('list', { entries: [{ name: 'a', type: 'link' }] }), null);
  assert.deepEqual(cleanResult('read', { text: 'abc' }), { text: 'abc', size: 3, truncated: false });
  assert.equal(cleanResult('read', { text: 5 }), null);
  assert.equal(cleanResult('move', { text: 'a' }), null);
});

test('202701030001 keeps dua_computer_reads service_role only, follows its computer, and its rollback drops it', async () => {
  const sql = (await readFile(MIGRATIONS + '202701030001_dua_computer_reads.sql', 'utf8')).replace(/^\s*--.*$/gm, '');
  assert.match(sql, /create table public\.dua_computer_reads/);
  assert.match(sql, /references public\.dua_computers\(id\) on delete cascade/);
  assert.match(sql, /references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /revoke all on public\.dua_computer_reads from public, anon, authenticated;/);
  assert.match(sql, /grant all on public\.dua_computer_reads to service_role;/);
  assert.doesNotMatch(sql, /create\s+policy/i, 'no policy: no app token can reach a row');
  assert.doesNotMatch(sql, /alter table public\.dua_computers|drop /i, 'dua_computers itself is not changed');
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202701030001_dua_computer_reads.rollback.sql', 'utf8');
  assert.match(rollback, /drop table if exists public\.dua_computer_reads;/);
  assert.doesNotMatch(rollback, /dua_computers;/);
});

test('heartbeat returns optional Realtime wakeup config with high-entropy topic and never leaks service_role', async () => {
  const fake = supabase();
  const beat = await send(fake, '/api/computers/heartbeat', { method: 'POST', token: TOKEN, body: { folders: ['Projects'] } });
  assert.equal(beat.status, 200);
  const body = await beat.json();
  assert.equal(body.wakeup.url, 'wss://proj.supabase.co/realtime/v1/websocket');
  assert.equal(body.wakeup.anonKey, env.SUPABASE_ANON_KEY);
  assert.match(body.wakeup.topic, /^dua-wakeup-[A-Za-z0-9_-]{43}$/);
  const serialized = JSON.stringify(body);
  assert.ok(!serialized.includes(SERVICE), 'service_role key never leaves the server');
  assert.ok(!serialized.includes(tokenHash(TOKEN)), 'token_hash never leaves the server');

  const noAnon = await handleService(
    request('/api/computers/heartbeat', { method: 'POST', token: TOKEN, body: { folders: ['Projects'] } }),
    { env: { ...env, SUPABASE_ANON_KEY: '' }, fetcher: fake.fetcher },
  );
  assert.equal(noAnon.status, 200);
  assert.equal((await noAnon.json()).wakeup, undefined, 'wakeup is omitted when anon key is not configured');
});

test('readFiles broadcasts an empty wakeup, resolves via in-process saveRead notification without DB polling, and throttles cleanup', async () => {
  const freshOwner = '33333333-3333-4333-8333-333333333333';
  const fake = supabase({
    ownerId: freshOwner,
    onBroadcast: payload => {
      if (payload.messages?.[0]?.event !== 'wakeup') return;
      queueMicrotask(async () => {
        const next = await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} });
        const { reads } = await next.json();
        for (const read of reads) {
          await send(fake, `/api/computers/reads/${read.id}`, {
            method: 'POST', token: TOKEN, body: { result: { text: 'fast wakeup', size: 11, truncated: false } },
          });
        }
      });
    },
  });

  const first = await files(fake, { action: 'read', folder: 'Projects', path: 'plan.txt' });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).text, 'fast wakeup');
  assert.equal(fake.broadcasts.length, 1);
  assert.equal(fake.broadcasts[0].messages[0].event, 'wakeup');
  assert.deepEqual(fake.broadcasts[0].messages[0].payload, {}, 'wakeup broadcast carries empty payload only');
  assert.equal(fake.tables.dua_computer_reads.length, 0, 'read row deleted after returning');

  const pollingGets = fake.calls.filter(c => c.method === 'GET' && c.path.startsWith('/rest/v1/dua_computer_reads?select=status'));
  assert.equal(pollingGets.length, 0, 'in-process saveRead notification avoids DB polling GETs');

  const second = await files(fake, { action: 'read', folder: 'Projects', path: 'plan.txt' });
  assert.equal(second.status, 200);
  const staleDeletes = fake.calls.filter(c => c.method === 'DELETE' && c.path.includes('created_at=lt.'));
  assert.equal(staleDeletes.length, 1, 'stale-row DELETE is throttled across repeated readFiles calls');
});

test('presence probe wakes an idle computer for GET /api/computers and POST /api/computers/:id/files', async () => {
  const fake = supabase({
    online: false,
    onBroadcast: payload => {
      const event = payload.messages?.[0]?.event;
      if (event === 'probe') {
        assert.deepEqual(payload.messages[0].payload, {}, 'probe broadcast carries empty payload only');
        queueMicrotask(() => send(fake, '/api/computers/heartbeat', { method: 'POST', token: TOKEN, body: { folders: ['Projects'] } }));
      } else if (event === 'wakeup') {
        queueMicrotask(async () => {
          const next = await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} });
          const { reads } = await next.json();
          for (const read of reads) {
            await send(fake, `/api/computers/reads/${read.id}`, {
              method: 'POST', token: TOKEN, body: { result: { entries: [{ name: 'a.txt', type: 'file', size: 1 }], truncated: false } },
            });
          }
        });
      }
    },
  });

  const listed = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(listed.computers.length, 1);
  assert.equal(listed.computers[0].online, true, 'idle computer woke up on presence probe');

  // Simulate another idle period past ONLINE_SECONDS, then verify readFiles probes before queuing.
  fake.tables.dua_computers[0].last_seen_at = new Date(Date.now() - (ONLINE_SECONDS + 60) * 1000).toISOString();
  const res = await files(fake, { action: 'list', folder: 'Projects', path: '' });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).entries, [{ name: 'a.txt', type: 'file', size: 1 }]);
  assert.equal(fake.tables.dua_computer_reads.length, 0);
});

test('POST /api/computers/reads/next executes one Supabase RPC call (and falls back cleanly on 404)', async () => {
  const fake = supabase();
  fake.tables.dua_computer_reads.push({
    id: '00000000-0000-4000-8000-0000000000f1', owner_id: OWNER_ID, computer_id: COMPUTER_ID,
    kind: 'read', folder: 'Projects', path: 'one.txt', status: 'queued', created_at: new Date().toISOString(),
  });
  fake.calls.length = 0;
  const res = await send(fake, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).reads, [{ id: '00000000-0000-4000-8000-0000000000f1', kind: 'read', folder: 'Projects', path: 'one.txt' }]);
  assert.equal(fake.calls.length, 1, 'nextReads executes at most one Supabase call');
  assert.equal(fake.calls[0].path, '/rest/v1/rpc/dua_computer_claim_reads');

  // Unknown token also takes at most one Supabase call and returns 401.
  fake.calls.length = 0;
  const denied = await send(fake, '/api/computers/reads/next', { method: 'POST', token: 'duapc_' + 'z'.repeat(43), body: {} });
  assert.equal(denied.status, 401);
  assert.equal(fake.calls.length, 1);

  // Pre-migration 404 fallback still claims queued reads.
  const legacy = supabase({ rpcMissing: true });
  legacy.tables.dua_computer_reads.push({
    id: '00000000-0000-4000-8000-0000000000f2', owner_id: OWNER_ID, computer_id: COMPUTER_ID,
    kind: 'list', folder: 'Projects', path: '', status: 'queued', created_at: new Date().toISOString(),
  });
  const fallback = await send(legacy, '/api/computers/reads/next', { method: 'POST', token: TOKEN, body: {} });
  assert.equal(fallback.status, 200);
  assert.deepEqual((await fallback.json()).reads, [{ id: '00000000-0000-4000-8000-0000000000f2', kind: 'list', folder: 'Projects', path: '' }]);
});

test('POST /api/computers/heartbeat claims and returns waiting reads in one Supabase call', async () => {
  const fake = supabase();
  fake.tables.dua_computer_reads.push({
    id: '00000000-0000-4000-8000-0000000000f3', owner_id: OWNER_ID, computer_id: COMPUTER_ID,
    kind: 'read', folder: 'Projects', path: 'wake.txt', status: 'queued', created_at: new Date().toISOString(),
  });
  fake.calls.length = 0;
  const beat = await send(fake, '/api/computers/heartbeat', { method: 'POST', token: TOKEN, body: { folders: ['Projects'] } });
  assert.equal(beat.status, 200);
  const body = await beat.json();
  assert.equal(body.computer.online, true);
  assert.deepEqual(body.reads, [{ id: '00000000-0000-4000-8000-0000000000f3', kind: 'read', folder: 'Projects', path: 'wake.txt' }]);
  assert.equal(fake.calls.length, 1, 'heartbeat updates computer and claims reads in one Supabase call');
  assert.equal(fake.calls[0].path, '/rest/v1/rpc/dua_computer_heartbeat_and_claim');

  // Second heartbeat does not re-claim the already-sent read.
  const second = await send(fake, '/api/computers/heartbeat', { method: 'POST', token: TOKEN, body: { folders: ['Projects'] } });
  assert.deepEqual((await second.json()).reads, []);
});

test('after explicit disconnect, GET /api/computers is offline and readFiles returns 409 immediately without probing or queuing', async () => {
  const fake = supabase({ online: true });
  const disc = await send(fake, '/api/computers/disconnect', { method: 'POST', token: TOKEN, body: {} });
  assert.equal(disc.status, 200);
  assert.equal((await disc.json()).computer.online, false);

  const started = Date.now();
  const listed = await (await send(fake, '/api/computers', { token: 'owner-token' })).json();
  assert.equal(listed.computers[0].online, false);
  const res = await files(fake, { action: 'list', folder: 'Projects', path: '' });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 409);
  assert.equal((await res.json()).offline, true);
  assert.equal(fake.broadcasts.length, 0, 'explicitly disconnected computer is not probed over Realtime');
  assert.equal(fake.tables.dua_computer_reads.length, 0, 'nothing is queued when disconnected');
  assert.ok(elapsed < 500, `expected immediate 409 without probe wait, got ${elapsed}ms`);
});
