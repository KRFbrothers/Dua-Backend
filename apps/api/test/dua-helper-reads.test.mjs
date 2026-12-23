// Dua helper, Phase 2 (apps/dua-helper/dua-helper.mjs): Dua AI lists a shared folder or reads one text file,
// read only. The path-safety checks on this computer are the main part: every read must stay inside the
// shared folder (symbolic links included), and keys, passwords and .git are never listed or read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import {
  answerRead, cleanRelative, isInside, isSecretName, listShared, readShared, run, serveReads, share, unshare,
  MAX_ENTRIES, MAX_STORED_TEXT, MAX_TEXT,
} from '../../dua-helper/dua-helper.mjs';
import { MAX_ENTRIES as SERVER_ENTRIES, MAX_TEXT as SERVER_TEXT, cleanResult } from '../src/core/computers.mjs';

const TOKEN = 'duapc_' + 'A'.repeat(43);
const READ_ID = '11111111-1111-4111-8111-111111111111';

/** A shared folder "Projects" next to a secret file outside it, with links that stay and links that leave. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dua-helper-reads-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shared = join(root, 'Projects');
  const outside = join(root, 'outside');
  await mkdir(join(shared, 'notes'), { recursive: true });
  await mkdir(join(shared, '.ssh'), { recursive: true });
  await mkdir(join(shared, '.git'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, 'private-notes.txt'), 'outside private');
  await writeFile(join(shared, 'readme.txt'), 'hello dua');
  await writeFile(join(shared, 'notes', 'plan.txt'), 'the plan');
  await writeFile(join(shared, '.env'), 'API_KEY=abc');
  await writeFile(join(shared, '.env.example'), 'API_KEY=');
  await writeFile(join(shared, 'id_rsa'), 'private');
  await writeFile(join(shared, 'server.pem'), 'private');
  await writeFile(join(shared, '.ssh', 'config'), 'private');
  await writeFile(join(shared, '.git', 'config'), 'private');
  await writeFile(join(shared, 'image.bin'), Buffer.from([1, 2, 0, 3, 4]));
  let links = true;
  try {
    await symlink(join(outside, 'private-notes.txt'), join(shared, 'leak-file.txt'));
    await symlink(outside, join(shared, 'leak-dir'));
    await symlink(join(shared, 'readme.txt'), join(shared, 'inside-link.txt'));
    await symlink(join(shared, '.env'), join(shared, 'env-link.txt'));
  } catch { links = false; }
  const config = { folders: [{ name: 'Projects', path: shared }] };
  return { root, shared, config, links };
}

const refusal = (promise, pattern) => assert.rejects(promise, error => {
  assert.match(error.message, pattern);
  assert.doesNotMatch(error.message, /dua-helper-reads|\/tmp\//, 'a refusal never shows a path from this computer');
  return true;
});

test('the helper caps match the server caps', () => {
  assert.equal(MAX_ENTRIES, SERVER_ENTRIES);
  assert.equal(MAX_TEXT, SERVER_TEXT);
});

test('cleanRelative refuses .., absolute paths, drives, control characters and, on Windows, devices and streams', () => {
  assert.deepEqual(cleanRelative(''), []);
  assert.deepEqual(cleanRelative('a\\b/./c.txt'), ['a', 'b', 'c.txt']);
  for (const bad of ['../x', 'a/../../x', '/etc/passwd', 'C:\\Windows', 'c:x', 'a\u0000b', 'a\nb', 'x'.repeat(1001), 'y'.repeat(256), 5]) {
    assert.throws(() => cleanRelative(bad), /not allowed|inside the shared folder/, String(bad).slice(0, 20));
  }
  for (const bad of ['CON', 'notes/nul.txt', 'COM1', 'file.txt:stream', 'name.']) {
    assert.throws(() => cleanRelative(bad, 'win32'), /not allowed/, bad);
  }
  assert.deepEqual(cleanRelative('con/file:x', 'linux'), ['con', 'file:x']);
});

test('isInside uses path parts, not a text prefix', () => {
  assert.equal(isInside('/a/Projects', '/a/Projects'), true);
  assert.equal(isInside('/a/Projects', '/a/Projects/x/y'), true);
  assert.equal(isInside('/a/Projects', '/a/Projects2/x'), false);
  assert.equal(isInside('/a/Projects', '/a'), false);
  assert.equal(isInside('/a/Projects', '/b'), false);
});

test('isSecretName hides keys, passwords and .git but keeps example files', () => {
  for (const name of ['.env', '.env.local', 'id_rsa', 'server.pem', 'a.KEY', '.npmrc', 'credentials.json', 'secrets.yml', 'cert.p12', 'keystore.properties']) {
    assert.equal(isSecretName(name, false), true, name);
  }
  for (const name of ['.env.example', '.env.sample', 'readme.txt', 'keyboard.txt', 'monkey.md']) assert.equal(isSecretName(name, false), false, name);
  for (const name of ['.ssh', '.aws', '.git', '.GNUPG']) assert.equal(isSecretName(name, true), true, name);
  assert.equal(isSecretName('src', true), false);
});

test('list shows files and folders, hides secrets and links that leave, and its answer fits the server', async t => {
  const { config, links } = await fixture(t);
  const top = await listShared(config, 'Projects', '');
  const names = top.entries.map(entry => entry.name);
  assert.deepEqual(names.slice(0, 1), ['notes']);
  assert.equal(top.entries[0].type, 'folder');
  assert.ok(names.includes('readme.txt') && names.includes('.env.example') && names.includes('image.bin'));
  for (const hidden of ['.env', 'id_rsa', 'server.pem', '.ssh', '.git']) assert.ok(!names.includes(hidden), hidden);
  if (links) {
    assert.ok(names.includes('inside-link.txt'));
    for (const hidden of ['leak-file.txt', 'leak-dir']) assert.ok(!names.includes(hidden), hidden);
  }
  assert.equal(top.entries.find(entry => entry.name === 'readme.txt').size, 9);
  assert.notEqual(cleanResult('list', top), null, 'the server accepts this list answer');
  const sub = await listShared(config, 'Projects', 'notes');
  assert.deepEqual(sub.entries, [{ name: 'plan.txt', type: 'file', size: 8 }]);
});

test('list refuses a leaving path, a secret folder, a file, an unknown folder and two folders with one name', async t => {
  const { config, shared, links } = await fixture(t);
  await refusal(listShared(config, 'Projects', '..'), /not allowed/);
  await refusal(listShared(config, 'Projects', '/etc'), /inside the shared folder/);
  await refusal(listShared(config, 'Projects', '.ssh'), /keys or passwords/);
  await refusal(listShared(config, 'Projects', 'notes/../.git'), /not allowed/);
  await refusal(listShared(config, 'Projects', 'readme.txt'), /That is a file/);
  await refusal(listShared(config, 'Projects', 'missing'), /not found/);
  await refusal(listShared(config, 'Other', ''), /not shared/);
  if (links) await refusal(listShared(config, 'Projects', 'leak-dir'), /leaves the shared folder/);
  await refusal(listShared({ folders: [...config.folders, { name: 'Projects', path: join(shared, 'notes') }] }, 'Projects', ''), /Two shared folders/);
  await refusal(listShared({ folders: [{ name: 'Gone', path: join(shared, 'nope') }] }, 'Gone', ''), /not on this computer/);
});

test('list stops at the entry cap and says so', async t => {
  const { config, shared } = await fixture(t);
  const many = join(shared, 'many');
  await mkdir(many);
  for (let i = 0; i < MAX_ENTRIES + 5; i++) await writeFile(join(many, `f${String(i).padStart(4, '0')}.txt`), 'x');
  const result = await listShared(config, 'Projects', 'many');
  assert.equal(result.entries.length, MAX_ENTRIES);
  assert.equal(result.truncated, true);
  assert.notEqual(cleanResult('list', result), null);
});

test('read returns one text file, cuts at the cap, and its answer fits the server', async t => {
  const { config, shared } = await fixture(t);
  const small = await readShared(config, 'Projects', 'notes\\plan.txt');
  assert.deepEqual(small, { text: 'the plan', size: 8, truncated: false });
  assert.notEqual(cleanResult('read', small), null);
  await writeFile(join(shared, 'big.txt'), 'é'.repeat(MAX_TEXT + 50));
  const big = await readShared(config, 'Projects', 'big.txt');
  assert.equal(big.text.length, MAX_TEXT);
  assert.equal(big.truncated, true);
  assert.equal(big.size, (MAX_TEXT + 50) * 2);
  assert.notEqual(cleanResult('read', big), null);
});

test('read refuses binary files, folders, secrets, traversal and links that leave', async t => {
  const { config, links } = await fixture(t);
  await refusal(readShared(config, 'Projects', 'image.bin'), /Only text files/);
  await refusal(readShared(config, 'Projects', 'notes'), /That is a folder/);
  await refusal(readShared(config, 'Projects', ''), /Name the file/);
  for (const secret of ['.env', 'id_rsa', 'server.pem', '.ssh/config', '.git/config']) {
    await refusal(readShared(config, 'Projects', secret), /keys or passwords/);
  }
  for (const bad of ['../outside/private-notes.txt', 'notes/../../outside/private-notes.txt', '/etc/passwd', 'C:\\Windows\\win.ini']) {
    await refusal(readShared(config, 'Projects', bad), /not allowed|inside the shared folder/);
  }
  await refusal(readShared(config, 'Projects', 'missing.txt'), /not found/);
  if (links) {
    await refusal(readShared(config, 'Projects', 'leak-file.txt'), /leaves the shared folder/);
    await refusal(readShared(config, 'Projects', 'leak-dir/private-notes.txt'), /leaves the shared folder/);
    await refusal(readShared(config, 'Projects', 'env-link.txt'), /keys or passwords/);
    assert.equal((await readShared(config, 'Projects', 'inside-link.txt')).text, 'hello dua');
  }
});

test('answerRead never throws: it answers with a result or a short error', async t => {
  const { config } = await fixture(t);
  assert.equal((await answerRead(config, { id: READ_ID, kind: 'read', folder: 'Projects', path: 'readme.txt' })).result.text, 'hello dua');
  assert.deepEqual(await answerRead(config, { kind: 'read', folder: 'Projects', path: '.env' }), { error: 'That file holds keys or passwords and is not shared with Dua.' });
  assert.deepEqual(await answerRead(config, { kind: 'delete', folder: 'Projects', path: 'x' }), { error: 'The computer could not do that.' });
  assert.deepEqual(await answerRead(config, null), { error: 'The computer could not do that.' });
});

test('serveReads answers each waiting read with the computer token, and stops when the computer is removed', async t => {
  const { config, root } = await fixture(t);
  const home = join(root, 'settings');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.json'), JSON.stringify({ server: 'https://dua.test', computerId: 'c1', name: 'PC', token: TOKEN, folders: config.folders }));
  const calls = [];
  let round = 0;
  const fetcher = async (url, init) => {
    const call = { url: String(url), auth: init.headers.authorization, body: JSON.parse(init.body) };
    calls.push(call);
    if (call.url.endsWith('/reads/next')) {
      round += 1;
      if (round === 1) {
        return Response.json({ reads: [
          { id: READ_ID, kind: 'read', folder: 'Projects', path: 'readme.txt' },
          { id: '22222222-2222-4222-8222-222222222222', kind: 'read', folder: 'Projects', path: '.env' },
          { id: 'not-a-uuid', kind: 'list', folder: 'Projects', path: '' },
        ] });
      }
      return Response.json({ error: 'gone' }, { status: 401 });
    }
    return Response.json({ saved: true });
  };
  const logs = [];
  const result = await serveReads({ home, fetcher, log: line => logs.push(line), sleep: async () => {} });
  assert.equal(result.stop, true);
  assert.match(result.message, /removed in the app/);
  const saves = calls.filter(call => !call.url.endsWith('/reads/next'));
  assert.equal(saves.length, 2, 'a read with a bad id is skipped');
  assert.equal(saves[0].url, `https://dua.test/api/computers/reads/${READ_ID}`);
  assert.equal(saves[0].auth, 'Bearer ' + TOKEN);
  assert.equal(saves[0].body.result.text, 'hello dua');
  assert.match(saves[1].body.error, /keys or passwords/);
  assert.ok(logs.every(line => !line.includes('hello dua') && !line.includes('API_KEY')), 'file contents are never logged');
});

// ---- Review of PR 215: private folders reached another way, wider secret names, and robustness ----------

/** Settings on disk for a linked computer, as "pair" leaves them. */
async function linked(root, folders = []) {
  const home = join(root, 'settings');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'config.json'), JSON.stringify({ server: 'https://dua.test', computerId: 'c1', name: 'PC', token: TOKEN, folders }));
  return home;
}

