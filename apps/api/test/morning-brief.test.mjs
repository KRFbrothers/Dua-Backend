import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import {
  DEFAULT_BRIEF_CRON,
  EMPTY_BRIEF_TEXT,
  FAILED_BRIEF_TEXT,
  istDateKey,
  maybeMorningBrief,
  resetMorningBriefState,
  resolveBriefSchedule,
} from '../src/core/morning-brief.mjs';
import { tickAgentTriggers } from '../src/core/workflow-automation.mjs';
import { runWorkerOnce } from '../src/core/workflow-worker.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const owner = { user: { id: UID }, token: 'user-token' };
const engineEnv = { ...filesEnv, DUA_ENGINE_URL: 'https://engine.test', DUA_WORKFLOWS_ENABLED: '1', DUA_WORKFLOW_AUTOMATION_ENABLED: '1' };

// 11:05 IST on 2026-12-14 = 05:35:00Z on 2026-12-14.
const AFTER_11_IST = new Date('2026-12-14T05:35:00.000Z');
// 10:55 IST on 2026-12-14 = 05:25:00Z on 2026-12-14.
const BEFORE_11_IST = new Date('2026-12-14T05:25:00.000Z');

test('resolveBriefSchedule uses configured Dua AI brief trigger or falls back to 11 AM IST', () => {
  assert.deepEqual(resolveBriefSchedule([]), { enabled: true, cronExpr: DEFAULT_BRIEF_CRON, trigger: null });
  const trig = { id: 't1', agent_id: 'dua-ai', trigger_type: 'schedule', cron_expr: '30 8 * * *', prompt: 'Morning brief', enabled: true };
  assert.deepEqual(resolveBriefSchedule([trig]), { enabled: true, cronExpr: '30 8 * * *', trigger: trig });
  assert.deepEqual(resolveBriefSchedule([{ ...trig, enabled: false }]), { enabled: false, cronExpr: null, trigger: null });
});

test('maybeMorningBrief skips before scheduled brief time without touching tasks or engine', async () => {
  resetMorningBriefState();
  const fetcher = router([
    [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
  ]);
  const res = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: BEFORE_11_IST });
  assert.equal(res.skipped, true);
  assert.equal(res.reason, 'not_due_today');
  assert.equal(fetcher.calls.some(c => c.url.includes('engine.test')), false);
});

test('maybeMorningBrief gathers schedules, open/stuck tasks, and failed 24h runs into one /api/brief call and avoids duplicate trigger queuing', async () => {
  resetMorningBriefState();
  const saved = [];
  const patchedTriggers = [];
  const briefTrigId = 'aaaaaaaa-0000-4000-8000-000000000010';
  const otherTrigId = 'aaaaaaaa-0000-4000-8000-000000000020';
  const triggers = [
    { id: briefTrigId, agent_id: 'dua-ai', trigger_type: 'schedule', cron_expr: '0 11 * * *', prompt: 'Morning brief', enabled: true, last_run_at: null, created_at: '2026-12-01T00:00:00Z' },
    { id: otherTrigId, agent_id: 'dua-ai', trigger_type: 'schedule', cron_expr: '30 9 * * *', prompt: 'Check backups', enabled: true, last_run_at: '2026-12-14T04:00:00Z', created_at: '2026-12-01T00:00:00Z' },
  ];
  const engineBodies = [];
  const fetcher = router([
    [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json(triggers)],
    [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json(saved)],
    [SUPA + '/rest/v1/dua_tasks?select=', () => Response.json([
      { task_id: 'task-1', title: 'Ship PR', status: 'waiting', end_reason: null, started_at_ms: 0, updated_at_ms: AFTER_11_IST.getTime() },
      { task_id: 'task-2', title: 'Stuck build', status: 'running', end_reason: null, started_at_ms: AFTER_11_IST.getTime() - 20 * 60 * 1000, updated_at_ms: AFTER_11_IST.getTime() },
    ])],
    [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([
      { id: 'exec-1', workflow_id: `agent-trigger:${otherTrigId}`, title: 'Trigger: Dua AI', status: 'failed', error: 'Timed out', updated_at: '2026-12-14T04:05:00Z' },
    ])],
    ['https://engine.test/api/brief', (_url, _init, call) => {
      engineBodies.push(call.json);
      return Response.json({ text: 'Backups ran at 9:30 AM and failed.\nShip PR task is waiting.\nStuck build needs attention.' });
    }],
    [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', (_url, _init, call) => {
      saved.splice(0, saved.length, call.json);
      return new Response(null, { status: 201 });
    }],
    [SUPA + '/rest/v1/dua_agent_triggers?id=', (_url, _init, call) => {
      patchedTriggers.push(call.json);
      return new Response(null, { status: 204 });
    }],
  ]);

  // tickAgentTriggers must NOT separately enqueue the Morning brief trigger.
  const tickQueued = await tickAgentTriggers({ owner, env: engineEnv, fetcher, now: AFTER_11_IST });
  assert.equal(tickQueued, 0);

  const first = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: AFTER_11_IST });
  assert.equal(first.skipped, false);
  assert.equal(first.status, 'ok');
  assert.equal(engineBodies.length, 1);
  assert.match(engineBodies[0].summary, /Check backups/);
  assert.match(engineBodies[0].summary, /Ship PR/);
  assert.match(engineBodies[0].summary, /Stuck build/);
  assert.match(engineBodies[0].summary, /Timed out/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'ok');
  assert.equal(saved[0].slot_day, '2026-12-14');
  assert.deepEqual(patchedTriggers, [{ last_run_at: '2026-12-14T05:30:00.000Z' }]);

  // Same-day ticks never make a second model call (even if memory guard is cleared and DB row already exists).
  resetMorningBriefState();
  const second = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: AFTER_11_IST });
  assert.equal(second.skipped, true);
  assert.equal(engineBodies.length, 1);
});

