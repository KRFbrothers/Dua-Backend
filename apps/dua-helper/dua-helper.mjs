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
// Server side: handleComputers in apps/api/src/core/computers.mjs (POST /api/computers/pair,
// POST /api/computers/heartbeat and POST /api/computers/disconnect in API_CONTRACT.md, section
// "Computers (Phase 1: link and presence)"; POST /api/computers/reads/next and /reads/:id in
// the section "Computers (Phase 2: read shared folders)").
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

export const DEFAULT_SERVER = 'https://dua-api-228305912525.us-central1.run.app';
/** The server counts a computer as on for 1500 s (25 min) after a heartbeat (ONLINE_SECONDS in computers.mjs). */
export const HEARTBEAT_SECONDS = 60;
/** Relaxed heartbeat interval in deep idle so Cloud Run can scale to zero between check-ins. */
export const DEEP_IDLE_HEARTBEAT_SECONDS = 20 * 60;
export const MAX_FOLDERS = 20;
/** Same caps as MAX_ENTRIES and MAX_TEXT in computers.mjs: a bigger answer would be refused by the server. */
export const MAX_ENTRIES = 200;
export const MAX_TEXT = 200_000;
/** The database keeps an answer as JSON of at most 262,144 characters, where a quote or a new line counts twice. */
export const MAX_STORED_TEXT = 250_000;
export const READ_POLL_SECONDS = 2;
/** Three-tier HTTP polling schedule when Realtime wakeup is not active: burst (2s for 2m) -> warm (15s for 10m) -> deep idle (paused). */
export const BURST_POLL_SECONDS = READ_POLL_SECONDS;
export const BURST_WINDOW_MS = 2 * 60 * 1000;
export const WARM_POLL_SECONDS = 15;
export const WARM_WINDOW_MS = 10 * 60 * 1000;
/** After a Realtime wakeup, keep checking briefly for follow-up reads before returning to idle. */
export const READ_BURST_MS = 2_000;
export const READ_BURST_POLL_MS = 500;
/** Adaptive HTTP polling schedule while Realtime is disconnected. */
export const FALLBACK_POLL_SCHEDULE_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
/** Exponential backoff schedule for Realtime WebSocket reconnects. */
export const REALTIME_RECONNECT_SCHEDULE_MS = [2_000, 4_000, 8_000, 16_000, 30_000, 60_000];
const REALTIME_HEARTBEAT_MS = 30_000;
const REALTIME_JOIN_TIMEOUT_MS = 10_000;
const MAX_PATH = 1000;
/** A folder with more names than this is only partly listed, folders first, and marked truncated. */
const MAX_SCANNED = 5000;
const REQUEST_TIMEOUT_MS = 15_000;
/** Grace period to finish an active read response when SIGINT or SIGTERM arrives. */
export const SHUTDOWN_GRACE_MS = 3_000;
/** Timeout for the explicit backend disconnect call during graceful shutdown. */
export const SHUTDOWN_DISCONNECT_TIMEOUT_MS = 2_000;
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

const configCache = new Map();
const cloneConfig = config => ({ ...config, folders: config.folders.map(entry => ({ ...entry })) });

export function clearConfigCache(home) {
  if (home) configCache.delete(configPath(home));
  else configCache.clear();
}

/** Validates a Realtime wakeup config returned by POST /api/computers/heartbeat, or null. */
export function checkWakeup(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let url;
  try { url = new URL(String(value.url ?? '')); } catch { return null; }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && local)) return null;
  if (url.username || url.password || url.hash) return null;
  const anonKey = typeof value.anonKey === 'string' ? value.anonKey.trim() : '';
  const topic = typeof value.topic === 'string' ? value.topic.trim() : '';
  if (!anonKey || /\s/.test(anonKey) || !/^[A-Za-z0-9_.:-]{16,200}$/.test(topic)) return null;
  return { url: url.toString(), anonKey, topic };
}

class DamagedConfigError extends Error {}

export async function loadConfig(home = defaultHome(), { readFile: read = readFile, stat: statFile = stat } = {}) {
  const file = configPath(home);
  let info;
  try { info = await statFile(file); } catch (error) {
    configCache.delete(file);
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const cached = configCache.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    return cloneConfig(cached.config);
  }
  let text;
  try { text = await read(file, 'utf8'); } catch (error) {
    configCache.delete(file);
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  let config;
  try { config = JSON.parse(text); } catch {
    configCache.delete(file);
    throw new DamagedConfigError(`The helper settings in ${file} are damaged. Run "forget", then pair again.`);
  }
  if (!config || typeof config !== 'object' || !TOKEN.test(config.token) || !checkServer(config.server)) {
    configCache.delete(file);
    throw new DamagedConfigError(`The helper settings in ${file} are damaged. Run "forget", then pair again.`);
  }
  config.folders = Array.isArray(config.folders) ? config.folders : [];
  configCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, config: cloneConfig(config) });
  return cloneConfig(config);
}