/** A folder link that needs no admin rights on Windows (a junction). */
const linkFolder = (target, path) => symlink(target, path, 'junction');

test('isSecretName hides more credential files and keeps public keys, examples and code', () => {
  const secret = ['prod.env', '.envrc', '.env-prod', '.env_local', 'id_rsa.bak', 'id_ed25519_sk', 'id_rsa_work', 'server.key.old', '.pgpass', '_netrc',
    'service-account.json', 'serviceAccountKey.json', 'client_secret.json', 'client_secret_12.apps.json', 'app-firebase-adminsdk-x1.json',
    'application_default_credentials.json', '.git'];
  for (const name of secret) assert.equal(isSecretName(name, false), true, name);
  for (const name of ['id_rsa.pub', 'id_ed25519_sk.pub', '.env-example', '.env.template', 'vite-env.d.ts', 'env.mjs', 'environment.md', 'service-account.md', '.gitignore']) {
    assert.equal(isSecretName(name, false), false, name);
  }
  assert.equal(isSecretName('.dua-helper', true), true, 'the helper settings hold the computer token');
});

test('the helper settings inside a shared home folder are never listed or read', async t => {
  const { config, shared } = await fixture(t);
  await mkdir(join(shared, '.dua-helper'));
  await writeFile(join(shared, '.dua-helper', 'config.json'), TOKEN);
  await refusal(readShared(config, 'Projects', '.dua-helper/config.json'), /keys or passwords/);
  await refusal(listShared(config, 'Projects', '.dua-helper'), /keys or passwords/);
  assert.ok(!(await listShared(config, 'Projects', '')).entries.some(entry => entry.name === '.dua-helper'));
});