test('maybeMorningBrief writes fixed Hinglish empty line with zero model calls when data is empty', async () => {
  resetMorningBriefState();
  const saved = [];
  const fetcher = router([
    [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_tasks?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', (_url, _init, call) => {
      saved.push(call.json);
      return new Response(null, { status: 201 });
    }],
  ]);

  const res = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: AFTER_11_IST });
  assert.equal(res.skipped, false);
  assert.equal(res.status, 'empty');
  assert.equal(res.text, EMPTY_BRIEF_TEXT);
  assert.equal(fetcher.calls.some(c => c.url.includes('engine.test')), false);
  assert.equal(saved[0].status, 'empty');
});

test('maybeMorningBrief stores "brief failed" and does not retry until next day when engine fails or hits token limit', async () => {
  resetMorningBriefState();
  const saved = [];
  let engineCalls = 0;
  const fetcher = router([
    [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json(saved)],
    [SUPA + '/rest/v1/dua_tasks?select=', () => Response.json([
      { task_id: 'task-1', title: 'Pending task', status: 'waiting', end_reason: null, started_at_ms: 0, updated_at_ms: AFTER_11_IST.getTime() },
    ])],
    [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([])],
    ['https://engine.test/api/brief', () => {
      engineCalls += 1;
      return Response.json({ error: 'Daily agent token limit reached.', code: 'token_limit' }, { status: 429 });
    }],
    [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', (_url, _init, call) => {
      saved.splice(0, saved.length, call.json);
      return new Response(null, { status: 201 });
    }],
  ]);

  const first = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: AFTER_11_IST });
  assert.equal(first.status, 'failed');
  assert.notEqual(first.text, FAILED_BRIEF_TEXT);
  assert.match(first.text, /token limit/i);
  assert.equal(engineCalls, 1);

  // Later ticks the same day (memory OR persisted row) do NOT retry the model call.
  const retrySameDay = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: new Date('2026-12-14T08:00:00.000Z') });
  assert.equal(retrySameDay.skipped, true);
  resetMorningBriefState();
  const retryAfterRestart = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: new Date('2026-12-14T09:00:00.000Z') });
  assert.equal(retryAfterRestart.skipped, true);
  assert.equal(engineCalls, 1);

  // Next IST day is eligible once today's failed day passes.
  const nextDay = await maybeMorningBrief({ owner, env: engineEnv, fetcher, now: new Date('2026-12-15T05:35:00.000Z') });
  assert.equal(nextDay.status, 'failed');
  assert.equal(engineCalls, 2);
});

