#!/usr/bin/env node
// Dua helper: links this computer to the owner's Dua account, tells Dua that it is on with the NAMES of
// the folders the owner chose to share (Phase 1), and while "run" is open lets Dua AI LIST a shared
// folder or READ one text file in it (Phase 2, read only). It never writes, moves, deletes or runs
// anything, and sends no folder path: the full paths stay in the local config file. Every read is checked
// here again, on this computer: the path must resolve (symbolic links included) inside the shared folder,
// and keys, passwords and .git are never listed or read. Node 24 built-ins only, no packages.
//
//   node dua-helper.mjs pair DUA-XXXX-XXXX [--name "Fareed PC"] [--server https://...]
//   node dua-helper.mjs share "C:\Users\me\Projects"
//   node dua-helper.mjs unshare Projects
//   node dua-helper.mjs status
//   node dua-helper.mjs run          (keep this window open; Dua shows the computer as on and can read shared folders)
//   node dua-helper.mjs forget       (deletes the local link; remove the computer in the app too)
//
// Server side: handleComputers in apps/api/src/core/computers.mjs (POST /api/computers/pair and
// POST /api/computers/heartbeat in API_CONTRACT.md, section "Computers (Phase 1: link and presence)";
// POST /api/computers/reads/next and /reads/:id in the section "Computers (Phase 2: read shared folders)").
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SERVER = 'https://dua-api-228305912525.us-central1.run.app';
/** The server counts a computer as on for 150 s after a heartbeat (ONLINE_SECONDS in computers.mjs). */
export const HEARTBEAT_SECONDS = 60;
export const MAX_FOLDERS = 20;
/** Same caps as MAX_ENTRIES and MAX_TEXT in computers.mjs: a bigger answer would be refused by the server. */
export const MAX_ENTRIES = 200;
export const MAX_TEXT = 200_000;
/** The database keeps an answer as JSON of at most 262,144 characters, where a quote or a new line counts twice. */
export const MAX_STORED_TEXT = 250_000;
export const READ_POLL_SECONDS = 2;
const MAX_PATH = 1000;
/** A folder with more names than this is only partly listed, folders first, and marked truncated. */
const MAX_SCANNED = 5000;
const REQUEST_TIMEOUT_MS = 15_000;
const TOKEN = /^duapc_[A-Za-z0-9_-]{43}$/;
// Same rule as cleanLabel in computers.mjs: no control characters and no slashes.
const BAD_TEXT = /[\u0000-\u001f\u007f/\\]/g;
const BAD_FOLDER = /[\u0000-\u001f\u007f/\\]/;

export const defaultHome = () => join(homedir(), '.dua-helper');
const configPath = home => join(home, 'config.json');

/** windows, macos or linux, the values POST /api/computers/pair accepts; null elsewhere. */
export function platformName(platform = process.platform) {
  return { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform] ?? null;
}

/** A computer name the server accepts: no slashes or control characters, 1 to 80 characters. */
export function cleanName(value) {
  const text = String(value ?? '').replace(BAD_TEXT, ' ').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  return text || 'My computer';
}

/** The pair code as the app shows it, or null. Mirrors normalizeInviteCode in members.mjs. */
export function cleanCode(value) {
  let code = String(value ?? '').toUpperCase().replace(/[\s-]/g, '');
  if (code.length === 11 && code.startsWith('DUA')) code = code.slice(3);
  return /^[A-HJKMNP-Z2-9]{8}$/.test(code) ? `DUA-${code.slice(0, 4)}-${code.slice(4)}` : null;
}