test('a link to a private folder inside the share is not listed, opened or read', async t => {
  const { config, shared, links } = await fixture(t);
  await linkFolder(join(shared, '.ssh'), join(shared, 'keys'));
  await refusal(listShared(config, 'Projects', 'keys'), /keys or passwords/);
  await refusal(readShared(config, 'Projects', 'keys/config'), /keys or passwords/);
  const names = (await listShared(config, 'Projects', '')).entries.map(entry => entry.name);
  assert.ok(!names.includes('keys'));
  if (links) assert.ok(!names.includes('env-link.txt'), 'a link to .env is hidden too');
});

test('a private folder, or a folder inside one, cannot be shared, and an old share of one is refused', async t => {
  const { root, shared } = await fixture(t);
  const home = await linked(root);
  const kube = join(root, '.kube');
  await mkdir(join(kube, 'cache'), { recursive: true });
  await writeFile(join(kube, 'config'), 'cluster');
  for (const path of [kube, join(kube, 'cache'), join(shared, '.ssh')]) {
    const result = await share(path, { home });
    assert.equal(result.ok, false, path);
    assert.match(result.message, /keys or passwords/);
  }
  await linkFolder(kube, join(root, 'harmless'));
  assert.equal((await share(join(root, 'harmless'), { home })).ok, false, 'a link to a private folder');
  const old = { folders: [{ name: '.kube', path: kube }, { name: 'cache', path: join(kube, 'cache') }] };
  await refusal(readShared(old, '.kube', 'config'), /keys or passwords/);
  await refusal(listShared(old, 'cache', ''), /keys or passwords/);
});