async function loadConfigResult(home) {
  try { return { ok: true, config: await loadConfig(home) }; } catch (error) {
    if (error instanceof DamagedConfigError) return { ok: false, message: error.message };
    if (error?.code) return { ok: false, message: `Cannot open the helper settings right now (${error.code}).` };
    return { ok: false, message: error?.message || 'Cannot open the helper settings right now.' };
  }
}

/** Writes the settings readable by this user only (mode 0600; Windows keeps its own folder permissions). */
export async function saveConfig(config, home = defaultHome()) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const file = configPath(home);
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
  configCache.delete(file);
}

async function post(fetcher, server, path, body, token, { signal, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetcher(server + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
    signal: requestSignal,
  });
  let data = null;
  try { data = await response.json(); } catch { data = null; }
  return { status: response.status, data };
}

const serverError = (data, fallback) => (data && typeof data.error === 'string' ? data.error : fallback);

/** Links this computer with a one-time code from the app. The token is saved, never printed. */
export async function pair(codeText, { name, server = DEFAULT_SERVER, home = defaultHome(), fetcher = fetch, platform = process.platform } = {}) {
  const loaded = await loadConfigResult(home);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  const existing = loaded.config;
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
  let response;
  try {
    response = await post(fetcher, origin, '/api/computers/pair', { code, name: label, platform: os });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      return { ok: false, message: `Linking timed out after ${REQUEST_TIMEOUT_MS / 1000} seconds. Check your internet connection and try again.` };
    }
    return { ok: false, message: 'Could not reach Dua right now. Check your internet connection and try again.' };
  }
  const { status, data } = response;
  if (status !== 201 || !data?.computer?.id || !TOKEN.test(data?.token)) {
    return { ok: false, message: serverError(data, `Dua could not link this computer (status ${status}). Try again.`) };
  }
  await saveConfig({ server: origin, computerId: data.computer.id, name: data.computer.name || label, token: data.token, folders: [] }, home);
  return { ok: true, message: `Linked as "${data.computer.name || label}". Now share folders with "share", then start "run".` };
}

/** Adds a folder. Only its name will reach Dua; the full path stays in the local settings. */
export async function share(folderPath, { home = defaultHome() } = {}) {
  const wanted = String(folderPath ?? '');
  if (!wanted.trim()) {
    return { ok: false, message: 'Pass a folder path to share. Usage: share FOLDER' };
  }
  const loaded = await loadConfigResult(home);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  const config = loaded.config;
  if (!config) return { ok: false, message: 'Link this computer first with "pair".' };
  const full = resolve(wanted);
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
  const wanted = String(nameOrPath ?? '');
  if (!wanted.trim()) {
    return { ok: false, message: 'Pass a folder name or path to unshare. Usage: unshare NAME_OR_FOLDER' };
  }
  const loaded = await loadConfigResult(home);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  const config = loaded.config;
  if (!config) return { ok: false, message: 'Link this computer first with "pair".' };
  const full = resolve(wanted);
  const kept = config.folders.filter(entry => entry.path !== full && entry.name !== wanted);
  if (kept.length === config.folders.length) return { ok: false, message: `No shared folder matches "${wanted}".` };
  config.folders = kept;
  await saveConfig(config, home);
  return { ok: true, message: `Stopped sharing "${wanted}".` };
}

