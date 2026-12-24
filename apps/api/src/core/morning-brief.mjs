// Automated daily Morning brief (at the owner's brief schedule, default 11:00 AM IST)
// and GET /api/brief/latest read endpoint.
//
// Reads existing owner-scoped data without extra model calls (today's IST schedules,
// open/stuck /api/tasks rows, and agent schedule runs that failed in the last 24 hours),
// skips the model call completely when everything is empty, and otherwise makes at most
// ONE short call to dua-ai-engine POST /api/brief (which enforces AGENT_DAILY_TOKEN_LIMIT).
// A failure stores status='failed' ('brief failed') and is not retried until the next IST day.
import { resolveOwner, StorageError } from './storage.mjs';
import { executionConfig, WorkflowError } from './workflow-execution.mjs';
import { isMorningBriefTrigger, parseCron, latestCronSlot } from './workflow-automation.mjs';
import { OFFICIAL_AGENT_ID } from './agents-skills.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { API_ERRORS } from './error-catalog.mjs';

const IST_OFFSET_MS = 330 * 60 * 1000;
const TASK_STUCK_AFTER_MS = 10 * 60 * 1000;
const FAILED_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_BRIEF_CRON = '0 11 * * *';
export const EMPTY_BRIEF_TEXT = API_ERRORS.emptyBrief;
export const FAILED_BRIEF_TEXT = API_ERRORS.failedBrief;

