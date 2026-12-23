// Dua helper, Phase 2 (apps/dua-helper/dua-helper.mjs): Dua AI lists a shared folder or reads one text file,
// read only. The path-safety checks on this computer are the main part: every read must stay inside the
// shared folder (symbolic links included), and keys, passwords and .git are never listed or read.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  answerRead, cleanRelative, isInside, isSecretName, listShared, readShared, serveReads,
  MAX_ENTRIES, MAX_TEXT,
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