/** One heartbeat: folder names only. Returns { ok, stop, message, reads?, wakeup? }; stop means the link is gone. */
export async function heartbeat({ home = defaultHome(), fetcher = fetch, signal, readFile: read = readFile, stat: statFile = stat } = {}) {
  let config;
  try { config = await loadConfig(home, { readFile: read, stat: statFile }); } catch (error) {
    if (error instanceof DamagedConfigError || !error.code) {
      return { ok: false, stop: true, message: error?.message || 'The helper settings are damaged. Run "forget", then pair again.' };
    }
    return { ok: false, stop: false, message: `Cannot open the helper settings right now (${error.code}). Trying again in ${HEARTBEAT_SECONDS} seconds.` };
  }
  if (!config) return { ok: false, stop: true, message: 'Link this computer first with "pair".' };
  const folders = [...new Set(config.folders.map(entry => entry.name))];
  let result;
  try { result = await post(fetcher, config.server, '/api/computers/heartbeat', { folders }, config.token, { signal }); } catch {
    if (signal?.aborted) return { ok: true, stop: true, message: 'Stopped.' };
    return { ok: false, stop: false, message: `Cannot reach Dua right now. Trying again in ${HEARTBEAT_SECONDS} seconds.` };
  }
  if (result.status === 200) {
    const wakeup = checkWakeup(result.data?.wakeup);
    const reads = Array.isArray(result.data?.reads) ? result.data.reads : [];
    return { ok: true, stop: false, message: `Dua sees this computer as on (${folders.length} folders shared).`, reads, ...(wakeup ? { wakeup } : {}) };
  }
  if (result.status === 401) {
    return { ok: false, stop: true, message: 'This computer was removed in the app. Run "forget", then pair again.' };
  }
  if (result.status === 400) return { ok: false, stop: true, message: serverError(result.data, 'Dua refused the folder list.') };
  return { ok: false, stop: false, message: `Dua had a problem (status ${result.status}). Trying again in ${HEARTBEAT_SECONDS} seconds.` };
}

/**
 * Tracks three idle backoff tiers based on recent read activity:
 *   - burst:     0 .. burstWindowMs (2 min) -> 2 s read polls, 60 s heartbeats
 *   - warm:      burstWindowMs .. burstWindowMs + warmWindowMs (+10 min) -> 15 s read polls, 60 s heartbeats
 *   - deep_idle: after warm window -> read polls paused, 20 min heartbeats
 */
export function createIdleController({
  now = () => Date.now(),
  burstWindowMs = BURST_WINDOW_MS,
  warmWindowMs = WARM_WINDOW_MS,
  burstPollMs = BURST_POLL_SECONDS * 1000,
  warmPollMs = WARM_POLL_SECONDS * 1000,
  activeHeartbeatMs = HEARTBEAT_SECONDS * 1000,
  deepIdleHeartbeatMs = DEEP_IDLE_HEARTBEAT_SECONDS * 1000,
} = {}) {
  let lastActivityAt = now();
  const wakeWaiters = new Set();

  const tier = () => {
    const elapsed = Math.max(0, now() - lastActivityAt);
    if (elapsed < burstWindowMs) return 'burst';
    if (elapsed < burstWindowMs + warmWindowMs) return 'warm';
    return 'deep_idle';
  };

  const readPollMs = () => {
    const current = tier();
    if (current === 'burst') return burstPollMs;
    if (current === 'warm') return warmPollMs;
    return null;
  };

  const heartbeatMs = () => (tier() === 'deep_idle' ? deepIdleHeartbeatMs : activeHeartbeatMs);

  const noteActivity = () => {
    lastActivityAt = now();
    for (const finish of [...wakeWaiters]) finish('activity');
  };

  const waitForWake = waitSignal => {
    let finish;
    const promise = new Promise(resolve => {
      if (waitSignal?.aborted) { resolve('abort'); return; }
      finish = reason => {
        wakeWaiters.delete(finish);
        waitSignal?.removeEventListener('abort', onAbort);
        resolve(reason);
      };
      const onAbort = () => finish('abort');
      wakeWaiters.add(finish);
      waitSignal?.addEventListener('abort', onAbort, { once: true });
    });
    return { promise, cancel: () => finish?.('cancel') };
  };

  return { tier, readPollMs, heartbeatMs, noteActivity, waitForWake };
}

/** Tells Dua this computer is stopping so it shows as off right away. Best-effort and bounded by timeoutMs. */
export async function disconnect({ home = defaultHome(), fetcher = fetch, timeoutMs = SHUTDOWN_DISCONNECT_TIMEOUT_MS, signal } = {}) {
  let config;
  try { config = await loadConfig(home); } catch { config = null; }
  if (!config) return { ok: false, message: 'Stopped.' };
  let result;
  try {
    result = await post(fetcher, config.server, '/api/computers/disconnect', {}, config.token, { signal, timeoutMs });
  } catch {
    return { ok: false, message: 'Stopped. Could not reach Dua right now; it will show this computer as off in a couple of minutes.' };
  }
  if (result.status === 200) return { ok: true, message: 'Stopped. Dua shows this computer as off.' };
  if (result.status === 401) {
    return { ok: false, unlinked: true, message: 'This computer was removed in the app. Run "forget", then pair again.' };
  }
  return { ok: false, message: 'Stopped. Could not reach Dua right now; it will show this computer as off in a couple of minutes.' };
}

