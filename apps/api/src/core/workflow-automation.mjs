import { createHmac, timingSafeEqual } from 'node:crypto';
import { resolveOwner, StorageError } from './storage.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { agentTriggerDefinition, enqueueExecution, executionConfig, executionDb, normalizeDefinition, requireEnabled, WorkflowError } from './workflow-execution.mjs';
import { createWorkflowIdentity } from './workflow-identity.mjs';
import { browserOriginAllowed } from './cors.mjs';
import { OFFICIAL_AGENT_ID } from './agents-skills.mjs';
import { latestCronSlot, MIN_SCHEDULE_GAP_MINUTES, parseCron } from './cron-ist.mjs';
import { clientKeyFromRequest, RequestRateLimiter } from './request-rate-limit.mjs';

export { latestCronSlot, parseCron } from './cron-ist.mjs';
export const WEBHOOK_MINUTE_LIMIT = 30;
export const workflowWebhookRateLimiter = new RequestRateLimiter();

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
export function publicAutomation(r) {
  return { id: r.id, workflowId: r.workflow_id, title: r.title, kind: r.kind, enabled: r.enabled, revision: r.revision,
    intervalSeconds: r.interval_seconds, startAt: r.start_at, nextDue: r.next_due, lastEnqueuedAt: r.last_enqueued_at, lastSkippedAt: r.last_skipped_at };
}

/** Verify x-dua-timestamp and x-dua-signature (HMAC-SHA256 over `${timestamp}\n${scope}\n` + raw body). */
export async function verifySignedDelivery(request, { key, scope, maxBytes = 8192, authError = 'Signed workflow delivery authentication failed.' } = {}) {
  const timestamp = request.headers.get('x-dua-timestamp') || '', signature = request.headers.get('x-dua-signature') || '';
  if (typeof key !== 'string' || Buffer.byteLength(key) < 32 || !/^\d{10}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !/^[0-9a-f]{64}$/.test(signature))
    return { error: reply({ error: authError }, 401) };
  // Bound raw signed bytes before parsing so untrusted oversized bodies cannot exhaust memory.
  const raw = await boundedBody(request, maxBytes);
  const expected = createHmac('sha256', key).update(`${timestamp}\n${scope}\n`).update(raw).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return { error: reply({ error: authError }, 401) };
  return { raw };
}

async function webhook(request, id, { env, fetcher, limiter = workflowWebhookRateLimiter }) {
  if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
  const ipRate = limiter.consume(JSON.stringify(['workflow-webhook:ip', clientKeyFromRequest(request)]), WEBHOOK_MINUTE_LIMIT);
  if (!ipRate.allowed) {
    return reply(
      { error: 'Too many webhook deliveries. Retry shortly.', retryAfter: ipRate.retryAfterSeconds },
      429,
      { 'Retry-After': String(ipRate.retryAfterSeconds) },
    );
  }
  const triggerRate = limiter.consume(JSON.stringify(['workflow-webhook:trigger', id.toLowerCase()]), WEBHOOK_MINUTE_LIMIT);
  if (!triggerRate.allowed) {
    return reply(
      { error: 'Too many webhook deliveries for this trigger. Retry shortly.', retryAfter: triggerRate.retryAfterSeconds },
      429,
      { 'Retry-After': String(triggerRate.retryAfterSeconds) },
    );
  }
  requireEnabled(env);
  if (env.DUA_WORKFLOW_EXTERNAL_TRIGGERS_ENABLED !== '1') return reply({ error: 'External workflow triggers are disabled.' }, 503);
  if (!uuid.test(env.DUA_WORKFLOW_OWNER_ID || '')) return reply({ error: 'External trigger owner identity is not configured.' }, 503);
  let keys;
  try { keys = JSON.parse(env.DUA_WORKFLOW_WEBHOOK_KEYS_JSON || '{}'); } catch {}
  const verified = await verifySignedDelivery(request, { key: keys?.[id], scope: id, maxBytes: 8192 });
  if (verified.error) return verified.error;
  const data = JSON.parse(verified.raw.toString('utf8'));
  if (!data || typeof data.eventId !== 'string' || !data.eventId.trim() || data.eventId.length > 100 || Object.keys(data).some(k => k !== 'eventId'))
    return reply({ error: 'Only a stable eventId is accepted. Event payloads cannot change workflow instructions.' }, 400);
  const session = await createWorkflowIdentity({ env, fetcher }).getOwner(env, fetcher, request.signal);
  if (session.user.id !== env.DUA_WORKFLOW_OWNER_ID) throw new WorkflowError('Worker session does not belong to its configured owner.', 403);
  const run = await executionDb('rpc/dua_workflow_deliver', { env, fetcher, signal: request.signal, token: session.token, body: { p_owner: session.user.id, p_id: id, p_event: data.eventId } });
  return reply({ runId: run.id, status: run.status }, 202);
}