const attemptedDayByOwner = new Map();
const noStore = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/** Current calendar date in Asia/Kolkata (YYYY-MM-DD). */
export function istDateKey(now = new Date()) {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

export { isMorningBriefTrigger };

/**
 * Picks the owner's active Morning brief cron schedule from Dua AI's schedule triggers.
 * Uses the configured brief trigger when present; falls back to 11:00 AM IST daily (`0 11 * * *`)
 * when no brief trigger exists yet; returns `{ enabled: false }` if brief triggers exist and are all off.
 */
export function resolveBriefSchedule(triggers = []) {
  const duaScheduleTriggers = (Array.isArray(triggers) ? triggers : []).filter(
    t => t && t.agent_id === OFFICIAL_AGENT_ID && t.trigger_type === 'schedule',
  );
  const briefTriggers = duaScheduleTriggers.filter(t => typeof t.prompt === 'string' && /brief/i.test(t.prompt));
  if (!briefTriggers.length) {
    return { enabled: true, cronExpr: DEFAULT_BRIEF_CRON, trigger: null };
  }
  const enabledBrief = briefTriggers.filter(t => t.enabled !== false);
  if (!enabledBrief.length) {
    return { enabled: false, cronExpr: null, trigger: null };
  }
  const minuteScore = (trigger) => {
    const cron = parseCron(trigger.cron_expr);
    if (!cron || cron.hours.size !== 1 || cron.minutes.size !== 1 || !cron.domAny || !cron.dowAny) {
      return Number.MAX_SAFE_INTEGER;
    }
    return [...cron.hours][0] * 60 + [...cron.minutes][0];
  };
  const chosen = [...enabledBrief].sort((a, b) => minuteScore(a) - minuteScore(b))[0];
  const validCron = parseCron(chosen.cron_expr) ? chosen.cron_expr : DEFAULT_BRIEF_CRON;
  return { enabled: true, cronExpr: validCron, trigger: chosen };
}

function cronRunsOnIstDate(cron, istDate) {
  if (!cron.months.has(istDate.getUTCMonth() + 1)) return false;
  const domOk = cron.dom.has(istDate.getUTCDate());
  const dowOk = cron.dow.has(istDate.getUTCDay());
  if (cron.domAny || cron.dowAny) return (cron.domAny || domOk) && (cron.dowAny || dowOk);
  return domOk || dowOk;
}

function formatIstTimeSlot(cron) {
  const hours = [...cron.hours].sort((a, b) => a - b);
  const mins = [...cron.minutes].sort((a, b) => a - b);
  if (hours.length === 1 && mins.length === 1) {
    return `${String(hours[0]).padStart(2, '0')}:${String(mins[0]).padStart(2, '0')} IST`;
  }
  return hours.length === 24 ? `Hourly at :${String(mins[0] ?? 0).padStart(2, '0')}` : 'Scheduled today';
}

/** Collects today's IST schedule items from enabled Dua AI schedule triggers (excluding the brief trigger itself). */
export function pickTodaySchedules(triggers = [], now = new Date()) {
  const istDate = new Date(now.getTime() + IST_OFFSET_MS);
  const items = [];
  for (const trigger of Array.isArray(triggers) ? triggers : []) {
    if (!trigger || trigger.enabled === false || trigger.trigger_type !== 'schedule') continue;
    if (trigger.agent_id !== OFFICIAL_AGENT_ID || isMorningBriefTrigger(trigger)) continue;
    const cron = parseCron(trigger.cron_expr);
    if (!cron || !cronRunsOnIstDate(cron, istDate)) continue;
    const minHour = Math.min(...cron.hours);
    const minMinute = Math.min(...cron.minutes);
    items.push({
      sortKey: minHour * 60 + minMinute,
      when: formatIstTimeSlot(cron),
      title: String(trigger.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    });
  }
  return items.filter(i => i.title).sort((a, b) => a.sortKey - b.sortKey).slice(0, 10);
}

/** Splits owner task rows into open tasks and stuck/timed-out tasks without mutating anything. */
export function summarizeTasks(taskRows = [], nowMs = Date.now()) {
  const openTasks = [];
  const stuckTasks = [];
  const lookbackCutoff = nowMs - FAILED_LOOKBACK_MS;
  for (const row of Array.isArray(taskRows) ? taskRows : []) {
    if (!row || typeof row.title !== 'string') continue;
    const title = row.title.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Untitled task';
    const startedAt = Number(row.started_at_ms) || 0;
    const updatedAt = Number(row.finished_at_ms) || Number(row.updated_at_ms) || 0;
    if (row.status === 'running' && startedAt > 0 && nowMs - startedAt >= TASK_STUCK_AFTER_MS) {
      stuckTasks.push({ id: row.task_id, title, reason: 'stuck_running' });
    } else if (row.status === 'failed' && row.end_reason === 'timeout' && updatedAt >= lookbackCutoff) {
      stuckTasks.push({ id: row.task_id, title, reason: 'timed_out' });
    } else if (row.status === 'waiting' || row.status === 'running') {
      openTasks.push({ id: row.task_id, title, status: row.status });
    }
  }
  return { openTasks: openTasks.slice(0, 15), stuckTasks: stuckTasks.slice(0, 10) };
}

/** Summarizes schedule triggers whose workflow run failed in the last 24 hours. */
export function summarizeFailedSchedules(executionRows = [], triggers = []) {
  const byTriggerId = new Map((Array.isArray(triggers) ? triggers : []).map(t => [t.id, t]));
  const seen = new Set();
  const failed = [];
  for (const row of Array.isArray(executionRows) ? executionRows : []) {
    if (!row || row.status !== 'failed') continue;
    const wfId = String(row.workflow_id || '');
    const triggerId = wfId.startsWith('agent-trigger:') ? wfId.slice('agent-trigger:'.length) : '';
    const trig = byTriggerId.get(triggerId);
    if (trig && trig.trigger_type && trig.trigger_type !== 'schedule') continue;
    const label = String(trig?.prompt || row.title || 'Scheduled run').replace(/\s+/g, ' ').trim().slice(0, 120);
    const dedupeKey = triggerId || row.id || label;
    if (!label || seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    failed.push({
      id: dedupeKey,
      title: label,
      error: String(row.error || 'Failed').replace(/\s+/g, ' ').trim().slice(0, 160),
    });
  }
  return failed.slice(0, 10);
}

/** Formats real brief context into a bounded summary string, or null if all lists are empty. */
export function formatBriefFacts({ todaySchedules = [], openTasks = [], stuckTasks = [], failedSchedules = [] } = {}) {
  if (!todaySchedules.length && !openTasks.length && !stuckTasks.length && !failedSchedules.length) {
    return null;
  }
  const sections = [];
  if (todaySchedules.length) {
    sections.push(`Today schedules (${todaySchedules.length}):\n` + todaySchedules.map(s => `- ${s.when}: ${s.title}`).join('\n'));
  }
  if (openTasks.length) {
    sections.push(`Open tasks (${openTasks.length}):\n` + openTasks.map(t => `- [${t.status}] ${t.title}`).join('\n'));
  }
  if (stuckTasks.length) {
    sections.push(`Stuck or timed-out tasks (${stuckTasks.length}):\n` + stuckTasks.map(t => `- [${t.reason}] ${t.title}`).join('\n'));
  }
  if (failedSchedules.length) {
    sections.push(`Failed schedules in last 24h (${failedSchedules.length}):\n` + failedSchedules.map(f => `- ${f.title}: ${f.error}`).join('\n'));
  }
  return sections.join('\n\n').slice(0, 6000);
}

function ownerSupabaseConfig(env) {
  const { base, key } = executionConfig(env);
  return { base, key };
}

function restGet(base, key, token, path, { fetcher, signal }) {
  return fetcher(`${base}/rest/v1/${path}`, {
    method: 'GET',
    redirect: 'error',
    headers: { apikey: key, Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
}

async function upsertMorningBrief(base, key, owner, payload, { fetcher, signal }) {
  const res = await fetcher(`${base}/rest/v1/dua_morning_briefs?on_conflict=owner_id`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      apikey: key,
      Authorization: `Bearer ${owner.token}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal',
    },
    body: JSON.stringify({
      owner_id: owner.user.id,
      text: payload.text,
      status: payload.status,
      slot_day: payload.slotDay,
      created_at: payload.createdAt,
    }),
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  return res.ok;
}

async function callEngineBrief(summary, ownerToken, { env, fetcher, signal }) {
  const target = engineEndpoint(env, '/api/brief', { allowDefault: false });
  if (!target) throw new WorkflowError('Workflow engine URL is not configured.');
  let headers;
  try {
    headers = await resolveEngineHeaders(env, ownerToken, { native: true, fetcher });
  } catch (error) {
    throw new WorkflowError(error instanceof EngineAuthError ? error.message : 'Brief engine auth unavailable.', 503);
  }
  const response = await fetcher(target, {
    method: 'POST',
    redirect: 'error',
    headers,
    body: JSON.stringify({ summary }),
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(30000)]),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || typeof body?.text !== 'string' || !body.text.trim()) {
    throw new WorkflowError(`Brief generation failed (HTTP ${response.status}).`, response.status || 502);
  }
  return body.text.trim().slice(0, 1500);
}

/**
 * Worker hook (only when DUA_WORKFLOW_AUTOMATION_ENABLED=1): at the owner's brief time (default
 * 11:00 AM IST), gathers today's schedules, open/stuck tasks and 24h failed schedules, writes
 * at most one brief per IST day (0 model calls if empty; at most 1 call to /api/brief otherwise),
 * and stores status='failed' without retrying until tomorrow if anything fails.
 */
export async function maybeMorningBrief({ owner, env = process.env, fetcher = fetch, signal, now = new Date(), log = () => {}, triggers: providedTriggers } = {}) {
  if (!owner?.user?.id || !owner?.token) return { skipped: true, reason: 'no_owner' };
  const ownerId = owner.user.id;
  const encodedOwner = encodeURIComponent(ownerId);
  const day = istDateKey(now);
  if (attemptedDayByOwner.get(ownerId) === day) {
    return { skipped: true, reason: 'already_attempted' };
  }

  let base, key;
  try {
    ({ base, key } = ownerSupabaseConfig(env));
  } catch {
    return { skipped: true, reason: 'not_configured' };
  }

  // 1. Read Dua AI schedule triggers (or reuse the shared schedule tick query).
  let triggers;
  if (Array.isArray(providedTriggers)) {
    triggers = providedTriggers;
  } else {
    const trigRes = await restGet(
      base, key, owner.token,
      `dua_agent_triggers?select=id,agent_id,trigger_type,cron_expr,prompt,enabled,last_run_at,created_at&owner_id=eq.${encodedOwner}&trigger_type=eq.schedule&order=created_at.asc&limit=100`,
      { fetcher, signal },
    );
    if (!trigRes.ok) {
      log('morning_brief_triggers_unavailable', { status: trigRes.status });
      return { skipped: true, reason: 'triggers_unavailable' };
    }
    triggers = await trigRes.json().catch(() => null);
    if (!Array.isArray(triggers)) return { skipped: true, reason: 'triggers_invalid' };
  }

  const schedule = resolveBriefSchedule(triggers);
  if (!schedule.enabled) return { skipped: true, reason: 'disabled' };

  const cron = parseCron(schedule.cronExpr) || parseCron(DEFAULT_BRIEF_CRON);
  const slot = latestCronSlot(cron, now);
  if (!slot || istDateKey(slot) !== day) {
    return { skipped: true, reason: 'not_due_today' };
  }
  if (schedule.trigger && !schedule.trigger.last_run_at) {
    const createdAt = Date.parse(schedule.trigger.created_at || '');
    if (Number.isFinite(createdAt) && createdAt > slot.getTime()) {
      return { skipped: true, reason: 'created_after_slot' };
    }
  }

  // 2. Check durable table: already created or attempted today?
  const existingRes = await restGet(
    base, key, owner.token,
    `dua_morning_briefs?select=slot_day,status&owner_id=eq.${encodedOwner}&limit=1`,
    { fetcher, signal },
  );
  if (!existingRes.ok) {
    log('morning_brief_read_failed', { status: existingRes.status });
    return { skipped: true, reason: 'brief_read_failed' };
  }
  const existingRows = await existingRes.json().catch(() => null);
  if (!Array.isArray(existingRows)) return { skipped: true, reason: 'brief_read_invalid' };
  if (existingRows[0]?.slot_day === day) {
    attemptedDayByOwner.set(ownerId, day);
    return { skipped: true, reason: 'already_stored_today' };
  }

  // Latch before any model or write work so a transient failure never loops every worker tick.
  attemptedDayByOwner.set(ownerId, day);

  const createdAtIso = now.toISOString();
  const since24h = new Date(now.getTime() - FAILED_LOOKBACK_MS).toISOString();
  let result;
  try {
    const [tasksRes, failedRes] = await Promise.all([
      restGet(
        base, key, owner.token,
        `dua_tasks?select=task_id,title,status,end_reason,started_at_ms,updated_at_ms,finished_at_ms&owner_id=eq.${encodedOwner}&or=(status.in.(waiting,running),and(status.eq.failed,end_reason.eq.timeout,updated_at_ms.gte.${now.getTime() - FAILED_LOOKBACK_MS}))&order=updated_at_ms.desc&limit=30`,
        { fetcher, signal },
      ),
      restGet(
        base, key, owner.token,
        `dua_workflow_executions?select=id,workflow_id,title,status,error,updated_at&owner_id=eq.${encodedOwner}&workflow_id=like.${encodeURIComponent('agent-trigger:*')}&status=eq.failed&updated_at=gte.${encodeURIComponent(since24h)}&order=updated_at.desc&limit=20`,
        { fetcher, signal },
      ),
    ]);
    if (!tasksRes.ok || !failedRes.ok) {
      throw new WorkflowError('Could not gather morning brief context.', 502);
    }
    const taskRows = await tasksRes.json().catch(() => null);
    const executionRows = await failedRes.json().catch(() => null);
    if (!Array.isArray(taskRows) || !Array.isArray(executionRows)) {
      throw new WorkflowError('Morning brief context returned invalid data.', 502);
    }

    const todaySchedules = pickTodaySchedules(triggers, now);
    const { openTasks, stuckTasks } = summarizeTasks(taskRows, now.getTime());
    const failedSchedules = summarizeFailedSchedules(executionRows, triggers);
    const summaryInput = formatBriefFacts({ todaySchedules, openTasks, stuckTasks, failedSchedules });

    if (!summaryInput) {
      result = { status: 'empty', text: EMPTY_BRIEF_TEXT, slotDay: day, createdAt: createdAtIso };
    } else {
      const briefText = await callEngineBrief(summaryInput, owner.token, { env, fetcher, signal });
      result = { status: 'ok', text: briefText, slotDay: day, createdAt: createdAtIso };
    }
  } catch {
    result = { status: 'failed', text: FAILED_BRIEF_TEXT, slotDay: day, createdAt: createdAtIso };
  }

  const saved = await upsertMorningBrief(base, key, owner, result, { fetcher, signal }).catch(() => false);
  if (!saved) log('morning_brief_save_failed', { status: result.status });

  if (schedule.trigger?.id) {
    await fetcher(`${base}/rest/v1/dua_agent_triggers?id=eq.${encodeURIComponent(schedule.trigger.id)}&owner_id=eq.${encodedOwner}`, {
      method: 'PATCH',
      redirect: 'error',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify({ last_run_at: slot.toISOString() }),
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
    }).catch(() => log('morning_brief_trigger_mark_failed', { triggerId: schedule.trigger.id }));
  }

  log('morning_brief_written', { status: result.status, slotDay: day });
  return { skipped: false, ...result };
}

/** Test hook: clear in-memory daily guard between test cases. */
export function resetMorningBriefState() {
  attemptedDayByOwner.clear();
}

/** GET /api/brief/latest: returns the signed-in owner's latest Morning brief, or 404 when none exists. */
export async function handleBrief(request, { env = process.env, fetcher = fetch } = {}) {
  const path = new URL(request.url).pathname;
  if (path !== '/api/brief/latest') return noStore({ error: 'Not found.' }, 404);
  if (request.method !== 'GET') return noStore({ error: 'Method not allowed.' }, 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: 'Morning brief' });
  } catch (error) {
    return noStore({ error: error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.' }, error.status || 503);
  }

  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) {
    return noStore({ error: 'Morning brief storage is not configured.' }, 503);
  }

  try {
    const response = await restGet(
      base, key, owner.token,
      `dua_morning_briefs?select=text,status,created_at&owner_id=eq.${encodeURIComponent(owner.user.id)}&limit=1`,
      { fetcher, signal: request.signal },
    );
    if (!response.ok) return noStore({ error: 'Morning brief is temporarily unavailable. Retry.' }, response.status === 401 ? 401 : 502);
    const rows = await response.json().catch(() => null);
    if (!Array.isArray(rows)) return noStore({ error: 'Morning brief returned invalid data.' }, 502);
    const row = rows[0];
    if (!row) return noStore({ error: 'No morning brief yet.' }, 404);
    return noStore({
      text: String(row.text || ''),
      status: row.status,
      createdAt: row.created_at,
    });
  } catch {
    return noStore({ error: 'Morning brief is temporarily unavailable. Retry.' }, 502);
  }
}