test('share refuses a second folder with the same name, and unshare by full path removes only one', async t => {
  const { root } = await fixture(t);
  const [a, b] = [join(root, 'a', 'src'), join(root, 'b', 'src')];
  await mkdir(a, { recursive: true });
  await mkdir(b, { recursive: true });
  const home = await linked(root);
  assert.equal((await share(a, { home })).ok, true);
  assert.equal((await share(a, { home })).ok, true, 'the same folder again is fine');
  const second = await share(b, { home });
  assert.equal(second.ok, false);
  assert.match(second.message, /already shared/);
  await linked(root, [{ name: 'src', path: a }, { name: 'src', path: b }]);
  assert.equal((await unshare(a, { home })).ok, true);
  assert.equal((await share(b, { home })).message, '"src" is already shared.', 'the other one is still there');
});

test('read refuses a file that holds a private key, and a .git file that names a path', async t => {
  const { config, shared } = await fixture(t);
  await writeFile(join(shared, 'notes.txt'), 'my key\n-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nabc');
  await refusal(readShared(config, 'Projects', 'notes.txt'), /keys or passwords/);
  await mkdir(join(shared, 'worktree'));
  await writeFile(join(shared, 'worktree', '.git'), 'gitdir: C:/Users/x');
  await refusal(readShared(config, 'Projects', 'worktree/.git'), /keys or passwords/);
  assert.deepEqual((await listShared(config, 'Projects', 'worktree')).entries, []);
});