export function abortableSleep(ms, signal, sleep) {
  if (sleep) return sleep(ms, signal);
  return new Promise(done => {
    if (signal?.aborted) { done(); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); done(); }, ms);
    const onAbort = () => { clearTimeout(timer); done(); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Connects to Supabase Realtime Broadcast over Node's built-in WebSocket (Phoenix v1.0.0 protocol).
 * Reconnects with exponential backoff on close/error and never logs keys or topic names.
 */
export function createRealtimeClient({
  wakeup, WebSocketImpl = globalThis.WebSocket, signal, onWakeup, onProbe, onStateChange,
  reconnectSchedule = REALTIME_RECONNECT_SCHEDULE_MS, heartbeatMs = REALTIME_HEARTBEAT_MS, joinTimeoutMs = REALTIME_JOIN_TIMEOUT_MS,
} = {}) {
  const valid = checkWakeup(wakeup);
  if (!valid || typeof WebSocketImpl !== 'function') {
    return { isHealthy: () => false, close: () => {} };
  }
  const channel = `realtime:${valid.topic}`;
  const socketUrl = `${valid.url}${valid.url.includes('?') ? '&' : '?'}apikey=${encodeURIComponent(valid.anonKey)}&vsn=1.0.0`;
  let socket = null;
  let healthy = false;
  let closed = false;
  let refCounter = 0;
  let joinRef = null;
  let reconnectAttempt = 0;
  let reconnectTimer = null;
  let heartbeatTimer = null;
  let joinTimer = null;

  const setHealthy = next => {
    if (healthy === next) return;
    healthy = next;
    onStateChange?.(next);
  };

  const clearTimers = () => {
    clearTimeout(reconnectTimer);
    clearTimeout(joinTimer);
    clearInterval(heartbeatTimer);
    reconnectTimer = null;
    joinTimer = null;
    heartbeatTimer = null;
  };

  const scheduleReconnect = () => {
    if (closed || signal?.aborted || reconnectTimer) return;
    const delay = reconnectSchedule[Math.min(reconnectAttempt, reconnectSchedule.length - 1)];
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const handleDisconnect = current => {
    if (socket !== current) return;
    socket = null;
    clearTimeout(joinTimer);
    clearInterval(heartbeatTimer);
    joinTimer = null;
    heartbeatTimer = null;
    const wasHealthy = healthy;
    setHealthy(false);
    if (!wasHealthy) onStateChange?.(false);
    scheduleReconnect();
  };

  const sendJson = (ws, payload) => {
    try { ws.send(JSON.stringify(payload)); } catch { /* close handler will reconnect */ }
  };

  const connect = () => {
    if (closed || signal?.aborted) return;
    let ws;
    try { ws = new WebSocketImpl(socketUrl); } catch {
      onStateChange?.(false);
      scheduleReconnect();
      return;
    }
    socket = ws;
    ws.addEventListener('open', () => {
      if (socket !== ws || closed || signal?.aborted) { try { ws.close(); } catch {} return; }
      joinRef = String(++refCounter);
      sendJson(ws, {
        topic: channel,
        event: 'phx_join',
        payload: { config: { broadcast: { ack: false, self: false }, presence: { key: '' } } },
        ref: joinRef,
      });
      clearTimeout(joinTimer);
      joinTimer = setTimeout(() => {
        if (socket === ws && !healthy) { try { ws.close(); } catch {} handleDisconnect(ws); }
      }, joinTimeoutMs);
    });
    ws.addEventListener('message', event => {
      if (socket !== ws || closed) return;
      let msg;
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.event === 'phx_reply' && msg.ref === joinRef) {
        clearTimeout(joinTimer);
        joinTimer = null;
        if (msg.payload?.status === 'ok') {
          reconnectAttempt = 0;
          setHealthy(true);
          clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => {
            if (socket === ws && !closed) sendJson(ws, { topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++refCounter) });
          }, heartbeatMs);
        } else {
          try { ws.close(); } catch {}
          handleDisconnect(ws);
        }
        return;
      }
      if (msg.event === 'broadcast' && msg.topic === channel) {
        const name = msg.payload?.event;
        if (name === 'wakeup') onWakeup?.();
        else if (name === 'probe') onProbe?.();
        return;
      }
      if (msg.topic === channel && (msg.event === 'phx_close' || msg.event === 'phx_error')) {
        try { ws.close(); } catch {}
        handleDisconnect(ws);
      }
    });
    ws.addEventListener('error', () => handleDisconnect(ws));
    ws.addEventListener('close', () => handleDisconnect(ws));
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    const current = socket;
    socket = null;
    healthy = false;
    if (current) { try { current.close(); } catch {} }
  };

  signal?.addEventListener('abort', close, { once: true });
  connect();
  return { isHealthy: () => healthy, close };
}

