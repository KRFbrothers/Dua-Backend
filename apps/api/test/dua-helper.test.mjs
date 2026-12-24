// Dua helper (apps/dua-helper/dua-helper.mjs), Phase 1: pairs with a code, keeps folder paths local and
// sends only folder names in heartbeats. A fake fetch stands in for dua-api; settings go to a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanCode, cleanName, checkServer, platformName, pair, share, unshare, heartbeat, disconnect, abortableSleep,
  run, serveReads, status, forget, loadConfig, main,
  createIdleController, MAX_FOLDERS, HEARTBEAT_SECONDS, DEEP_IDLE_HEARTBEAT_SECONDS,
  BURST_POLL_SECONDS, BURST_WINDOW_MS, WARM_POLL_SECONDS, WARM_WINDOW_MS,
} from '../../dua-helper/dua-helper.mjs';
import { cleanLabel, ONLINE_SECONDS, READ_WAIT_MS } from '../src/core/computers.mjs';
import { normalizeInviteCode } from '../src/core/members.mjs';

const TOKEN = 'duapc_' + 'A'.repeat(43);
const SERVER = 'https://dua.test';

async function tempHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'dua-helper-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, home: join(root, 'settings') };
}

function fakeServer(reply = () => Response.json({ computer: { id: 'c1', name: 'Fareed PC', platform: 'linux' }, token: TOKEN }, { status: 201 })) {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url: String(url), method: init.method, auth: init.headers.authorization ?? null, body: JSON.parse(init.body) });
    return reply(String(url), init);
  };
  return { fetcher, calls };
}

async function paired(t) {
  const place = await tempHome(t);
  const server = fakeServer();
  const result = await pair('dua-7k3p-qx9m', { name: 'Fareed PC', server: SERVER, home: place.home, fetcher: server.fetcher, platform: 'linux' });
  assert.equal(result.ok, true, result.message);
  return place;
}

test('the helper rules match the server: platform, name, code and heartbeat timing', () => {
  assert.equal(platformName('win32'), 'windows');
  assert.equal(platformName('darwin'), 'macos');
  assert.equal(platformName('linux'), 'linux');
  assert.equal(platformName('aix'), null);
  for (const raw of ['Fareed/PC\\home', 'a\u0007b', ' '.repeat(5), 'x'.repeat(200)]) {
    assert.ok(cleanLabel(cleanName(raw), 80), `server accepts the cleaned name of ${JSON.stringify(raw)}`);
  }
  assert.equal(cleanCode(' dua 7k3p-qx9m '), 'DUA-7K3P-QX9M');
  assert.equal(normalizeInviteCode(cleanCode('7K3PQX9M')), '7K3PQX9M');
  assert.equal(cleanCode('DUA-1234-5678'), null, 'the code alphabet has no 1');
  assert.ok(HEARTBEAT_SECONDS * 2 < ONLINE_SECONDS, 'one missed heartbeat does not show the computer as off');
  assert.ok(DEEP_IDLE_HEARTBEAT_SECONDS < ONLINE_SECONDS, 'deep idle check-ins do not mark the computer offline prematurely');
  assert.ok(WARM_POLL_SECONDS * 1000 < READ_WAIT_MS, 'warm polling interval stays below server READ_WAIT_MS');
  assert.equal(checkServer('https://dua.test/'), 'https://dua.test');
  assert.equal(checkServer('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(checkServer('http://dua.example.com'), null, 'plain http only for this machine');
  assert.equal(checkServer('https://user:pass@dua.test'), null);
});

test('pair sends the code, name and platform, saves the token privately and never prints it', async t => {
  const { home } = await tempHome(t);
  const server = fakeServer();
  const lines = [];
  const exit = await main(['pair', 'DUA-7K3P-QX9M', '--name', 'Fareed PC', '--server', SERVER], { log: line => lines.push(line), home, fetcher: server.fetcher });
  assert.equal(exit, 0);
  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].url, SERVER + '/api/computers/pair');
  assert.equal(server.calls[0].auth, null);
  assert.equal(server.calls[0].body.code, 'DUA-7K3P-QX9M');
  assert.equal(server.calls[0].body.name, 'Fareed PC');
  assert.ok(['windows', 'macos', 'linux'].includes(server.calls[0].body.platform));
  assert.ok(!lines.join('\n').includes(TOKEN), 'the token is never printed');
  const config = await loadConfig(home);
  assert.equal(config.token, TOKEN);
  assert.equal(config.computerId, 'c1');
  if (process.platform !== 'win32') assert.equal((await stat(join(home, 'config.json'))).mode & 0o777, 0o600);
  const again = await pair('DUA-7K3P-QX9M', { server: SERVER, home, fetcher: server.fetcher, platform: 'linux' });
  assert.equal(again.ok, false, 'an already linked computer does not pair twice');
  assert.equal(server.calls.length, 1);
});

