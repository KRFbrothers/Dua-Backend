import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ACTIVE_POLL_DELAY_MS,
  DEFAULT_IDLE_MAX_MS,
  DEFAULT_RECOVERY_INTERVAL_MS,
  DEFAULT_SCHEDULE_CADENCE_MS,
  createAuthAwareFetcher,
  nextPollDelayMs,
  runWorkerLoop,
  runtimeIntervals,
} from '../src/core/workflow-runtime.mjs';
import { WorkflowError } from '../src/core/workflow-execution.mjs';
import { filesEnv, SUPA, UID } from './files-helpers.mjs';

test('runtimeIntervals uses sensible defaults and clamps env overrides', () => {
  assert.deepEqual(runtimeIntervals({}), {
    activePollMs: ACTIVE_POLL_DELAY_MS,
    idleMaxMs: DEFAULT_IDLE_MAX_MS,
    scheduleCadenceMs: DEFAULT_SCHEDULE_CADENCE_MS,
    recoveryIntervalMs: DEFAULT_RECOVERY_INTERVAL_MS,
  });
  assert.equal(ACTIVE_POLL_DELAY_MS, 3_000);
  assert.equal(DEFAULT_IDLE_MAX_MS, 30_000);
  assert.equal(DEFAULT_SCHEDULE_CADENCE_MS, 60_000);
  assert.equal(DEFAULT_RECOVERY_INTERVAL_MS, 60_000);

  assert.deepEqual(runtimeIntervals({
    DUA_WORKFLOW_IDLE_MAX_SECONDS: '45',
    DUA_WORKFLOW_SCHEDULE_CADENCE_SECONDS: '90',
    DUA_WORKFLOW_RECOVERY_INTERVAL_SECONDS: '120',
  }), {
    activePollMs: 3_000,
    idleMaxMs: 45_000,
    scheduleCadenceMs: 90_000,
    recoveryIntervalMs: 120_000,
  });

  assert.deepEqual(runtimeIntervals({
    DUA_WORKFLOW_IDLE_MAX_SECONDS: '1',
    DUA_WORKFLOW_SCHEDULE_CADENCE_SECONDS: '999',
    DUA_WORKFLOW_RECOVERY_INTERVAL_SECONDS: 'bad',
  }), {
    activePollMs: 3_000,
    idleMaxMs: 3_000,
    scheduleCadenceMs: 300_000,
    recoveryIntervalMs: 60_000,
  });
});

test('nextPollDelayMs backs off progressively when idle and resets to 3s on claim', () => {
  assert.equal(nextPollDelayMs(0), 3_000);
  assert.equal(nextPollDelayMs(1), 6_000);
  assert.equal(nextPollDelayMs(2), 12_000);
  assert.equal(nextPollDelayMs(3), 24_000);
  assert.equal(nextPollDelayMs(4), 30_000);
  assert.equal(nextPollDelayMs(10), 30_000);
  assert.equal(nextPollDelayMs(3, { baseMs: 3_000, maxMs: 15_000 }), 15_000);
});

test('runWorkerLoop backs off on idle, resets to 3s when work is claimed, and gates schedule ticks to 60s cadence', async () => {
  const stop = new AbortController();
  let clock = 1_000_000;
  const sleeps = [];
  const calls = [];
  // Claim pattern: 5 idle cycles -> 1 claimed run -> 1 idle cycle -> stop
  const outcomes = [false, false, false, false, false, true, false];
  let idx = 0;

  await runWorkerLoop({
    env: { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1', DUA_WORKFLOW_AUTOMATION_ENABLED: '1' },
    signal: stop.signal,
    identity: {
      getOwner: async () => ({ user: { id: UID }, token: 'user-token' }),
      invalidate: () => {},
    },
    intervals: runtimeIntervals({}),
    now: () => clock,
    runOnce: async ({ runWorkflowTick, runScheduleTick }) => {
      calls.push({ at: clock, runWorkflowTick, runScheduleTick });
      return outcomes[idx++] ?? false;
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      if (idx >= outcomes.length) stop.abort();
    },
    log: () => {},
  });

  // Backoff: 6s, 12s, 24s, 30s, 30s -> claimed resets to 3s -> idle steps back to 6s.
  assert.deepEqual(sleeps, [6_000, 12_000, 24_000, 30_000, 30_000, 3_000, 6_000]);
  // Schedule/workflow ticks ran at t=0, skipped at +6s, +18s, +42s, ran again at +72s, skipped at +102s, +105s.
  assert.deepEqual(
    calls.map(c => c.runScheduleTick),
    [true, false, false, false, true, false, false],
  );
  assert.deepEqual(
    calls.map(c => c.runWorkflowTick),
    [true, false, false, false, true, false, false],
  );
});

test('runWorkerLoop and createAuthAwareFetcher invalidate identity cache immediately on 401/403', async () => {
  let invalidations = 0;
  const wrapped = createAuthAwareFetcher(
    async (url) => {
      if (String(url).includes('/401')) return new Response(null, { status: 401 });
      if (String(url).includes('/403')) return new Response(null, { status: 403 });
      return new Response(null, { status: 200 });
    },
    { env: filesEnv, onAuthError: () => { invalidations += 1; } },
  );

  await wrapped(SUPA + '/rest/v1/ok');
  assert.equal(invalidations, 0);
  await wrapped(SUPA + '/rest/v1/401');
  assert.equal(invalidations, 1);
  await wrapped(SUPA + '/rest/v1/403');
  assert.equal(invalidations, 2);
  // Non-Supabase URLs do not invalidate Supabase owner cache.
  await wrapped('https://other.example/401');
  assert.equal(invalidations, 2);

  // Thrown 401/403 WorkflowError in runWorkerLoop also invalidates identity cache.
  const stop = new AbortController();
  const logs = [];
  await runWorkerLoop({
    env: { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1' },
    signal: stop.signal,
    identity: {
      getOwner: async () => ({ user: { id: UID }, token: 'user-token' }),
      invalidate: () => { invalidations += 1; },
    },
    runOnce: async () => { throw new WorkflowError('Session expired', 401); },
    sleep: async () => { stop.abort(); },
    log: (event) => logs.push(event),
  });
  assert.equal(invalidations, 3);
  assert.deepEqual(logs, ['execution_or_identity_unavailable']);
});

test('workflow-worker.env.example documents all new worker tuning variables', () => {
  const template = readFileSync(new URL('../operations/workflow-worker.env.example', import.meta.url), 'utf8');
  for (const name of [
    'DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS',
    'DUA_WORKFLOW_IDLE_MAX_SECONDS',
    'DUA_WORKFLOW_SCHEDULE_CADENCE_SECONDS',
    'DUA_WORKFLOW_RECOVERY_INTERVAL_SECONDS',
    'DUA_WORKER_HEARTBEAT_INTERVAL_SECONDS',
  ]) {
    assert.ok(template.includes(name), `Missing ${name} in workflow-worker.env.example`);
  }
});