/** Coordinates Realtime wakeup/probe events and health state between run() and serveReads(). */
export function createWakeupCoordinator({
  WebSocketImpl = globalThis.WebSocket, signal, reconnectSchedule, heartbeatMs, joinTimeoutMs,
} = {}) {
  let initialized = false;
  let configured = null;
  let client = null;
  let healthy = false;
  let connecting = false;
  let pendingWakeup = false;
  let pendingProbe = false;
  const initWaiters = new Set();
  const readWaiters = new Set();
  const beatWaiters = new Set();

  const flush = (set, reason) => {
    for (const resolve of [...set]) { set.delete(resolve); resolve(reason); }
  };

  const configure = wakeup => {
    const valid = checkWakeup(wakeup);
    if (!initialized) {
      initialized = true;
      flush(initWaiters, 'init');
    }
    if (!valid) return;
    if (configured && configured.url === valid.url && configured.topic === valid.topic && configured.anonKey === valid.anonKey) return;
    if (client) client.close();
    configured = valid;
    healthy = false;
    connecting = true;
    client = createRealtimeClient({
      wakeup: valid,
      WebSocketImpl,
      signal,
      reconnectSchedule,
      heartbeatMs,
      joinTimeoutMs,
      onWakeup: () => {
        if (readWaiters.size > 0) flush(readWaiters, 'wakeup');
        else pendingWakeup = true;
      },
      onProbe: () => {
        if (beatWaiters.size > 0) flush(beatWaiters, 'probe');
        else pendingProbe = true;
      },
      onStateChange: isHealthy => {
        connecting = false;
        healthy = isHealthy;
        const reason = isHealthy ? 'healthy' : 'disconnected';
        flush(readWaiters, reason);
        flush(beatWaiters, reason);
      },
    });
  };

  const waitWithSet = (set, waitSignal) => new Promise(resolve => {
    if (waitSignal?.aborted || signal?.aborted) { resolve('abort'); return; }
    const finish = reason => {
      set.delete(finish);
      waitSignal?.removeEventListener('abort', onAbort);
      signal?.removeEventListener('abort', onAbort);
      resolve(reason);
    };
    const onAbort = () => finish('abort');
    set.add(finish);
    waitSignal?.addEventListener('abort', onAbort, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  const waitForInit = waitSignal => (initialized ? Promise.resolve('init') : waitWithSet(initWaiters, waitSignal));
  const waitForReadEvent = waitSignal => {
    if (pendingWakeup) { pendingWakeup = false; return Promise.resolve('wakeup'); }
    return waitWithSet(readWaiters, waitSignal);
  };
  const waitForBeatEvent = waitSignal => {
    if (pendingProbe) { pendingProbe = false; return Promise.resolve('probe'); }
    return waitWithSet(beatWaiters, waitSignal);
  };
  const consumePendingWakeup = () => {
    if (!pendingWakeup) return false;
    pendingWakeup = false;
    return true;
  };
  const close = () => {
    if (client) client.close();
    client = null;
    healthy = false;
    connecting = false;
    flush(initWaiters, 'abort');
    flush(readWaiters, 'abort');
    flush(beatWaiters, 'abort');
  };

  signal?.addEventListener('abort', close, { once: true });
  return {
    configure,
    isConfigured: () => Boolean(configured),
    isConnecting: () => connecting,
    isHealthy: () => healthy,
    waitForInit,
    waitForReadEvent,
    waitForBeatEvent,
    consumePendingWakeup,
    close,
  };
}

/**
 * Sends a startup heartbeat, then stays silent while Realtime is healthy (waking on probes), or
 * adapts between 60 s active heartbeats and 20 min deep-idle check-ins. Any waiting reads returned
 * in the heartbeat response are answered immediately and wake the helper back into burst mode.
 */
export async function run({
  home = defaultHome(), fetcher = fetch, log = console.log, sleep, signal, drainSignal, coordinator,
  idle, now, platform = process.platform, readFile: read = readFile, stat: statFile = stat,
} = {}) {
  const activeIdle = idle ?? createIdleController({ now });
  while (!signal?.aborted) {
    const beat = await heartbeat({ home, fetcher, signal, readFile: read, stat: statFile });
    if (signal?.aborted) break;
    log(`${new Date().toLocaleTimeString()}  ${beat.message}`);
    if (beat.stop) {
      coordinator?.close();
      return beat;
    }
    if (beat.ok && beat.reads?.length) {
      let config = null;
      try { config = await loadConfig(home, { readFile: read, stat: statFile }); } catch { config = null; }
      if (config) {
        await answerAndSaveReads({ config, reads: beat.reads, fetcher, log, platform, drainSignal });
      }
      activeIdle.noteActivity();
    }
    if (coordinator) {
      coordinator.configure(beat.ok ? (beat.wakeup ?? null) : null);
      if (coordinator.isConfigured()) {
        // Wait while Realtime is healthy (or connecting); wake immediately on probe, or fall back to adaptive beats.
        let needBeat = false;
        while (!needBeat && !signal?.aborted) {
          if (coordinator.isHealthy()) {
            const event = await coordinator.waitForBeatEvent(signal);
            if (event === 'abort') break;
            if (event === 'probe') needBeat = true;
          } else {
            const waitMs = beat.ok ? activeIdle.heartbeatMs() : HEARTBEAT_SECONDS * 1000;
            const event = await Promise.race([
              coordinator.waitForBeatEvent(signal),
              abortableSleep(waitMs, signal, sleep).then(() => 'timeout'),
            ]);
            if (event === 'abort') break;
            if (event === 'probe' || event === 'timeout') needBeat = true;
          }
        }
        continue;
      }
    }
    const waitMs = beat.ok ? activeIdle.heartbeatMs() : HEARTBEAT_SECONDS * 1000;
    await abortableSleep(waitMs, signal, sleep);
  }
  return { ok: true, stop: true, message: 'Stopped.' };
}

export async function status({ home = defaultHome() } = {}) {
  const loaded = await loadConfigResult(home);
  if (!loaded.ok) return { ok: false, message: loaded.message };
  const config = loaded.config;
  if (!config) return { ok: true, message: 'Not linked. Make a code in the Dua app (Computers, Add), then run "pair CODE".' };
  const lines = [`Linked as "${config.name}" to ${config.server}.`, `Shared folders (${config.folders.length}):`];
  for (const entry of config.folders) lines.push(`  ${entry.name}   (${entry.path})`);
  return { ok: true, message: lines.join('\n') };
}

/** Deletes the local link only. The computer stays listed in the app until it is removed there. */
export async function forget({ home = defaultHome() } = {}) {
  await rm(configPath(home), { force: true });
  configCache.delete(configPath(home));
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

async function answerAndSaveReads({ config, reads, fetcher, log, platform, drainSignal }) {
  for (const read of reads) {
    if (drainSignal?.aborted) break;
    if (typeof read?.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(read.id)) continue;
    const answer = await answerRead(config, read, platform);
    if (drainSignal?.aborted) break;
    let saved = null;
    try { saved = await post(fetcher, config.server, `/api/computers/reads/${read.id}`, answer, config.token, { signal: drainSignal }); } catch { /* the owner's request ends on its own */ }
    const outcome = saved?.status !== 200 ? `not delivered (${saved ? `status ${saved.status}` : 'no connection'})` : answer.error ? 'refused' : 'answered';
    log(`${new Date().toLocaleTimeString()}  ${read.kind} "${String(read.folder).slice(0, 100)}": ${outcome}`);
  }
}

async function fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read = readFile, stat: statFile = stat }) {
  let config;
  try { config = await loadConfig(home, { readFile: read, stat: statFile }); } catch (error) {
    // Another program can lock the file for a moment (common on Windows). Damaged settings have no code and stop cleanly.
    if (error instanceof DamagedConfigError || !error.code) {
      return { stop: { ok: false, stop: true, message: error?.message || 'The helper settings are damaged. Run "forget", then pair again.' } };
    }
    if (!state.locked) log(`Cannot open the helper settings right now (${error.code}). Trying again.`);
    state.locked = true;
    return { locked: true, count: 0 };
  }
  state.locked = false;
  if (!config) return { stop: { ok: false, stop: true, message: 'Link this computer first with "pair".' } };
  let next;
  try { next = await post(fetcher, config.server, '/api/computers/reads/next', {}, config.token, { signal }); } catch { next = null; }
  if (signal?.aborted) return { locked: false, count: 0 };
  if (next?.status === 401) {
    return { stop: { ok: false, stop: true, message: 'This computer was removed in the app. Run "forget", then pair again.' } };
  }
  const reads = next?.status === 200 && Array.isArray(next.data?.reads) ? next.data.reads : [];
  await answerAndSaveReads({ config, reads, fetcher, log, platform, drainSignal });
  return { locked: false, count: reads.length };
}

/**
 * Answers waiting reads from Dua. When Realtime wakeup is configured and healthy, pauses HTTP polling
 * completely until a wakeup arrives, then runs a 2-second burst window before returning to idle. Falls
 * back to adaptive HTTP polling while Realtime is disconnected, and uses three-tier idle backoff
 * (2 s burst -> 15 s warm -> deep idle pause) when Realtime is not configured.
 */
export async function serveReads({
  home = defaultHome(), fetcher = fetch, log = console.log, sleep, signal, drainSignal, platform = process.platform,
  coordinator, wakeup, WebSocket: WebSocketImpl = globalThis.WebSocket,
  fallbackSchedule = FALLBACK_POLL_SCHEDULE_MS, reconnectSchedule,
  idle, now, readFile: read = readFile, stat: statFile = stat,
} = {}) {
  let ownedCoordinator = null;
  let activeCoordinator = coordinator ?? null;
  if (!activeCoordinator && wakeup) {
    ownedCoordinator = createWakeupCoordinator({ WebSocketImpl, signal, reconnectSchedule });
    ownedCoordinator.configure(wakeup);
    activeCoordinator = ownedCoordinator;
  }
  const activeIdle = idle ?? createIdleController({ now });
  const state = { locked: false };
  let fallbackIndex = 0;

  try {
    if (activeCoordinator) {
      const init = await activeCoordinator.waitForInit(signal);
      if (init === 'abort') return { ok: true, stop: true, message: 'Stopped.' };
    }
    while (!signal?.aborted) {
      if (activeCoordinator?.isConfigured()) {
        if (activeCoordinator.isConnecting()) {
          const event = await activeCoordinator.waitForReadEvent(signal);
          if (event === 'abort') break;
          if (event === 'healthy') continue;
          if (event === 'disconnected') {
            fallbackIndex = 0;
            continue;
          }
          // If a wakeup arrived right as it connected, fall through to healthy/wakeup handling below.
        }
        if (activeCoordinator.isHealthy()) {
          const event = await activeCoordinator.waitForReadEvent(signal);
          if (event === 'abort') break;
          if (event === 'disconnected') {
            fallbackIndex = 0;
            continue;
          }
          if (event === 'wakeup' || event === 'healthy') {
            const first = await fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read, stat: statFile });
            if (first.stop) return first.stop;
            if (first.count > 0) activeIdle.noteActivity();
            let remainingBurstMs = event === 'wakeup' || first.count > 0 ? READ_BURST_MS : 0;
            while (remainingBurstMs > 0 && !signal?.aborted && activeCoordinator.isHealthy()) {
              const burstEvent = await Promise.race([
                activeCoordinator.waitForReadEvent(signal),
                abortableSleep(READ_BURST_POLL_MS, signal, sleep).then(() => 'timeout'),
              ]);
              if (burstEvent === 'abort' || burstEvent === 'disconnected') break;
              const step = await fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read, stat: statFile });
              if (step.stop) return step.stop;
              if (step.count > 0 || burstEvent === 'wakeup' || activeCoordinator.consumePendingWakeup()) {
                if (step.count > 0) activeIdle.noteActivity();
                remainingBurstMs = READ_BURST_MS;
              } else {
                remainingBurstMs -= READ_BURST_POLL_MS;
              }
            }
          }
          continue;
        }
        // Realtime is configured but currently disconnected: adaptive HTTP fallback polling.
        const step = await fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read, stat: statFile });
        if (step.stop) return step.stop;
        if (step.count > 0) {
          fallbackIndex = 0;
          activeIdle.noteActivity();
        }
        const delay = fallbackSchedule[Math.min(fallbackIndex, fallbackSchedule.length - 1)];
        if (step.count === 0) fallbackIndex = Math.min(fallbackIndex + 1, fallbackSchedule.length - 1);
        const event = await Promise.race([
          activeCoordinator.waitForReadEvent(signal),
          abortableSleep(delay, signal, sleep).then(() => 'timeout'),
        ]);
        if (event === 'abort') break;
        if (event === 'healthy') {
          fallbackIndex = 0;
          const catchup = await fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read, stat: statFile });
          if (catchup.stop) return catchup.stop;
          if (catchup.count > 0) activeIdle.noteActivity();
        }
        continue;
      }

      // Three-tier adaptive HTTP polling (burst -> warm -> deep idle pause).
      if (activeIdle.readPollMs() === null) {
        const wake = activeIdle.waitForWake(signal);
        const reason = await wake.promise;
        if (reason === 'abort') break;
        continue;
      }
      const step = await fetchAndAnswerReads({ home, fetcher, log, platform, state, signal, drainSignal, readFile: read, stat: statFile });
      if (step.stop) return step.stop;
      if (step.count > 0) activeIdle.noteActivity();
      const delay = activeIdle.readPollMs();
      if (delay === null) continue;
      const wake = activeIdle.waitForWake(signal);
      try {
        const reason = await Promise.race([
          abortableSleep(delay, signal, sleep).then(() => 'timeout'),
          wake.promise,
        ]);
        if (reason === 'abort') break;
      } finally {
        wake.cancel();
      }
    }
    return { ok: true, stop: true, message: 'Stopped.' };
  } finally {
    ownedCoordinator?.close();
  }
}

