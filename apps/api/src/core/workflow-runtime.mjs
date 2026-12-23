import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { identityConfig, createWorkflowIdentity } from './workflow-identity.mjs';
import { executionDb, WorkflowError, requireEnabled } from './workflow-execution.mjs';
import { runWorkerOnce } from './workflow-worker.mjs';
import { startHeartbeat, drainWorker } from './worker-health.mjs';
import { startTaskReaper, reaperEnabled } from './task-reaper.mjs';

export const ACTIVE_POLL_DELAY_MS = 3_000;
export const DEFAULT_IDLE_MAX_MS = 30_000;
export const DEFAULT_SCHEDULE_CADENCE_MS = 60_000;
export const DEFAULT_RECOVERY_INTERVAL_MS = 60_000;

function parseIntervalSeconds(raw, { fallback, min, max }) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback * 1000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback * 1000;
  return Math.min(Math.max(min, Math.trunc(parsed)), max) * 1000;
}

export function runtimeIntervals(env = process.env) {
  return {
    activePollMs: ACTIVE_POLL_DELAY_MS,
    idleMaxMs: parseIntervalSeconds(env?.DUA_WORKFLOW_IDLE_MAX_SECONDS, { fallback: 30, min: 3, max: 300 }),
    scheduleCadenceMs: parseIntervalSeconds(env?.DUA_WORKFLOW_SCHEDULE_CADENCE_SECONDS, { fallback: 60, min: 10, max: 300 }),
    recoveryIntervalMs: parseIntervalSeconds(env?.DUA_WORKFLOW_RECOVERY_INTERVAL_SECONDS, { fallback: 60, min: 10, max: 600 }),
  };
}

export function nextPollDelayMs(idleStreak, { baseMs = ACTIVE_POLL_DELAY_MS, maxMs = DEFAULT_IDLE_MAX_MS } = {}) {
  const effectiveMax = Math.max(baseMs, maxMs);
  if (idleStreak <= 0) return baseMs;
  const scaled = baseMs * (2 ** Math.min(idleStreak, 10));
  return Math.min(effectiveMax, scaled);
}

export function createAuthAwareFetcher(fetcher, { env, onAuthError }) {
  const supaBase = String(env?.SUPABASE_URL || '').replace(/\/$/, '');
  if (!supaBase) return fetcher;
  return async (url, init) => {
    const response = await fetcher(url, init);
    if (String(url).startsWith(supaBase) && (response.status === 401 || response.status === 403)) {
      onAuthError?.();
    }
    return response;
  };
}

export async function runWorkerLoop({
  env = process.env,
  fetcher = fetch,
  signal,
  identity,
  intervals = runtimeIntervals(env),
  runOnce = runWorkerOnce,
  sleep = (ms, sig) => delay(ms, undefined, { signal: sig }),
  now = () => Date.now(),
  log = event => console.info(JSON.stringify({ source: 'dua-workflow', event })),
}) {
  let idleStreak = 0;
  let lastScheduleTickAt = 0;
  const automationEnabled = env.DUA_WORKFLOW_AUTOMATION_ENABLED === '1';
  while (!signal.aborted) {
    const tickStart = now();
    const scheduleDue = lastScheduleTickAt === 0 || tickStart - lastScheduleTickAt >= intervals.scheduleCadenceMs;
    let claimed = false;
    try {
      requireEnabled(env);
      claimed = await runOnce({
        env,
        fetcher,
        signal,
        getOwner: identity.getOwner,
        runWorkflowTick: scheduleDue,
        runScheduleTick: scheduleDue,
        onAuthError: identity.invalidate,
      });
      if (scheduleDue) lastScheduleTickAt = now();
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) identity.invalidate?.();
      if (!signal.aborted) log('execution_or_identity_unavailable');
    }
    idleStreak = claimed ? 0 : idleStreak + 1;
    let delayMs = nextPollDelayMs(idleStreak, { baseMs: intervals.activePollMs, maxMs: intervals.idleMaxMs });
    if (automationEnabled && lastScheduleTickAt > 0 && intervals.idleMaxMs > intervals.scheduleCadenceMs) {
      const untilNextSchedule = Math.max(intervals.activePollMs, intervals.scheduleCadenceMs - (now() - lastScheduleTickAt));
      delayMs = Math.min(delayMs, untilNextSchedule);
    }
    try { await sleep(delayMs, signal); } catch { break; }
  }
}

