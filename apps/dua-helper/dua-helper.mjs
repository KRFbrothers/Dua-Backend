#!/usr/bin/env node
// Dua helper, Phase 1: links this computer to the owner's Dua account and tells Dua that it is on,
// with the NAMES of the folders the owner chose to share. It reads no file, runs no command and sends
// no path: the full folder paths stay in the local config file. Node 24 built-ins only, no packages.
//
//   node dua-helper.mjs pair DUA-XXXX-XXXX [--name "Fareed PC"] [--server https://...]
//   node dua-helper.mjs share "C:\Users\me\Projects"
//   node dua-helper.mjs unshare Projects
//   node dua-helper.mjs status
//   node dua-helper.mjs run          (keep this window open; Dua shows the computer as on)
//   node dua-helper.mjs forget       (deletes the local link; remove the computer in the app too)
//
// Server side: handleComputers in apps/api/src/core/computers.mjs (POST /api/computers/pair and
// POST /api/computers/heartbeat in API_CONTRACT.md, section "Computers (Phase 1: link and presence)").
import { mkdir, readFile, rename, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SERVER = 'https://dua-api-228305912525.us-central1.run.app';
/** The server counts a computer as on for 150 s after a heartbeat (ONLINE_SECONDS in computers.mjs). */
export const HEARTBEAT_SECONDS = 60;
export const MAX_FOLDERS = 20;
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
  const name = basename(full);
  if (!name || name.length > 100 || BAD_FOLDER.test(name)) {
    return { ok: false, message: 'Choose a folder with a name of 1 to 100 characters (a whole drive cannot be shared).' };
  }
  if (config.folders.some(entry => entry.path === full)) return { ok: true, message: `"${name}" is already shared.` };
  if (config.folders.length >= MAX_FOLDERS) return { ok: false, message: `Dua takes up to ${MAX_FOLDERS} folders. Unshare one first.` };
  config.folders.push({ name, path: full });
  await saveConfig(config, home);
  return { ok: true, message: `Shared "${name}". Dua sees only the name, never what is inside, in this version.` };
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
  const config = await loadConfig(home);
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

const HELP = `Dua helper (Phase 1: tells Dua this computer is on and which folder names you shared)

  pair CODE [--name NAME] [--server URL]   link this computer with the code from the app
  share FOLDER                             share a folder (Dua sees only its name)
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
    result = await run({ home, fetcher, log, signal: controller.signal });
    return result.ok ? 0 : 1;
  } else { log(HELP); return command && !values.help ? 1 : 0; }
  log(result.message);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error.message); process.exitCode = 1; });
}