test('pair refuses a bad code, a plain http server and a used code, and saves nothing', async t => {
  const { home } = await tempHome(t);
  const server = fakeServer(() => Response.json({ error: 'That code is used or expired. Make a new one in the app.' }, { status: 403 }));
  assert.equal((await pair('hello', { server: SERVER, home, fetcher: server.fetcher, platform: 'linux' })).ok, false);
  assert.equal((await pair('DUA-7K3P-QX9M', { server: 'http://dua.example.com', home, fetcher: server.fetcher, platform: 'linux' })).ok, false);
  assert.equal(server.calls.length, 0);
  const used = await pair('DUA-7K3P-QX9M', { server: SERVER, home, fetcher: server.fetcher, platform: 'linux' });
  assert.equal(used.ok, false);
  assert.match(used.message, /used or expired/);
  assert.equal(await loadConfig(home), null);
});

test('share keeps the path on this computer and the heartbeat sends folder names only', async t => {
  const { root, home } = await paired(t);
  const projects = join(root, 'Work', 'Projects');
  const notes = join(root, 'Notes');
  await mkdir(projects, { recursive: true });
  await mkdir(notes);
  await writeFile(join(projects, 'secret.txt'), 'never sent');
  await writeFile(join(root, 'file.txt'), 'x');
  assert.equal((await share(projects, { home })).ok, true);
  assert.equal((await share(notes, { home })).ok, true);
  assert.equal((await share(projects, { home })).ok, true, 'sharing twice is fine');
  assert.equal((await share(join(root, 'file.txt'), { home })).ok, false, 'a file is not a folder');
  assert.equal((await share(join(root, 'missing'), { home })).ok, false);

  const server = fakeServer(() => Response.json({ computer: { id: 'c1' } }));
  const beat = await heartbeat({ home, fetcher: server.fetcher });
  assert.equal(beat.ok, true);
  assert.equal(server.calls[0].url, SERVER + '/api/computers/heartbeat');
  assert.equal(server.calls[0].auth, 'Bearer ' + TOKEN);
  assert.deepEqual(server.calls[0].body, { folders: ['Projects', 'Notes'] });
  const sent = JSON.stringify(server.calls[0].body);
  assert.ok(!sent.includes(root) && !/[/\\]/.test(sent), 'no path and no file content leaves the computer');
  assert.ok(!sent.includes('never sent'));
  assert.match((await status({ home })).message, /Projects/);

  assert.equal((await unshare('Notes', { home })).ok, true);
  await heartbeat({ home, fetcher: server.fetcher });
  assert.deepEqual(server.calls[1].body, { folders: ['Projects'] });
  assert.equal((await unshare('Nothing', { home })).ok, false);
});

test(`share stops at ${MAX_FOLDERS} folders`, async t => {
  const { root, home } = await paired(t);
  for (let i = 0; i < MAX_FOLDERS; i++) {
    const folder = join(root, `f${i}`);
    await mkdir(folder);
    assert.equal((await share(folder, { home })).ok, true);
  }
  const extra = join(root, 'extra');
  await mkdir(extra);
  assert.equal((await share(extra, { home })).ok, false);
});

test('run keeps going through a network error and stops when the computer is removed', async t => {
  const { home } = await paired(t);
  let count = 0;
  const fetcher = async () => {
    count += 1;
    if (count === 1) throw new TypeError('fetch failed');
    if (count === 2) return Response.json({ computer: { id: 'c1' } });
    return Response.json({ error: 'This computer is not linked. Pair it again.' }, { status: 401 });
  };
  const waits = [];
  const lines = [];
  const result = await run({ home, fetcher, log: line => lines.push(line), sleep: async ms => { waits.push(ms); } });
  assert.equal(result.stop, true);
  assert.equal(result.ok, false);
  assert.equal(count, 3);
  assert.deepEqual(waits, [HEARTBEAT_SECONDS * 1000, HEARTBEAT_SECONDS * 1000]);
  assert.match(lines.at(-1), /removed in the app/);
});

test('forget deletes the local link, and damaged settings are reported, not used', async t => {
  const { home } = await paired(t);
  assert.equal((await forget({ home })).ok, true);
  assert.equal(await loadConfig(home), null);
  await writeFile(join(home, 'config.json'), JSON.stringify({ server: 'http://evil.example', token: TOKEN }));
  await assert.rejects(loadConfig(home), /damaged/);
  const raw = await readFile(join(home, 'config.json'), 'utf8');
  assert.match(raw, /evil/, 'loadConfig only reads');
});