test('read cuts text that grows when stored as JSON, so the answer fits the database limit', async t => {
  const { config, shared } = await fixture(t);
  for (const [name, text] of [['quotes.csv', '"1",'.repeat(60_000)], ['escapes.log', '\u001b[0m'.repeat(50_000)]]) {
    await writeFile(join(shared, name), text);
    const result = await readShared(config, 'Projects', name);
    assert.equal(result.truncated, true, name);
    assert.ok(result.text.length > 50_000 && text.startsWith(result.text), name);
    assert.ok(JSON.stringify(result.text).length <= MAX_STORED_TEXT + 2, name);
    assert.ok(JSON.stringify(cleanResult('read', result)).length <= 262_144, name);
  }
});

test('read never cuts an emoji in half', async t => {
  const { config, shared } = await fixture(t);
  await writeFile(join(shared, 'emoji.txt'), 'x'.repeat(MAX_TEXT - 1) + '😀 end');
  const result = await readShared(config, 'Projects', 'emoji.txt');
  assert.equal(result.text.length, MAX_TEXT - 1);
  assert.equal(result.text.isWellFormed(), true);
  assert.equal(result.truncated, true);
});

test('list says it was cut when a folder has more names than it scans, and still shows the folders', async t => {
  const { config, shared } = await fixture(t);
  const huge = join(shared, 'huge');
  await mkdir(join(huge, 'zfolder'), { recursive: true });
  for (let start = 0; start < 5001; start += 200) {
    await Promise.all(Array.from({ length: Math.min(200, 5001 - start) }, (_, i) => writeFile(join(huge, `${start + i}.key`), '')));
  }
  assert.deepEqual(await listShared(config, 'Projects', 'huge'), { entries: [{ name: 'zfolder', type: 'folder' }], truncated: true });
});

test('serveReads does not log a read as answered when the server did not save it', async t => {
  const { config, root } = await fixture(t);
  const home = await linked(root, config.folders);
  const logs = [];
  let round = 0;
  await serveReads({
    home,
    log: line => logs.push(line),
    sleep: async () => {},
    fetcher: async url => {
      if (!String(url).endsWith('/reads/next')) return Response.json({ error: 'failed' }, { status: 502 });
      round += 1;
      return round === 1
        ? Response.json({ reads: [{ id: READ_ID, kind: 'read', folder: 'Projects', path: 'readme.txt' }] })
        : Response.json({ error: 'gone' }, { status: 401 });
    },
  });
  assert.match(logs[0], /not delivered \(status 502\)/);
});

test('run and serveReads wait and try again when the settings file cannot be read for a moment', async t => {
  for (const loop of [run, serveReads]) {
    const { root } = await fixture(t);
    const home = join(root, 'settings');
    // A folder in place of the file makes readFile fail with a system error, as a lock on Windows does.
    await mkdir(join(home, 'config.json'), { recursive: true });
    let waits = 0;
    const logs = [];
    const result = await loop({
      home,
      log: line => logs.push(line),
      fetcher: async () => Response.json({ error: 'gone' }, { status: 401 }),
      sleep: async () => {
        waits += 1;
        if (waits < 3) return;
        await rm(join(home, 'config.json'), { recursive: true });
        await linked(root);
      },
    });
    assert.equal(waits, 3);
    assert.match(result.message, /removed in the app/);
    assert.ok(logs.some(line => /settings/.test(line)));
    assert.ok(logs.every(line => !line.includes(root + sep)), 'no path in the log');
  }
});
