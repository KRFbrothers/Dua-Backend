// Dua helper (apps/dua-helper/dua-helper.mjs), Phase 1: pairs with a code, keeps folder paths local and
// sends only folder names in heartbeats. A fake fetch stands in for dua-api; settings go to a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanCode, cleanName, checkServer, platformName, pair, share, unshare, heartbeat, run, status, forget, loadConfig, main,
  MAX_FOLDERS, HEARTBEAT_SECONDS,
} from '../../dua-helper/dua-helper.mjs';
import { cleanLabel, ONLINE_SECONDS } from '../src/core/computers.mjs';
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