function createFakeWebSocketClass() {
  const sockets = [];
  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dispatchEvent(new Event('close'));
    }
    open() { this.dispatchEvent(new Event('open')); }
    ackJoin() {
      const join = this.sent.find(msg => msg.event === 'phx_join');
      assert.ok(join, 'expected phx_join before ackJoin');
      this.dispatchEvent(Object.assign(new Event('message'), {
        data: JSON.stringify({ topic: join.topic, event: 'phx_reply', payload: { status: 'ok', response: {} }, ref: join.ref }),
      }));
    }
    deliverBroadcast(eventName, payload = {}) {
      const join = this.sent.find(msg => msg.event === 'phx_join');
      this.dispatchEvent(Object.assign(new Event('message'), {
        data: JSON.stringify({ topic: join.topic, event: 'broadcast', payload: { type: 'broadcast', event: eventName, payload }, ref: null }),
      }));
    }
    drop() { this.close(); }
  }
  return { FakeWebSocket, sockets };
}

test('loadConfig caches config.json in memory and reloads only when mtime changes', async t => {
  const { home } = await paired(t);
  let reads = 0;
  const spyRead = (...args) => { reads += 1; return readFile(...args); };

  const first = await loadConfig(home, { readFile: spyRead });
  const second = await loadConfig(home, { readFile: spyRead });
  assert.equal(reads, 1, 'unchanged mtime reuses cached config without re-reading disk');
  assert.deepEqual(first, second);

  // Mutating the returned object must not corrupt the cached copy.
  first.folders.push({ name: 'Mutated', path: '/tmp/mutated' });
  const third = await loadConfig(home, { readFile: spyRead });
  assert.equal(reads, 1);
  assert.deepEqual(third.folders, []);

  // Touching config.json with a newer mtime triggers a reload.
  const file = join(home, 'config.json');
  const nextTime = new Date(Date.now() + 5000);
  await utimes(file, nextTime, nextTime);
  await loadConfig(home, { readFile: spyRead });
  assert.equal(reads, 2, 'changed mtime reloads config.json from disk');
});

test('Realtime wakeup mode stays silent while idle, wakes on wakeup/probe broadcasts, and answers reads', async t => {
  const { root, home } = await paired(t);
  const shared = join(root, 'Projects');
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'hello.txt'), 'hello realtime');
  assert.equal((await share(shared, { home })).ok, true);

  const wakeup = { url: 'wss://proj.supabase.co/realtime/v1/websocket', anonKey: 'sb_publishable_test', topic: 'dua-wakeup-' + 'x'.repeat(43) };
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  const calls = [];
  const readId = '11111111-1111-4111-8111-111111111111';
  let queued = [];
  let savedAnswer = null;

  const fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const body = JSON.parse(init.body);
    calls.push({ path, body });
    if (path === '/api/computers/heartbeat') return Response.json({ computer: { id: 'c1' }, wakeup });
    if (path === '/api/computers/reads/next') {
      const out = queued;
      queued = [];
      return Response.json({ reads: out });
    }
    if (path === `/api/computers/reads/${readId}`) {
      savedAnswer = body;
      return Response.json({ saved: true });
    }
    throw new Error('Unexpected path ' + path);
  };

  const controller = new AbortController();
  t.after(() => controller.abort());
  const running = main(['run'], { home, fetcher, WebSocket: FakeWebSocket, log: () => {}, signal: controller.signal });

  // Wait for startup heartbeat and WebSocket connection, then join the Realtime channel.
  for (let i = 0; i < 30 && sockets.length === 0; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(sockets.length, 1);
  assert.match(sockets[0].url, /apikey=sb_publishable_test/);
  sockets[0].open();
  sockets[0].ackJoin();

  // Idle period: zero /reads/next calls and zero additional /heartbeat calls.
  await new Promise(done => setTimeout(done, 80));
  assert.equal(calls.filter(c => c.path === '/api/computers/reads/next').length, 0, 'zero idle /reads/next calls');
  assert.equal(calls.filter(c => c.path === '/api/computers/heartbeat').length, 1, 'only the startup heartbeat while idle');

  // Probe broadcast triggers an immediate heartbeat.
  sockets[0].deliverBroadcast('probe', {});
  for (let i = 0; i < 30 && calls.filter(c => c.path === '/api/computers/heartbeat').length < 2; i++) {
    await new Promise(done => setTimeout(done, 10));
  }
  assert.equal(calls.filter(c => c.path === '/api/computers/heartbeat').length, 2, 'probe triggered immediate heartbeat');

  // Wakeup broadcast triggers immediate /reads/next and answers the queued read.
  queued.push({ id: readId, kind: 'read', folder: 'Projects', path: 'hello.txt' });
  sockets[0].deliverBroadcast('wakeup', {});
  for (let i = 0; i < 50 && !savedAnswer; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(savedAnswer?.result?.text, 'hello realtime');

  controller.abort();
  const exitCode = await running;
  assert.equal(exitCode, 0);
  assert.equal(sockets[0].closed, true);
});