async function boundedBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) throw new WorkflowError('Delivery body is required.', 400);
  const parts = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength;
      if (size > limit) throw new WorkflowError('Delivery is too large.', 413);
      parts.push(value);
    }
    return Buffer.concat(parts);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function handleWorkflowAutomation(request, { env = process.env, fetcher = fetch, limiter = env?.workflowWebhookRateLimiter || workflowWebhookRateLimiter } = {}) {
  try {
    const url = new URL(request.url), suffix = url.pathname.slice('/api/workflow-automation'.length);
    const delivery = /^\/deliver\/([^/]+)$/.exec(suffix);
    if (delivery && uuid.test(delivery[1])) return await webhook(request, delivery[1], { env, fetcher, limiter });
    if (!browserOriginAllowed(request, url, env)) return reply({ error: 'Request origin is not allowed.' }, 403);
    const owner = await resolveOwner(request, { env, fetcher, feature: 'workflow automation' });
    const opts = { env, fetcher, signal: request.signal, token: owner.token };
    if (request.method === 'GET' && suffix === '') {
      const filter = url.searchParams.get('workflowId');
      if (filter && filter.length > 100) return reply({ error: 'Invalid workflow ID.' }, 400);
      const rows = await executionDb(`dua_workflow_automation?owner_id=eq.${owner.user.id}${filter ? `&workflow_id=eq.${encodeURIComponent(filter)}` : ''}&select=id,workflow_id,title,kind,enabled,revision,interval_seconds,start_at,next_due,last_enqueued_at,last_skipped_at&order=updated_at.desc&limit=100`, { ...opts, method: 'GET' });
      return reply({ registrations: rows.map(publicAutomation) });
    }
    const path = /^\/(schedules|triggers)\/([^/]+)(\/disable)?$/.exec(suffix);
    if (!path || !uuid.test(path[2])) return reply({ error: 'Not found.' }, 404);
    if (request.method !== (path[3] ? 'POST' : 'PUT')) return reply({ error: 'Method not allowed.' }, 405);
    const data = await readJsonLimited(request, 128 * 1024);
    if (!Number.isSafeInteger(data?.expectedRevision) || data.expectedRevision < 0) return reply({ error: 'Expected revision is required.' }, 400);
    if (path[3]) {
      const r = await executionDb('rpc/dua_workflow_automation_disable', { ...opts, body: { p_owner: owner.user.id, p_id: path[2], p_revision: data.expectedRevision } });
      return reply({ registration: publicAutomation(r) });
    }
    requireEnabled(env);
    if (['trigger', 'cron', 'timezone'].some(k => Object.hasOwn(data, k))) return reply({ error: 'Only fixed UTC intervals and signed event deliveries are supported. Cron/timezone rules are unsupported.' }, 422);
    const definition = normalizeDefinition({ ...data, requestKey: path[2], trigger: { type: 'manual' } });
    const interval = path[1] === 'schedules';
    if (!interval && ['intervalSeconds', 'startAt'].some(k => Object.hasOwn(data, k))) return reply({ error: 'External triggers do not accept schedule fields.' }, 400);
    let due = null;
    if (interval) {
      if (!Number.isSafeInteger(data.intervalSeconds) || data.intervalSeconds < 300 || data.intervalSeconds > 2678400) return reply({ error: 'Repeat interval must be between 300 and 2678400 seconds.' }, 400);
      due = normalizeDefinition({ ...data, requestKey: path[2], trigger: { type: 'once', at: data.startAt } }).trigger.at;
    }
    if (typeof data.enabled !== 'boolean') return reply({ error: 'Enabled must be explicit.' }, 400);
    const r = await executionDb('rpc/dua_workflow_register', { ...opts, body: {
      p_owner: owner.user.id, p_id: path[2], p_revision: data.expectedRevision, p_kind: interval ? 'interval' : 'webhook', p_workflow: data.workflowId,
      p_title: data.title, p_definition: definition, p_interval: interval ? data.intervalSeconds : null, p_due: due, p_enabled: data.enabled,
    } });
    return reply({ registration: publicAutomation(r) });
  } catch (e) {
    if (e instanceof SyntaxError) return reply({ error: 'Invalid automation JSON.' }, 400);
    return reply({ error: e instanceof WorkflowError || e instanceof StorageError ? e.message : 'Workflow automation is unavailable. Check authentication and configuration.' }, e.status || 503);
  }
}

// Schedule cron parsing and IST slot calculation live in cron-ist.mjs to avoid a dependency cycle
// with agents-skills.mjs, which validates schedule triggers.

/** True when `trigger` is Dua AI's Morning brief schedule trigger (handled by morning-brief.mjs). */
export function isMorningBriefTrigger(trigger) {
  return Boolean(
    trigger &&
    trigger.agent_id === OFFICIAL_AGENT_ID &&
    trigger.trigger_type === 'schedule' &&
    typeof trigger.prompt === 'string' &&
    /brief/i.test(trigger.prompt),
  );
}