const HELP = `Dua helper (tells Dua this computer is on; while "run" is open Dua AI can list and read text files in shared folders, read only)

  pair CODE [--name NAME] [--server URL]   link this computer with the code from the app
  share FOLDER                             share a folder (Dua sees its name; while run is open it can list and read text files in it)
  unshare NAME_OR_FOLDER                   stop sharing a folder
  status                                   show the link and the shared folders
  run                                      keep Dua ready via Realtime wakeup (falls back to polling; Ctrl+C stops)
  forget                                   delete the link on this computer`;

function formatParseArgsError(error) {
  const firstSentence = String(error?.message || '').split('.')[0].trim();
  if (error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    return `${firstSentence || 'Unknown option'}. Valid options are --name, --server, and --help.`;
  }
  if (error?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') {
    return `${firstSentence || 'Invalid option value'}.`;
  }
  return `Invalid command options: ${firstSentence || 'check the usage below'}.`;
}

export async function main(argv = process.argv.slice(2), {
  log = console.log, home = defaultHome(), fetcher = fetch, WebSocket: WebSocketImpl = globalThis.WebSocket,
  signal, shutdownGraceMs = SHUTDOWN_GRACE_MS, disconnectTimeoutMs = SHUTDOWN_DISCONNECT_TIMEOUT_MS,
  exit = code => process.exit(code),
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: { name: { type: 'string' }, server: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    if (error?.code?.startsWith('ERR_PARSE_ARGS_')) {
      log(`${formatParseArgsError(error)}\n\n${HELP}`);
      return 1;
    }
    throw error;
  }
  const { positionals, values } = parsed;
  if (values.help) { log(HELP); return 0; }
  const [command, argument] = positionals;
  let result;
  if (command === 'pair') result = await pair(argument, { name: values.name, server: values.server ?? DEFAULT_SERVER, home, fetcher });
  else if (command === 'share') result = await share(argument, { home });
  else if (command === 'unshare') result = await unshare(argument, { home });
  else if (command === 'status') result = await status({ home });
  else if (command === 'forget') result = await forget({ home });
  else if (command === 'run') {
    const controller = new AbortController();
    const drainController = new AbortController();
    const disconnectController = new AbortController();
    let stopping = false;
    let forcedExit = false;
    let graceTimer = null;

    const cleanupSignals = () => {
      clearTimeout(graceTimer);
      graceTimer = null;
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      signal?.removeEventListener('abort', onExternalAbort);
    };

    const onExternalAbort = () => {
      controller.abort();
      drainController.abort();
      disconnectController.abort();
    };
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    const onSignal = sig => {
      if (stopping) {
        forcedExit = true;
        drainController.abort();
        disconnectController.abort();
        cleanupSignals();
        exit(sig === 'SIGTERM' ? 143 : 130);
        return;
      }
      stopping = true;
      controller.abort();
      graceTimer = setTimeout(() => drainController.abort(), shutdownGraceMs);
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const coordinator = createWakeupCoordinator({ WebSocketImpl, signal: controller.signal });
    const idle = createIdleController();
    // Startup heartbeat registers folders and fetches Realtime wakeup config; serveReads answers read-only file requests.
    try {
      const [beat, reads] = await Promise.all([
        run({ home, fetcher, log, signal: controller.signal, drainSignal: drainController.signal, coordinator, idle }).finally(() => controller.abort()),
        serveReads({ home, fetcher, log, signal: controller.signal, drainSignal: drainController.signal, coordinator, idle }).finally(() => controller.abort()),
      ]);
      clearTimeout(graceTimer);
      graceTimer = null;
      if (forcedExit) return 130;
      if (!reads.ok && reads.message && reads.message !== beat.message) log(reads.message);
      if (!beat.ok || !reads.ok) return 1;
      if (stopping) {
        const disconnected = await disconnect({ home, fetcher, timeoutMs: disconnectTimeoutMs, signal: disconnectController.signal });
        if (!forcedExit) log(disconnected.message);
        return disconnected.unlinked ? 1 : 0;
      }
      return 0;
    } finally {
      coordinator.close();
      cleanupSignals();
    }
  } else { log(HELP); return command ? 1 : 0; }
  log(result.message);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error?.message || 'Unexpected error.'); process.exitCode = 1; });
}