test('serveReads falls back to adaptive HTTP polling when Realtime drops and pauses polling after reconnect', async t => {
  const { home } = await paired(t);
  const wakeup = { url: 'wss://proj.supabase.co/realtime/v1/websocket', anonKey: 'sb_publishable_test', topic: 'dua-wakeup-' + 'y'.repeat(43) };
  const { FakeWebSocket, sockets } = createFakeWebSocketClass();
  const delays = [];
  let nextCalls = 0;
  const controller = new AbortController();
  t.after(() => controller.abort());

  const fetcher = async url => {
    if (String(url).endsWith('/reads/next')) {
      nextCalls += 1;
      return Response.json({ reads: [] });
    }
    return Response.json({ saved: true });
  };

  const loop = serveReads({
    home,
    fetcher,
    log: () => {},
    signal: controller.signal,
    wakeup,
    WebSocket: FakeWebSocket,
    fallbackSchedule: [15, 30, 60],
    reconnectSchedule: [120],
    sleep: async ms => { delays.push(ms); await new Promise(done => setTimeout(done, ms)); },
  });

  // Connect and join: zero HTTP polls while healthy.
  for (let i = 0; i < 20 && sockets.length === 0; i++) await new Promise(done => setTimeout(done, 5));
  sockets[0].open();
  sockets[0].ackJoin();
  await new Promise(done => setTimeout(done, 30));
  assert.equal(nextCalls, 0);

  // Drop socket -> adaptive fallback polling begins with increasing backoff delays.
  sockets[0].drop();
  for (let i = 0; i < 40 && delays.length < 2; i++) await new Promise(done => setTimeout(done, 10));
  assert.ok(nextCalls >= 2, 'fallback HTTP polling ran while disconnected');
  assert.equal(delays[0], 15);
  assert.equal(delays[1], 30);

  // Wait for reconnect socket to be created, open and join -> polling pauses again.
  for (let i = 0; i < 40 && sockets.length < 2; i++) await new Promise(done => setTimeout(done, 10));
  assert.equal(sockets.length, 2, 'Realtime client reconnected');
  sockets[1].open();
  sockets[1].ackJoin();
  await new Promise(done => setTimeout(done, 30));
  const callsAfterReconnect = nextCalls;
  await new Promise(done => setTimeout(done, 80));
  assert.equal(nextCalls, callsAfterReconnect, 'HTTP polling paused again after Realtime recovered');

  controller.abort();
  await loop;
});

test('serveReads reads unchanged config.json once on startup and picks up share/unshare changes on the next check', async t => {
  const { root, home } = await paired(t);
  const alpha = join(root, 'Alpha');
  await mkdir(alpha, { recursive: true });
  await writeFile(join(alpha, 'note.txt'), 'picked up');

  let diskReads = 0;
  const spyRead = (...args) => { diskReads += 1; return readFile(...args); };
  let polls = 0;
  const savedAnswers = [];
  const readId1 = '11111111-1111-4111-8111-111111111112';
  const readId2 = '11111111-1111-4111-8111-111111111113';

  const fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/computers/reads/next') {
      polls += 1;
      if (polls <= 3) return Response.json({ reads: [] });
      if (polls === 4) {
        return Response.json({ reads: [{ id: readId1, kind: 'read', folder: 'Alpha', path: 'note.txt' }] });
      }
      if (polls === 5) {
        return Response.json({ reads: [{ id: readId2, kind: 'read', folder: 'Alpha', path: 'note.txt' }] });
      }
      return Response.json({ error: 'gone' }, { status: 401 });
    }
    savedAnswers.push(JSON.parse(init.body));
    return Response.json({ saved: true });
  };

  await serveReads({
    home,
    fetcher,
    log: () => {},
    readFile: spyRead,
    sleep: async () => {
      // Share before poll 4; unshare before poll 5.
      if (polls === 3) assert.equal((await share(alpha, { home })).ok, true);
      if (polls === 4) assert.equal((await unshare('Alpha', { home })).ok, true);
    },
  });
  // Poll 1 reads config.json once; polls 2-3 reuse cache (0 disk reads);
  // share before poll 4 invalidates cache -> poll 4 reloads (2nd disk read);
  // unshare before poll 5 invalidates cache -> poll 5 reloads (3rd disk read);
  // poll 6 reuses cache (0 extra disk reads).
  assert.equal(diskReads, 3, 'unchanged ticks perform zero disk reads; share and unshare trigger reloads');
  assert.equal(savedAnswers[0]?.result?.text, 'picked up', 'newly shared folder is picked up on next check');
  assert.match(savedAnswers[1]?.error ?? '', /not shared/, 'unshared folder is refused on next check');
});