/** The server origin, https only (plain http only for this machine, for local testing). */
export function checkServer(value) {
  let url;
  try { url = new URL(String(value)); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.origin;
}

export async function loadConfig(home = defaultHome()) {
  let text;
  try { text = await readFile(configPath(home), 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const config = JSON.parse(text);
  if (!config || typeof config !== 'object' || !TOKEN.test(config.token) || !checkServer(config.server)) {
    throw new Error(`The helper settings in ${configPath(home)} are damaged. Run "forget", then pair again.`);
  }
  config.folders = Array.isArray(config.folders) ? config.folders : [];
  return config;
}

/** Writes the settings readable by this user only (mode 0600; Windows keeps its own folder permissions). */
export async function saveConfig(config, home = defaultHome()) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = configPath(home);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

async function post(fetcher, server, path, body, token) {
  const response = await fetcher(server + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { status: response.status, data };
}

const serverError = (data, fallback) => (data && typeof data.error === 'string' ? data.error : fallback);

/** Links this computer with a one-time code from the app. The token is saved, never printed. */
export async function pair(codeText, { name, server = DEFAULT_SERVER, home = defaultHome(), fetcher = fetch, platform = process.platform } = {}) {
  const existing = await loadConfig(home);
  if (existing) {
    return { ok: false, message: `This computer is already linked as "${existing.name}". Remove it in the app, run "forget", then pair again.` };
  }
  const code = cleanCode(codeText);
  if (!code) return { ok: false, message: 'That code is not valid. It looks like DUA-7K3P-QX9M. Make a new one in the app.' };
  const origin = checkServer(server);
  if (!origin) return { ok: false, message: 'The server must be an https address.' };
  const os = platformName(platform);
  if (!os) return { ok: false, message: 'Dua helper runs on Windows, macOS and Linux only.' };
  const label = cleanName(name ?? hostname());
  const { status, data } = await post(fetcher, origin, '/api/computers/pair', { code, name: label, platform: os });
  if (status !== 201 || !data?.computer?.id || !TOKEN.test(data?.token)) {
    return { ok: false, message: serverError(data, `Dua could not link this computer (status ${status}). Try again.`) };
  }
  await saveConfig({ server: origin, computerId: data.computer.id, name: data.computer.name || label, token: data.token, folders: [] }, home);
  return { ok: true, message: `Linked as "${data.computer.name || label}". Now share folders with "share", then start "run".` };
}

/** Adds a folder. Only its name will reach Dua; the full path stays in the local settings. */
export async function share(folderPath, { home = defaultHome() } = {}) {
  const config = await loadConfig(home);
  if (!config) return { ok: false, message: 'Link this computer first with "pair".' };
  const full = resolve(String(folderPath ?? ''));
  let info;
  try { info = await stat(full); } catch { return { ok: false, message: `Folder not found: ${full}` }; }
  if (!info.isDirectory()) return { ok: false, message: `That is a file, not a folder: ${full}` };
  if (inPrivateFolder(await realpath(full))) return { ok: false, message: 'That folder holds keys or passwords and cannot be shared with Dua.' };
  const name = basename(full);
  if (!name || name.length > 100 || BAD_FOLDER.test(name)) {
    return { ok: false, message: 'Choose a folder with a name of 1 to 100 characters (a whole drive cannot be shared).' };
  }
  if (config.folders.some(entry => entry.path === full)) return { ok: true, message: `"${name}" is already shared.` };
  if (config.folders.some(entry => entry.name === name)) {
    return { ok: false, message: `Another folder named "${name}" is already shared, and Dua tells folders apart by name. Unshare that one first, or rename this folder.` };
  }
  if (config.folders.length >= MAX_FOLDERS) return { ok: false, message: `Dua takes up to ${MAX_FOLDERS} folders. Unshare one first.` };
  config.folders.push({ name, path: full });
  await saveConfig(config, home);
  return { ok: true, message: `Shared "${name}". Dua sees only the name. While "run" is open, Dua AI can list this folder and read text files in it (read only; keys, passwords and .git stay hidden).` };
}

/** Removes a folder by its path or its name. */
export async function unshare(nameOrPath, { home = defaultHome() } = {}) {
  const config = await loadConfig(home);
  if (!config) return { ok: false, message: 'Link this computer first with "pair".' };
  const wanted = String(nameOrPath ?? '');
  const full = resolve(wanted);
  const kept = config.folders.filter(entry => entry.path !== full && entry.name !== wanted);
  if (kept.length === config.folders.length) return { ok: false, message: `No shared folder matches "${wanted}".` };
  config.folders = kept;
  await saveConfig(config, home);
  return { ok: true, message: `Stopped sharing "${wanted}".` };
}

/** One heartbeat: folder names only. Returns { ok, stop, message }; stop means the link is gone. */
export async function heartbeat({ home = defaultHome(), fetcher = fetch } = {}) {
  let config;
  try { config = await loadConfig(home); } catch (error) {
    if (!error.code) throw error;
    return { ok: false, stop: false, message: `Cannot open the helper settings right now (${error.code}). Trying again in ${HEARTBEAT_SECONDS} seconds.` };
  }
  if (!config) return { ok: false, stop: true, message: 'Link this computer first with "pair".' };
  const folders = [...new Set(config.folders.map(entry => entry.name))];
  let result;
  try { result = await post(fetcher, config.server, '/api/computers/heartbeat', { folders }, config.token); } catch {
    return { ok: false, stop: false, message: `Cannot reach Dua right now. Trying again in ${HEARTBEAT_SECONDS} seconds.` };
  }
  if (result.status === 200) return { ok: true, stop: false, message: `Dua sees this computer as on (${folders.length} folders shared).` };
  if (result.status === 401) {
    return { ok: false, stop: true, message: 'This computer was removed in the app. Run "forget", then pair again.' };
  }
  if (result.status === 400) return { ok: false, stop: true, message: serverError(result.data, 'Dua refused the folder list.') };
  return { ok: false, stop: false, message: `Dua had a problem (status ${result.status}). Trying again in ${HEARTBEAT_SECONDS} seconds.` };
}

/** Sends a heartbeat now and every 60 seconds until the link is gone or the window is closed. */
export async function run({ home = defaultHome(), fetcher = fetch, log = console.log, sleep, signal } = {}) {
  const wait = sleep ?? (ms => new Promise(done => setTimeout(done, ms)));
  while (!signal?.aborted) {
    const beat = await heartbeat({ home, fetcher });
    log(`${new Date().toLocaleTimeString()}  ${beat.message}`);
    if (beat.stop) return beat;
    await wait(HEARTBEAT_SECONDS * 1000);
  }
  return { ok: true, stop: true, message: 'Stopped.' };
}

export async function status({ home = defaultHome() } = {}) {
  const config = await loadConfig(home);
  if (!config) return { ok: true, message: 'Not linked. Make a code in the Dua app (Computers, Add), then run "pair CODE".' };
  const lines = [`Linked as "${config.name}" to ${config.server}.`, `Shared folders (${config.folders.length}):`];
  for (const entry of config.folders) lines.push(`  ${entry.name}   (${entry.path})`);
  return { ok: true, message: lines.join('\n') };
}

/** Deletes the local link only. The computer stays listed in the app until it is removed there. */
export async function forget({ home = defaultHome() } = {}) {
  await rm(configPath(home), { force: true });
  return { ok: true, message: 'This computer is no longer linked here. Remove it in the app too, if it is still listed.' };
}

// ---- Phase 2: read only access to a shared folder ------------------------------------------------------

/** A refusal the owner can read. Never carries a full path from this computer. */
export class ReadRefused extends Error {}
const refuse = text => new ReadRefused(text);

const DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const SECRET_DIRS = new Set(['.ssh', '.aws', '.gnupg', '.git', '.kube', '.azure', '.docker', '.dua-helper']);
const SECRET_FILES = [
  /^\.env(rc|[._-].*)?$/i, /\.env$/i, /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk)([._-](bak|backup|old|orig))?$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(?!.*\.pub$)([._-].*)?$/i, /^[._]netrc$/i, /^\.(npmrc|pypirc|git-credentials|pgpass)$/i,
  /^(credentials|secrets?)(\.(json|ya?ml|txt|toml))?$/i, /credentials\.json$/i, /^keystore\.properties$/i,
  /(service[._-]?account|client[._-]?secret|adminsdk).*\.json$/i,
];
const SECRET_OK = /[._-](example|sample|template)$/i;
/** A private key pasted into a file with an ordinary name. */
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/;

/** True for names that hold keys or passwords: a folder like .ssh, or a file like .env or id_rsa (.git is a file in a worktree). */
export function isSecretName(name, isFolder) {
  const text = String(name);
  if (SECRET_DIRS.has(text.toLowerCase())) return true;
  if (isFolder) return false;
  return !SECRET_OK.test(text) && SECRET_FILES.some(pattern => pattern.test(text));
}

/**
 * The path parts inside a shared folder, [] for the folder itself. Refuses an absolute path, a drive, '..',
 * control characters, Windows device names and streams, and any part on the private list. This is the
 * second check: computers.mjs (cleanPath) is the first.
 */
export function cleanRelative(value, platform = process.platform) {
  if (value === undefined || value === null || value === '') return [];
  if (typeof value !== 'string' || value.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(value)) throw refuse('That path is not allowed.');
  const text = value.replace(/\\/g, '/').trim();
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) throw refuse('Give a path inside the shared folder.');
  const parts = text.split('/').filter(part => part && part !== '.');
  for (const part of parts) {
    if (part === '..' || part.length > 255) throw refuse('That path is not allowed.');
    if (platform === 'win32' && (part.includes(':') || DEVICE_NAME.test(part) || /[. ]$/.test(part))) throw refuse('That path is not allowed.');
  }
  return parts;
}

/** True when `target` is the folder `base` itself or lies inside it. Both must already be real paths. */
export function isInside(base, target) {
  const rel = relative(base, target);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

function fsRefusal(error) {
  if (error instanceof ReadRefused) return error;
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return refuse('That was not found in the shared folder.');
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return refuse('The helper is not allowed to open that on this computer.');
  return refuse('The computer could not read that.');
}

/** True when a real folder path is a private folder such as .ssh, or lies inside one. */
const inPrivateFolder = real => real.split(sep).some(part => isSecretName(part, true));

/**
 * True when `real`, a real path inside `base`, is private. The name Dua asked for is not enough: a link or a
 * Windows short name (GIT~1) can lead to a private file or folder under another name.
 */
function isPrivate(base, real, isFolder) {
  const parts = relative(base, real).split(sep);
  return parts.slice(0, -1).some(part => isSecretName(part, true)) || isSecretName(parts.at(-1), isFolder);
}

/** The shared folder called `name` as { base: real path }, or a refusal. */
async function sharedBase(config, name) {
  const matches = (config.folders ?? []).filter(entry => entry.name === name);
  if (!matches.length) throw refuse('That folder is not shared from this computer.');
  if (matches.length > 1) throw refuse('Two shared folders have that name. Unshare one on the computer by its full path.');
  let base;
  try { base = await realpath(matches[0].path); } catch { throw refuse('The shared folder is not on this computer any more.'); }
  if (!(await stat(base)).isDirectory()) throw refuse('The shared folder is not on this computer any more.');
  if (inPrivateFolder(base)) throw refuse('That folder holds keys or passwords and is not shared with Dua.');
  return base;
}

/** Resolves base + parts to a real path that is still inside base (symbolic links followed), or a refusal. */
async function realInside(base, parts) {
  const real = await realpath(join(base, ...parts));
  if (!isInside(base, real)) throw refuse('That path leaves the shared folder.');
  return real;
}

/** Lists one folder inside a shared folder: at most MAX_ENTRIES, folders first. Hides secrets and links that leave. */
export async function listShared(config, folder, pathText, platform = process.platform) {
  try {
    const parts = cleanRelative(pathText, platform);
    if (parts.some(part => isSecretName(part, true))) throw refuse('That folder holds keys or passwords and is not shared with Dua.');
    const base = await sharedBase(config, folder);
    const dir = await realInside(base, parts);
    if (isPrivate(base, dir, true)) throw refuse('That folder holds keys or passwords and is not shared with Dua.');
    if (!(await stat(dir)).isDirectory()) throw refuse('That is a file. Use read for a file.');
    const found = (await readdir(dir, { withFileTypes: true }))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const folders = [];
    const files = [];
    for (const { name } of found.slice(0, MAX_SCANNED)) {
      if (!name.trim() || name.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(name)) continue;
      let real;
      let info;
      try { real = await realInside(base, [...parts, name]); info = await stat(real); } catch { continue; }
      if (isSecretName(name, info.isDirectory()) || isPrivate(base, real, info.isDirectory())) continue;
      if (info.isDirectory()) folders.push({ name, type: 'folder' });
      else if (info.isFile()) files.push({ name, type: 'file', size: info.size });
    }
    const all = [...folders, ...files];
    return { entries: all.slice(0, MAX_ENTRIES), truncated: all.length > MAX_ENTRIES || found.length > MAX_SCANNED };
  } catch (error) { throw fsRefusal(error); }
}

/** How much of the text fits both MAX_TEXT and, once stored as JSON, MAX_STORED_TEXT; never half an emoji. */
function fittingLength(text) {
  let end = 0;
  for (let stored = 0; end < text.length && end < MAX_TEXT; end++) {
    const code = text.charCodeAt(end);
    if (code === 34 || code === 92 || (code >= 8 && code <= 13 && code !== 11)) stored += 2;
    else stored += code < 32 ? 6 : 1;
    if (stored > MAX_STORED_TEXT) break;
  }
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end -= 1;
  return end;
}

/** Reads one text file inside a shared folder: as much as fittingLength allows. Binary files are refused. */
export async function readShared(config, folder, pathText, platform = process.platform) {
  try {
    const parts = cleanRelative(pathText, platform);
    if (!parts.length) throw refuse('Name the file to read inside the folder.');
    if (parts.slice(0, -1).some(part => isSecretName(part, true)) || isSecretName(parts.at(-1), false)) {
      throw refuse('That file holds keys or passwords and is not shared with Dua.');
    }
    const base = await sharedBase(config, folder);
    const file = await realInside(base, parts);
    if (isPrivate(base, file, false)) throw refuse('That file holds keys or passwords and is not shared with Dua.');
    const info = await stat(file);
    if (info.isDirectory()) throw refuse('That is a folder. Use list for a folder.');
    if (!info.isFile()) throw refuse('Only text files can be read.');
    const handle = await open(file, 'r');
    let bytes;
    try {
      const buffer = Buffer.alloc(Math.min(info.size, MAX_TEXT * 4));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      bytes = buffer.subarray(0, bytesRead);
    } finally { await handle.close(); }
    if (bytes.includes(0)) throw refuse('Only text files can be read.');
    let text = bytes.toString('utf8');
    if (PRIVATE_KEY.test(text)) throw refuse('That file holds keys or passwords and is not shared with Dua.');
    const end = fittingLength(text);
    const cut = bytes.length < info.size || end < text.length;
    text = text.slice(0, end);
    const broken = (text.slice(0, cut ? -1 : undefined).match(/\uFFFD/g) ?? []).length;
    if (broken > 8 && broken > text.length / 100) throw refuse('Only text files can be read.');
    return { text, size: info.size, truncated: cut };
  } catch (error) { throw fsRefusal(error); }
}

/** Answers one read from the server: { result } or { error }. Never throws. */
export async function answerRead(config, read, platform = process.platform) {
  try {
    if (!read || typeof read.folder !== 'string' || (read.kind !== 'list' && read.kind !== 'read')) return { error: 'The computer could not do that.' };
    const path = typeof read.path === 'string' ? read.path : '';
    return { result: read.kind === 'list' ? await listShared(config, read.folder, path, platform) : await readShared(config, read.folder, path, platform) };
  } catch (error) { return { error: error instanceof ReadRefused ? error.message : 'The computer could not do that.' }; }
}

/** Asks Dua for waiting reads, answers each one, and repeats every READ_POLL_SECONDS until the link is gone. */
export async function serveReads({ home = defaultHome(), fetcher = fetch, log = console.log, sleep, signal, platform = process.platform } = {}) {
  const wait = sleep ?? (ms => new Promise(done => setTimeout(done, ms)));
  let locked = false;
  while (!signal?.aborted) {
    let config;
    try { config = await loadConfig(home); } catch (error) {
      // Another program can lock the file for a moment (common on Windows). Damaged settings have no code and stop here.
      if (!error.code) throw error;
      if (!locked) log(`Cannot open the helper settings right now (${error.code}). Trying again.`);
      locked = true;
      await wait(READ_POLL_SECONDS * 1000);
      continue;
    }
    locked = false;
    if (!config) return { ok: false, stop: true, message: 'Link this computer first with "pair".' };
    let next;
    try { next = await post(fetcher, config.server, '/api/computers/reads/next', {}, config.token); } catch { next = null; }
    if (next?.status === 401) return { ok: false, stop: true, message: 'This computer was removed in the app. Run "forget", then pair again.' };
    const reads = next?.status === 200 && Array.isArray(next.data?.reads) ? next.data.reads : [];
    for (const read of reads) {
      if (typeof read?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(read.id)) continue;
      const answer = await answerRead(config, read, platform);
      let saved = null;
      try { saved = await post(fetcher, config.server, `/api/computers/reads/${read.id}`, answer, config.token); } catch { /* the owner's request ends on its own */ }
      const outcome = saved?.status !== 200 ? `not delivered (${saved ? `status ${saved.status}` : 'no connection'})` : answer.error ? 'refused' : 'answered';
      log(`${new Date().toLocaleTimeString()}  ${read.kind} "${String(read.folder).slice(0, 100)}": ${outcome}`);
    }
    await wait(READ_POLL_SECONDS * 1000);
  }
  return { ok: true, stop: true, message: 'Stopped.' };
}

const HELP = `Dua helper (tells Dua this computer is on; while "run" is open Dua AI can list and read text files in shared folders, read only)

  pair CODE [--name NAME] [--server URL]   link this computer with the code from the app
  share FOLDER                             share a folder (Dua sees its name; while run is open it can list and read text files in it)
  unshare NAME_OR_FOLDER                   stop sharing a folder
  status                                   show the link and the shared folders
  run                                      keep Dua updated every ${HEARTBEAT_SECONDS} seconds (Ctrl+C stops)
  forget                                   delete the link on this computer`;

export async function main(argv = process.argv.slice(2), { log = console.log, home = defaultHome(), fetcher = fetch } = {}) {
  const { positionals, values } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: { name: { type: 'string' }, server: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command, argument] = positionals;
  let result;
  if (command === 'pair') result = await pair(argument, { name: values.name, server: values.server ?? DEFAULT_SERVER, home, fetcher });
  else if (command === 'share') result = await share(argument, { home });
  else if (command === 'unshare') result = await unshare(argument, { home });
  else if (command === 'status') result = await status({ home });
  else if (command === 'forget') result = await forget({ home });
  else if (command === 'run') {
    const controller = new AbortController();
    process.once('SIGINT', () => { controller.abort(); log('Stopped. Dua will show this computer as off in a few minutes.'); process.exit(0); });
    // The heartbeat keeps Dua showing the computer as on; serveReads answers Dua AI's read-only file requests.
    const [beat, reads] = await Promise.all([
      run({ home, fetcher, log, signal: controller.signal }).finally(() => controller.abort()),
      serveReads({ home, fetcher, log, signal: controller.signal }).finally(() => controller.abort()),
    ]);
    if (!reads.ok && reads.message) log(reads.message);
    return beat.ok && reads.ok ? 0 : 1;
  } else { log(HELP); return command && !values.help ? 1 : 0; }
  log(result.message);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
