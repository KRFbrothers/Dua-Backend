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
  runWorkflowRuntime,
  runtimeIntervals,
} from '../src/core/workflow-runtime.mjs';
import { WorkflowError } from '../src/core/workflow-execution.mjs';
import { sealSession } from '../src/core/workflow-identity.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

// Synthetic fixtures only; no real session or production secret.
const PROJECT = 'dua-test-project';
const SECRET = 'DUA_WORKFLOW_OWNER_SESSION';
const META_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const SM_ACCESS = `https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/${SECRET}/versions/latest:access`;
const ENGINE_URL = 'https://engine.example.com';

const baseEnv = {
  ...filesEnv,
  DUA_WORKFLOW_OWNER_ID: UID,
  DUA_WORKFLOW_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
  GOOGLE_CLOUD_PROJECT: PROJECT,
  DUA_ENGINE_URL: ENGINE_URL,
  DUA_WORKFLOWS_ENABLED: '1',
};

const token = (seconds, sub = UID) =>
  'fixture.' +
  Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') +
  '.fixture';

const pack = value => Buffer.from(value, 'utf8').toString('base64');

function sealedFor(envOverride = baseEnv, sub = UID) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return sealSession({ access_token: token(3600, sub), refresh_token: 'fixture-refresh', expires_at: exp }, envOverride);
}

function runtimeRoutes({ latest = sealedFor(), onSecretAccess, onClaim, onDrain, extra = [] } = {}) {
  return [
    [META_TOKEN, () => Response.json({ access_token: 'metadata-token' })],
    [SM_ACCESS, () => {
      onSecretAccess?.();
      return Response.json({ payload: { data: pack(latest) } });
    }],
    [SUPA + '/rest/v1/rpc/dua_workflow_recover', () => Response.json({ recovered: 0 })],
    [SUPA + '/rest/v1/rpc/dua_worker_heartbeat', () => Response.json({ worker_id: 'worker-test-1' })],
    [SUPA + '/rest/v1/rpc/dua_worker_drain', (_url, _init, call) => {
      onDrain?.(call);
      return Response.json({ drained: true });
    }],
    [SUPA + '/rest/v1/rpc/dua_tasks_reap', () => Response.json([])],
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', (_url, _init, call) => {
      onClaim?.(call);
      return Response.json([]);
    }],
    ...extra,
  ];
}

test('runWorkflowRuntime rejects non-HTTPS, non-root, credentialed, query, and hash DUA_ENGINE_URL values', async () => {
  const invalidUrls = [
    'http://engine.example.com',
    'https://engine.example.com/api',
    'https://user@engine.example.com',
    'https://user:pass@engine.example.com',
    'https://engine.example.com/?debug=1',
    'https://engine.example.com/#section',
  ];

  for (const url of invalidUrls) {
    const fetcher = router([]);
    const controller = new AbortController();
    await assert.rejects(
      runWorkflowRuntime({
        env: { ...baseEnv, DUA_ENGINE_URL: url },
        fetcher,
        signal: controller.signal,
        log: () => {},
      }),
      err => {
        assert.ok(err instanceof WorkflowError);
        assert.match(err.message, /Invalid worker engine URL/);
        return true;
      },
    );
    assert.equal(fetcher.calls.length, 0, `no fetch expected for invalid URL ${url}`);
  }
});