test('idle backoff transitions from 2s burst to 15s warm to 20m deep idle and resets to 2s burst on read or heartbeat', async t => {
  const { root, home } = await paired(t);
  const shared = join(root, 'Projects');
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'wake.txt'), 'woken by heartbeat');
  assert.equal((await share(shared, { home })).ok, true);

  let clock = 1_000_000;
  const now = () => clock;
  const idle = createIdleController({ now });

  // Verify controller transitions across all three tiers.
  assert.equal(idle.tier(), 'burst');
  assert.equal(idle.readPollMs(), BURST_POLL_SECONDS * 1000);
  assert.equal(idle.heartbeatMs(), HEARTBEAT_SECONDS * 1000);

  clock += BURST_WINDOW_MS;
  assert.equal(idle.tier(), 'warm');
  assert.equal(idle.readPollMs(), WARM_POLL_SECONDS * 1000);
  assert.equal(idle.heartbeatMs(), HEARTBEAT_SECONDS * 1000);

  clock += WARM_WINDOW_MS;
  assert.equal(idle.tier(), 'deep_idle');
  assert.equal(idle.readPollMs(), null, 'read polling pauses in deep idle');
  assert.equal(idle.heartbeatMs(), DEEP_IDLE_HEARTBEAT_SECONDS * 1000, 'heartbeat relaxes to 20 minutes in deep idle');

  // Verify serveReads transitions burst -> warm -> resets to burst on warm read -> warm -> deep_idle pause -> wakes on heartbeat read.
  clock = 2_000_000;
  const sharedIdle = createIdleController({ now });
  const pollDelays = [];
  const heartbeatDelays = [];
  const savedAnswers = [];
  const warmReadId = '22222222-2222-4222-8222-222222222221';
  const wakeReadId = '22222222-2222-4222-8222-222222222222';
  let nextCount = 0;
  let beatCount = 0;
  const controller = new AbortController();
  t.after(() => controller.abort());

  let deepIdleReached;
  const deepIdlePromise = new Promise(resolve => { deepIdleReached = resolve; });

  const fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/computers/reads/next') {
      nextCount += 1;
      // After entering warm (poll 3), deliver a read to verify immediate reset to 2s burst.
      if (nextCount === 3) {
        return Response.json({ reads: [{ id: warmReadId, kind: 'read', folder: 'Projects', path: 'wake.txt' }] });
      }
      return Response.json({ reads: [] });
    }
    if (path === '/api/computers/heartbeat') {
      beatCount += 1;
      if (beatCount === 2) {
        // Deep-idle check-in returns a waiting read directly.
        return Response.json({
          computer: { id: 'c1' },
          reads: [{ id: wakeReadId, kind: 'read', folder: 'Projects', path: 'wake.txt' }],
        });
      }
      return Response.json({ computer: { id: 'c1' }, reads: [] });
    }
    savedAnswers.push({ path, body: JSON.parse(init.body) });
    return Response.json({ saved: true });
  };

  const readsLoop = serveReads({
    home,
    fetcher,
    log: () => {},
    signal: controller.signal,
    idle: sharedIdle,
    sleep: async ms => {
      pollDelays.push(ms);
      if (pollDelays.length === 1) {
        // Advance past burst window into warm.
        clock += BURST_WINDOW_MS;
      } else if (pollDelays.length === 2) {
        // Stay in warm for poll 3 (which receives warmReadId and resets to burst).
        clock += ms;
      } else if (pollDelays.length === 3) {
        // After warm read reset to 2s burst, jump all the way into deep_idle.
        clock += BURST_WINDOW_MS + WARM_WINDOW_MS;
        deepIdleReached();
      } else {
        // Woken from deep_idle back into burst -> stop test.
        controller.abort();
      }
    },
  });

  await deepIdlePromise;
  // Let serveReads enter its deep_idle wait.
  await new Promise(done => setTimeout(done, 10));
  const pollsBeforeDeepIdle = nextCount;

  // Run two heartbeats while in deep_idle: beat 1 sleeps 20 min, beat 2 returns wakeReadId and wakes serveReads into 2s burst.
  const beatLoop = run({
    home,
    fetcher,
    log: () => {},
    signal: controller.signal,
    idle: sharedIdle,
    sleep: async ms => {
      heartbeatDelays.push(ms);
      if (heartbeatDelays.length === 1) {
        // Still no extra read polls occurred during deep idle.
        assert.equal(nextCount, pollsBeforeDeepIdle, 'zero read polls while paused in deep idle');
        clock += ms;
      } else {
        // Wait briefly for woken serveReads to record its new burst delay and abort.
        await new Promise(done => setTimeout(done, 20));
        controller.abort();
      }
    },
  });

  await Promise.all([readsLoop, beatLoop]);

  // Burst (2s) -> Warm (15s) -> Reset to Burst (2s) after warm read -> Woken into Burst (2s) after heartbeat read.
  assert.deepEqual(pollDelays, [
    BURST_POLL_SECONDS * 1000,
    WARM_POLL_SECONDS * 1000,
    BURST_POLL_SECONDS * 1000,
    BURST_POLL_SECONDS * 1000,
  ]);
  // Beat 1 in deep_idle slept 20 min; Beat 2 delivered a read and reset heartbeat back to 60 s.
  assert.deepEqual(heartbeatDelays, [
    DEEP_IDLE_HEARTBEAT_SECONDS * 1000,
    HEARTBEAT_SECONDS * 1000,
  ]);
  assert.equal(savedAnswers.length, 2, 'both the warm read and the heartbeat-delivered read were answered');
  assert.equal(savedAnswers[1].body.result.text, 'woken by heartbeat');
});