export async function runWorkflowRuntime({ env = process.env, fetcher = fetch, signal, log = event => console.info(JSON.stringify({ source: 'dua-workflow', event })) }) {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new WorkflowError('Worker requires Node 24 or newer.');
  const { owner } = identityConfig(env);
  const engine = new URL(env.DUA_ENGINE_URL);
  if (engine.protocol !== 'https:' || engine.pathname !== '/' || engine.username || engine.password || engine.search || engine.hash) throw new WorkflowError('Invalid worker engine URL.');
  const intervals = runtimeIntervals(env);
  const identity = createWorkflowIdentity({ env, fetcher });
  const authAwareFetcher = createAuthAwareFetcher(fetcher, { env, onAuthError: identity.invalidate });
  const recover = async (sig) => {
    const session = await identity.getOwner(env, fetcher, sig);
    if (session.user.id !== owner) {
      identity.invalidate();
      throw new WorkflowError('Worker session does not belong to its configured owner.', 403);
    }
    try {
      await executionDb('rpc/dua_workflow_recover', { env, fetcher: authAwareFetcher, signal: sig, token: session.token, body: { p_owner: session.user.id } });
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) identity.invalidate();
      throw error;
    }
  };
  // Recovery waits for a verified owner session; it never starts work.
  await recover(signal);
  log('startup_configured');

  // Phase 3 items 4.1 to 4.4: register this worker and keep its heartbeat fresh, so a
  // dead worker is visible instead of only being noticed on the next claim attempt.
  // A stable id per process, not per run: the registry row must survive a claim loop.
  const workerId = String(env.DUA_WORKER_ID || '').trim() || randomUUID();
  const stopHeartbeat = startHeartbeat({
    env, fetcher, workerId, kind: 'workflow',
    version: String(env.DUA_BUILD_VERSION || ''), capacity: 1,
    log: (event, detail) => log(event, detail),
  });
  log('worker_registered', { workerId });

  // Phase 3 item 2.1: the background reaper. Opt in per deployment, because only one
  // process should sweep, and a Cloud Run instance that scales to zero must not be it.
  const stopReaper = reaperEnabled(env)
    ? startTaskReaper({ env, fetcher, log: (event, detail) => log(event, detail) })
    : () => {};
  if (reaperEnabled(env)) log('reaper_started');

  const recoveryStop = new AbortController();
  const recoverySignal = AbortSignal.any([signal, recoveryStop.signal]);
  const recovery = (async () => {
    while (!recoverySignal.aborted) {
      try {
        await delay(intervals.recoveryIntervalMs, undefined, { signal: recoverySignal });
        await recover(recoverySignal);
      } catch { if (!recoverySignal.aborted) log('recovery_unavailable'); }
    }
  })();
  try {
    await runWorkerLoop({ env, fetcher: authAwareFetcher, signal, identity, intervals, log });
  } finally {
    // Drain first so no new claim is taken, then stop the loops. In-flight work is
    // allowed to finish: the heartbeat stops, but the claim loop exits on its own signal.
    await drainWorker({ env, fetcher, workerId }).catch(() => null);
    stopReaper();
    stopHeartbeat();
    recoveryStop.abort();
    await recovery;
    log('stopped');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController();
  process.on('SIGTERM', () => stop.abort()); process.on('SIGINT', () => stop.abort());
  try { await runWorkflowRuntime({ signal: stop.signal }); }
  catch { console.error('Workflow startup failed. Check the runtime migration, owner identity and configuration.'); process.exitCode = 1; }
}