test('GET /api/brief/latest enforces owner auth and returns 404 when empty or latest brief when present', async () => {
  let rows = [];
  const friendEnv = { ...filesEnv, DUA_AI_OWNER_USER_ID: UID };
  const fetcher = async (url, init = {}) => {
    url = String(url);
    const headers = new Headers(init.headers);
    if (url === SUPA + '/auth/v1/user') {
      const tok = headers.get('authorization');
      if (tok === 'Bearer owner-token') return Response.json({ id: UID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
      if (tok === 'Bearer other-token') return Response.json({ id: OTHER, email: 'friend@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
      return new Response(null, { status: 401 });
    }
    if (url.startsWith(SUPA + '/rest/v1/dua_morning_briefs?select=')) {
      return Response.json(rows);
    }
    throw new Error('Unexpected fetch ' + url);
  };

  const unauth = await handleService(new Request('https://dua.test/api/brief/latest'), { env: friendEnv, fetcher });
  assert.equal(unauth.status, 401);

  const nonOwner = await handleService(
    new Request('https://dua.test/api/brief/latest', { headers: { authorization: 'Bearer other-token' } }),
    { env: friendEnv, fetcher },
  );
  assert.equal(nonOwner.status, 403);

  const missing = await handleService(
    new Request('https://dua.test/api/brief/latest', { headers: { authorization: 'Bearer owner-token' } }),
    { env: friendEnv, fetcher },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');

  rows = [{ text: 'Line 1\nLine 2\nLine 3', status: 'ok', created_at: '2026-12-14T05:30:05.000Z' }];
  const found = await handleService(
    new Request('https://dua.test/api/brief/latest', { headers: { authorization: 'Bearer owner-token' } }),
    { env: friendEnv, fetcher },
  );
  assert.equal(found.status, 200);
  assert.equal(found.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await found.json(), {
    text: 'Line 1\nLine 2\nLine 3',
    status: 'ok',
    createdAt: '2026-12-14T05:30:05.000Z',
  });
});

test('runWorkerOnce invokes maybeMorningBrief only when DUA_WORKFLOW_AUTOMATION_ENABLED=1', async () => {
  resetMorningBriefState();
  const todayIst = istDateKey();
  // Noon IST today guarantees we are past 11:00 IST if worker runs without explicit now, or returns slot_day match.
  for (const flag of ['0', '1']) {
    const fetcher = router([
      [SUPA + '/rest/v1/rpc/dua_workflow_tick', () => Response.json([])],
      [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json([{ slot_day: todayIst, status: 'ok' }])],
      [SUPA + '/rest/v1/dua_tasks?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', () => new Response(null, { status: 201 })],
      [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([])],
    ]);
    const getOwner = async () => owner;
    await runWorkerOnce({
      env: { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1', DUA_WORKFLOW_AUTOMATION_ENABLED: flag },
      fetcher,
      getOwner,
      log: () => {},
    });
    assert.equal(fetcher.calls.some(c => c.url.includes('dua_morning_briefs') || c.url.includes('dua_agent_triggers')), flag === '1');
  }
});

test('runWorkerOnce shares one dua_agent_triggers fetch between tickAgentTriggers and maybeMorningBrief and respects runScheduleTick=false', async () => {
  resetMorningBriefState();
  const briefTrigId = 'aaaaaaaa-0000-4000-8000-000000000031';
  const disabledTrigId = 'aaaaaaaa-0000-4000-8000-000000000032';
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_tick', () => Response.json([])],
    [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([
      { id: briefTrigId, agent_id: 'dua-ai', trigger_type: 'schedule', cron_expr: '0 11 * * *', prompt: 'Morning brief', enabled: false, last_run_at: null, created_at: '2026-11-01T00:00:00Z' },
      { id: disabledTrigId, agent_id: 'research-bot', trigger_type: 'schedule', cron_expr: '* * * * *', prompt: 'Disabled digest', enabled: false, last_run_at: null, created_at: '2026-11-01T00:00:00Z' },
    ])],
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([])],
  ]);
  const getOwner = async () => owner;
  await runWorkerOnce({
    env: { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1', DUA_WORKFLOW_AUTOMATION_ENABLED: '1' },
    fetcher,
    getOwner,
    log: () => {},
  });
  // Exactly one dua_agent_triggers GET served both tickAgentTriggers and maybeMorningBrief;
  // disabled brief trigger stayed disabled (no dua_morning_briefs read) and disabled schedule trigger was skipped.
  assert.equal(fetcher.calls.filter(c => c.url.includes('dua_agent_triggers')).length, 1);
  assert.equal(fetcher.calls.filter(c => c.url.includes('dua_morning_briefs')).length, 0);
  assert.equal(fetcher.calls.filter(c => c.url.includes('dua_workflow_enqueue')).length, 0);

  // When runScheduleTick and runWorkflowTick are false, only dua_workflow_claim runs.
  const claimOnlyFetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([])],
  ]);
  assert.equal(await runWorkerOnce({
    env: { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1', DUA_WORKFLOW_AUTOMATION_ENABLED: '1' },
    fetcher: claimOnlyFetcher,
    getOwner,
    log: () => {},
    runWorkflowTick: false,
    runScheduleTick: false,
  }), false);
  assert.equal(claimOnlyFetcher.calls.length, 1);
  assert.match(claimOnlyFetcher.calls[0].url, /rpc\/dua_workflow_claim$/);
});