/**
 * Fetches all schedule triggers for the owner once (including disabled triggers so
 * morning-brief.mjs can detect an explicitly disabled brief trigger).
 */
export async function fetchScheduleTriggers({ owner, env, fetcher = fetch, signal }) {
  const { base, key } = executionConfig(env);
  const ownerId = encodeURIComponent(owner.user.id);
  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' };
  const sig = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]);
  const list = await fetcher(`${base}/rest/v1/dua_agent_triggers?select=id,agent_id,conversation_id,trigger_type,cron_expr,prompt,enabled,last_run_at,created_at&owner_id=eq.${ownerId}&trigger_type=eq.schedule&order=created_at.asc&limit=100`,
    { headers, redirect: 'error', signal: sig });
  if (!list.ok) throw new WorkflowError('Agent triggers are unavailable.', list.status === 401 || list.status === 403 ? list.status : 503);
  const rows = await list.json();
  return Array.isArray(rows) ? rows : [];
}

/**
 * Worker tick (only with DUA_WORKFLOW_AUTOMATION_ENABLED=1): for each enabled schedule trigger of the
 * owner, queue only the latest due IST slot that is newer than last_run_at (or created_at). Request key
 * trg:<id>:<slotEpoch> makes redelivery idempotent; an already active run for the trigger is skipped.
 */
export async function tickAgentTriggers({ owner, env, fetcher = fetch, signal, now = new Date(), log = () => {}, triggers: providedTriggers }) {
  const { base, key } = executionConfig(env);
  const ownerId = encodeURIComponent(owner.user.id);
  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json' };
  const sig = () => AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]);
  let triggers;
  if (Array.isArray(providedTriggers)) {
    triggers = providedTriggers;
  } else {
    const list = await fetcher(`${base}/rest/v1/dua_agent_triggers?select=id,agent_id,conversation_id,trigger_type,cron_expr,prompt,last_run_at,created_at&owner_id=eq.${ownerId}&trigger_type=eq.schedule&enabled=is.true&order=created_at.asc&limit=100`,
      { headers, redirect: 'error', signal: sig() });
    if (!list.ok) throw new WorkflowError('Agent triggers are unavailable.', list.status === 401 || list.status === 403 ? list.status : 503);
    triggers = await list.json();
  }
  let agents = null;
  let queued = 0;
  for (const trigger of Array.isArray(triggers) ? triggers : []) {
    if (!trigger || trigger.enabled === false) continue;
    if (isMorningBriefTrigger(trigger)) continue;
    const cron = parseCron(trigger.cron_expr);
    if (!cron) { log('trigger_cron_invalid', { triggerId: trigger.id }); continue; }
    const slot = latestCronSlot(cron, now);
    const since = Date.parse(trigger.last_run_at || trigger.created_at || '');
    if (!slot || (Number.isFinite(since) && slot.getTime() <= since)) continue;
    const lastRun = Date.parse(trigger.last_run_at || '');
    if (trigger.last_run_at && Number.isFinite(lastRun) && slot.getTime() - lastRun < MIN_SCHEDULE_GAP_MINUTES * 60000) {
      log('trigger_too_frequent', { triggerId: trigger.id });
      continue;
    }
    if (agents === null) {
      const res = await fetcher(`${base}/rest/v1/dua_agents?select=id,name&owner_id=eq.${ownerId}&limit=200`, { headers, redirect: 'error', signal: sig() });
      agents = new Map((res.ok ? await res.json() : []).map(a => [a.id, a.name]));
    }
    const slotEpoch = Math.floor(slot.getTime() / 1000);
    try {
      const job = agentTriggerDefinition(trigger, agents.get(trigger.agent_id) || trigger.agent_id);
      await enqueueExecution({ ownerId: owner.user.id, requestKey: `trg:${trigger.id}:${slotEpoch}`, ...job }, { env, fetcher, signal, token: owner.token });
      queued++;
    } catch (e) {
      log(e?.status === 409 ? 'trigger_run_active' : 'trigger_enqueue_failed', { triggerId: trigger.id });
      if (e?.status !== 409) continue;
    }
    // Mark the slot as handled (also when a run was still active) so it is not retried every tick.
    await fetcher(`${base}/rest/v1/dua_agent_triggers?id=eq.${encodeURIComponent(trigger.id)}&owner_id=eq.${ownerId}`, {
      method: 'PATCH', headers: { ...headers, Prefer: 'return=minimal' }, redirect: 'error', signal: sig(),
      body: JSON.stringify({ last_run_at: slot.toISOString() }),
    }).catch(() => log('trigger_mark_failed', { triggerId: trigger.id }));
  }
  return queued;
}