test('abortableSleep resolves immediately when its AbortSignal fires', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const sleeping = abortableSleep(60_000, controller.signal);
  setTimeout(() => controller.abort(), 15);
  await sleeping;
  assert.ok(Date.now() - started < 500, 'abortableSleep woke up immediately on abort');

  const already = new AbortController();
  already.abort();
  const started2 = Date.now();
  await abortableSleep(60_000, already.signal);
  assert.ok(Date.now() - started2 < 100);
});

test('remote unlink (401 in serveReads) stops run immediately without waiting 60s and prints removal message', async t => {
  const { home } = await paired(t);
  const logs = [];
  const calls = [];
  const fetcher = async url => {
    const path = new URL(String(url)).pathname;
    calls.push(path);
    if (path === '/api/computers/heartbeat') return Response.json({ computer: { id: 'c1' } });
    if (path === '/api/computers/reads/next') return Response.json({ error: 'removed' }, { status: 401 });
    throw new Error('Unexpected path ' + path);
  };

  const started = Date.now();
  const exitCode = await main(['run'], { home, fetcher, log: line => logs.push(line) });
  const elapsed = Date.now() - started;

  assert.equal(exitCode, 1);
  assert.ok(elapsed < 1000, `expected immediate shutdown on 401, took ${elapsed}ms`);
  assert.ok(logs.some(line => /removed in the app/.test(line)), 'prints removed-computer message');
  assert.ok(!calls.includes('/api/computers/disconnect'), 'does not call disconnect after 401 unlink');
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  test(`${sig} drains an in-flight read response, calls disconnect, and exits cleanly`, async t => {
    const { root, home } = await paired(t);
    const shared = join(root, 'Projects');
    await mkdir(shared, { recursive: true });
    await writeFile(join(shared, 'note.txt'), 'graceful drain content');
    assert.equal((await share(shared, { home })).ok, true);

    const readId = '11111111-1111-4111-8111-111111111111';
    const logs = [];
    const calls = [];
    let releaseSave;
    let saveStartedResolve;
    const saveStarted = new Promise(resolve => { saveStartedResolve = resolve; });
    let savedBody = null;
    let nextCalls = 0;

    const fetcher = async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(init.body);
      calls.push({ path, body });
      if (path === '/api/computers/heartbeat') return Response.json({ computer: { id: 'c1' } });
      if (path === '/api/computers/reads/next') {
        nextCalls += 1;
        if (nextCalls === 1) return Response.json({ reads: [{ id: readId, kind: 'read', folder: 'Projects', path: 'note.txt' }] });
        return Response.json({ reads: [] });
      }
      if (path === `/api/computers/reads/${readId}`) {
        savedBody = body;
        saveStartedResolve();
        await new Promise((resolve, reject) => {
          releaseSave = resolve;
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return Response.json({ saved: true });
      }
      if (path === '/api/computers/disconnect') {
        return Response.json({ computer: { id: 'c1', online: false }, disconnected: true });
      }
      throw new Error('Unexpected path ' + path);
    };

    const forcedExits = [];
    const running = main(['run'], {
      home,
      fetcher,
      log: line => logs.push(line),
      shutdownGraceMs: 2_000,
      disconnectTimeoutMs: 1_000,
      exit: code => forcedExits.push(code),
    });

    await saveStarted;
    process.emit(sig, sig);
    // Give the event loop a tick to verify the in-flight save was NOT aborted by the first signal.
    await new Promise(done => setTimeout(done, 30));
    releaseSave();

    const exitCode = await running;
    assert.equal(exitCode, 0);
    assert.deepEqual(forcedExits, [], 'clean shutdown does not force-exit');
    assert.equal(savedBody?.result?.text, 'graceful drain content');
    assert.equal(nextCalls, 1, 'no new /reads/next calls after termination signal');
    assert.equal(calls.filter(c => c.path === '/api/computers/disconnect').length, 1, 'calls explicit disconnect');
    assert.ok(logs.some(line => /Dua shows this computer as off/.test(line)));
  });
}

test('sending SIGINT twice exits immediately without waiting for the grace period', async t => {
  const { root, home } = await paired(t);
  const shared = join(root, 'Projects');
  await mkdir(shared, { recursive: true });
  await writeFile(join(shared, 'note.txt'), 'slow save');
  assert.equal((await share(shared, { home })).ok, true);

  const readId = '11111111-1111-4111-8111-111111111111';
  let saveStartedResolve;
  const saveStarted = new Promise(resolve => { saveStartedResolve = resolve; });

  const fetcher = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/computers/heartbeat') return Response.json({ computer: { id: 'c1' } });
    if (path === '/api/computers/reads/next') {
      return Response.json({ reads: [{ id: readId, kind: 'read', folder: 'Projects', path: 'note.txt' }] });
    }
    if (path === `/api/computers/reads/${readId}`) {
      saveStartedResolve();
      await new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      return Response.json({ saved: true });
    }
    return Response.json({ disconnected: true });
  };

  const forcedExits = [];
  const running = main(['run'], {
    home,
    fetcher,
    log: () => {},
    shutdownGraceMs: 10_000,
    disconnectTimeoutMs: 10_000,
    exit: code => forcedExits.push(code),
  });

  await saveStarted;
  const started = Date.now();
  process.emit('SIGINT', 'SIGINT');
  process.emit('SIGINT', 'SIGINT');
  const exitCode = await running;
  const elapsed = Date.now() - started;

  assert.deepEqual(forcedExits, [130]);
  assert.equal(exitCode, 130);
  assert.ok(elapsed < 500, `second signal exited immediately instead of waiting for grace period (${elapsed}ms)`);
});

test('disconnect times out quickly when the server is unreachable so shutdown never hangs', async t => {
  const { home } = await paired(t);
  const hangingFetcher = async (_url, init) => new Promise((_resolve, reject) => {
    const socket = setTimeout(() => reject(new Error('never')), 5_000);
    init.signal?.addEventListener('abort', () => { clearTimeout(socket); reject(new Error('timeout')); }, { once: true });
  });

  const started = Date.now();
  const result = await disconnect({ home, fetcher: hangingFetcher, timeoutMs: 60 });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.match(result.message, /Could not reach Dua/);
  assert.ok(elapsed < 500, `disconnect timed out promptly (${elapsed}ms)`);
});

test('share and unshare reject missing or whitespace-only arguments without changing config.json, while explicit "." still works', async t => {
  const { root, home } = await paired(t);
  const project = join(root, 'Projects');
  await mkdir(project, { recursive: true });
  assert.equal((await share(project, { home })).ok, true);
  const configFile = join(home, 'config.json');
  const before = await readFile(configFile, 'utf8');

  for (const blank of [undefined, null, '', '   ', '\t\n']) {
    const shareResult = await share(blank, { home });
    assert.equal(shareResult.ok, false);
    assert.match(shareResult.message, /Usage:\s*share FOLDER/);

    const unshareResult = await unshare(blank, { home });
    assert.equal(unshareResult.ok, false);
    assert.match(unshareResult.message, /Usage:\s*unshare NAME_OR_FOLDER/);
  }

  const shareLines = [];
  assert.equal(await main(['share'], { home, log: line => shareLines.push(line) }), 1);
  assert.match(shareLines.join('\n'), /Usage:\s*share FOLDER/);

  const unshareLines = [];
  assert.equal(await main(['unshare', '   '], { home, log: line => unshareLines.push(line) }), 1);
  assert.match(unshareLines.join('\n'), /Usage:\s*unshare NAME_OR_FOLDER/);

  assert.equal(await readFile(configFile, 'utf8'), before, 'config.json stays untouched on blank share/unshare');

  // Explicit relative path "." must continue to work when intentionally passed.
  const dotDir = join(root, 'CurrentDir');
  await mkdir(dotDir, { recursive: true });
  const prevCwd = process.cwd();
  try {
    process.chdir(dotDir);
    const sharedDot = await share('.', { home });
    assert.equal(sharedDot.ok, true, sharedDot.message);
    const afterShare = await loadConfig(home);
    assert.ok(afterShare.folders.some(entry => entry.name === 'CurrentDir'));

    const unsharedDot = await unshare('.', { home });
    assert.equal(unsharedDot.ok, true, unsharedDot.message);
    const afterUnshare = await loadConfig(home);
    assert.ok(!afterUnshare.folders.some(entry => entry.name === 'CurrentDir'));
  } finally {
    process.chdir(prevCwd);
  }
});

test('malformed JSON in config.json surfaces the damaged-settings recovery message across all commands', async t => {
  const { root, home } = await tempHome(t);
  await mkdir(home, { recursive: true });
  const folder = join(root, 'Docs');
  await mkdir(folder, { recursive: true });
  await writeFile(join(home, 'config.json'), '{not valid json', 'utf8');

  await assert.rejects(loadConfig(home), /damaged.*forget/i);

  const statusResult = await status({ home });
  assert.equal(statusResult.ok, false);
  assert.match(statusResult.message, /damaged.*forget/i);

  const pairResult = await pair('DUA-7K3P-QX9M', { home, server: SERVER, fetcher: async () => { throw new Error('should not fetch'); }, platform: 'linux' });
  assert.equal(pairResult.ok, false);
  assert.match(pairResult.message, /damaged.*forget/i);

  const shareResult = await share(folder, { home });
  assert.equal(shareResult.ok, false);
  assert.match(shareResult.message, /damaged.*forget/i);

  const unshareResult = await unshare('Docs', { home });
  assert.equal(unshareResult.ok, false);
  assert.match(unshareResult.message, /damaged.*forget/i);

  const beatResult = await heartbeat({ home, fetcher: async () => { throw new Error('should not fetch'); } });
  assert.equal(beatResult.ok, false);
  assert.equal(beatResult.stop, true);
  assert.match(beatResult.message, /damaged.*forget/i);

  const runLogs = [];
  const runResult = await run({ home, fetcher: async () => { throw new Error('should not fetch'); }, log: line => runLogs.push(line) });
  assert.equal(runResult.ok, false);
  assert.equal(runResult.stop, true);
  assert.match(runResult.message, /damaged.*forget/i);
  assert.match(runLogs.join('\n'), /damaged.*forget/i);

  const readsResult = await serveReads({ home, fetcher: async () => { throw new Error('should not fetch'); }, log: () => {} });
  assert.equal(readsResult.ok, false);
  assert.equal(readsResult.stop, true);
  assert.match(readsResult.message, /damaged.*forget/i);

  const cliLogs = [];
  const runExit = await main(['run'], { home, fetcher: async () => { throw new Error('should not fetch'); }, log: line => cliLogs.push(line) });
  assert.equal(runExit, 1);
  assert.match(cliLogs.join('\n'), /damaged.*forget/i);
});

test('pair catches offline network errors and 15-second timeouts with plain-language retry messages', async t => {
  const { home } = await tempHome(t);

  const offline = await pair('DUA-7K3P-QX9M', {
    server: SERVER,
    home,
    platform: 'linux',
    fetcher: async () => { throw new TypeError('fetch failed'); },
  });
  assert.equal(offline.ok, false);
  assert.match(offline.message, /could not reach Dua/i);
  assert.match(offline.message, /try again/i);
  assert.doesNotMatch(offline.message, /TypeError|fetch failed|at /);
  assert.equal(await loadConfig(home), null);

  const timedOut = await pair('DUA-7K3P-QX9M', {
    server: SERVER,
    home,
    platform: 'linux',
    fetcher: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); },
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.message, /timed out after 15 seconds/i);
  assert.match(timedOut.message, /try again/i);
  assert.doesNotMatch(timedOut.message, /DOMException|TimeoutError|at /);
  assert.equal(await loadConfig(home), null);
});

test('main catches unknown flags and flags with missing values, prints help text, and returns exit code 1', async t => {
  const { home } = await tempHome(t);
  for (const argv of [
    ['pair', 'DUA-7K3P-QX9M', '--nam', 'Fareed PC'],
    ['status', '-x'],
    ['pair', 'DUA-7K3P-QX9M', '--name'],
    ['pair', 'DUA-7K3P-QX9M', '--server'],
  ]) {
    const lines = [];
    const code = await main(argv, { home, log: line => lines.push(line) });
    assert.equal(code, 1, `expected exit 1 for ${argv.join(' ')}`);
    const output = lines.join('\n');
    assert.match(output, /Unknown option|argument missing|Invalid option value/i, `expected clear error for ${argv.join(' ')}`);
    assert.match(output, /pair CODE \[--name NAME\] \[--server URL\]/, `expected HELP text for ${argv.join(' ')}`);
    assert.match(output, /share FOLDER/, `expected HELP text for ${argv.join(' ')}`);
  }
});