function withAuthUser(id, baseFetcher) {
  const fetcher = async (url, init = {}) => {
    if (String(url) === SUPA + '/auth/v1/user') {
      baseFetcher.calls.push({ url: String(url), method: init.method || 'GET', headers: new Headers(init.headers), body: init.body });
      return Response.json({ id, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    }
    return baseFetcher(url, init);
  };
  fetcher.calls = baseFetcher.calls;
  fetcher.find = baseFetcher.find;
  return fetcher;
}

test('runWorkflowRuntime fails closed with 403 when resolved session owner mismatches startup owner', async () => {
  // Auth returning a different user fails closed during verification before any recovery RPC.
  const wrongAuthOnly = withAuthUser(OTHER, router(runtimeRoutes()));
  await assert.rejects(
    runWorkflowRuntime({
      env: { ...baseEnv },
      fetcher: wrongAuthOnly,
      signal: new AbortController().signal,
      log: () => {},
    }),
    err => err instanceof WorkflowError,
  );
  assert.equal(wrongAuthOnly.find(SUPA + '/rest/v1/rpc/dua_workflow_recover').length, 0);

  // If getOwner resolves a session for a different owner than startup captured, recover throws 403.
  const mutableEnv = { ...baseEnv };
  const otherSealed = sealedFor({ ...baseEnv, DUA_WORKFLOW_OWNER_ID: OTHER }, OTHER);
  const mismatchFetcher = withAuthUser(OTHER, router(runtimeRoutes({
    latest: otherSealed,
    onSecretAccess() {
      mutableEnv.DUA_WORKFLOW_OWNER_ID = OTHER;
    },
  })));
  await assert.rejects(
    runWorkflowRuntime({
      env: mutableEnv,
      fetcher: mismatchFetcher,
      signal: new AbortController().signal,
      log: () => {},
    }),
    err => {
      assert.ok(err instanceof WorkflowError);
      assert.equal(err.status, 403);
      assert.match(err.message, /does not belong to its configured owner/);
      return true;
    },
  );
  assert.equal(mismatchFetcher.find(SUPA + '/rest/v1/rpc/dua_workflow_recover').length, 0);
});

test('runWorkflowRuntime runs startup recovery, registers worker, skips reaper by default, and drains before stopped on abort', async () => {
  const controller = new AbortController();
  const events = [];
  const timeline = [];
  const fetcher = router(runtimeRoutes({
    onClaim() {
      setImmediate(() => controller.abort());
    },
    onDrain() {
      timeline.push('drain_rpc');
    },
  }));

  await runWorkflowRuntime({
    env: { ...baseEnv, DUA_WORKER_ID: 'worker-test-1', DUA_BUILD_VERSION: 'sha-test-1' },
    fetcher,
    signal: controller.signal,
    log: (event, detail) => {
      events.push({ event, detail });
      if (event === 'stopped') timeline.push('log_stopped');
    },
  });

  const recoverCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_workflow_recover');
  assert.equal(recoverCalls.length, 1);
  assert.deepEqual(recoverCalls[0].json, { p_owner: UID });

  const heartbeatCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_worker_heartbeat');
  assert.ok(heartbeatCalls.length >= 1);
  assert.deepEqual(heartbeatCalls[0].json, {
    p_worker: 'worker-test-1',
    p_kind: 'workflow',
    p_version: 'sha-test-1',
    p_capacity: 1,
    p_active: 0,
  });

  assert.equal(fetcher.find(SUPA + '/rest/v1/rpc/dua_tasks_reap').length, 0);

  const drainCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_worker_drain');
  assert.equal(drainCalls.length, 1);
  assert.deepEqual(drainCalls[0].json, { p_worker: 'worker-test-1', p_draining: true });

  const names = events.map(entry => entry.event);
  assert.ok(names.includes('startup_configured'));
  assert.ok(names.includes('worker_registered'));
  assert.ok(!names.includes('reaper_started'));
  assert.equal(names.at(-1), 'stopped');
  assert.deepEqual(events.find(entry => entry.event === 'worker_registered')?.detail, { workerId: 'worker-test-1' });
  assert.deepEqual(timeline, ['drain_rpc', 'log_stopped']);
});

test('runWorkflowRuntime starts optional task reaper when DUA_TASK_REAPER=1 and generates workerId when omitted', async () => {
  const controller = new AbortController();
  const events = [];
  const fetcher = router(runtimeRoutes({
    onClaim() {
      setImmediate(() => controller.abort());
    },
  }));

  await runWorkflowRuntime({
    env: { ...baseEnv, DUA_TASK_REAPER: '1' },
    fetcher,
    signal: controller.signal,
    log: (event, detail) => events.push({ event, detail }),
  });

  const registered = events.find(entry => entry.event === 'worker_registered');
  assert.ok(registered?.detail?.workerId);
  assert.match(registered.detail.workerId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

  assert.ok(events.some(entry => entry.event === 'reaper_started'));
  assert.ok(fetcher.find(SUPA + '/rest/v1/rpc/dua_tasks_reap').length >= 1);

  const drainCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_worker_drain');
  assert.equal(drainCalls.length, 1);
  assert.equal(drainCalls[0].json.p_worker, registered.detail.workerId);
  assert.equal(events.at(-1)?.event, 'stopped');
});

test('runWorkflowRuntime logs claim-loop errors and still drains cleanly on abort', async () => {
  const controller = new AbortController();
  const events = [];
  const fetcher = router(runtimeRoutes());

  await runWorkflowRuntime({
    env: { ...baseEnv, DUA_WORKFLOWS_ENABLED: '0', DUA_WORKER_ID: 'worker-err-1' },
    fetcher,
    signal: controller.signal,
    log: (event, detail) => {
      events.push({ event, detail });
      if (event === 'execution_or_identity_unavailable') setImmediate(() => controller.abort());
    },
  });

  assert.ok(events.some(entry => entry.event === 'execution_or_identity_unavailable'));
  assert.equal(fetcher.find(SUPA + '/rest/v1/rpc/dua_workflow_claim').length, 0);
  const drainCalls = fetcher.find(SUPA + '/rest/v1/rpc/dua_worker_drain');
  assert.equal(drainCalls.length, 1);
  assert.deepEqual(drainCalls[0].json, { p_worker: 'worker-err-1', p_draining: true });
  assert.equal(events.at(-1)?.event, 'stopped');
});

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
