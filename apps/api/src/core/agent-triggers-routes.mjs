// Focused HTTP sub-handler for /api/agents/:id/triggers* and workflow trigger runs.
// Enforces isAiOwner at entry before any database read or agent lookup.
import { isAiOwner } from './account.mjs';
import { agentTriggerDefinition, enqueueExecution, requireEnabled, WorkflowError } from './workflow-execution.mjs';
import { MIN_SCHEDULE_GAP_MINUTES, minCronGapMinutes, parseCron } from './cron-ist.mjs';
import {
  OFFICIAL_AGENTS,
  SLUG_REGEX,
  TRIGGER_COLUMNS,
  TRIGGER_TYPES,
  TRIGGERS_OWNER_ONLY_ERROR,
  UUID_REGEX,
  isObject,
  noStore,
  ok,
  parseListLimit,
  presentTrigger,
  readBody,
  upstreamFailure,
  verifyOwnedAgent,
} from './agent-shared.mjs';

/**
 * POST /api/agents/:id/triggers/:triggerId/run
 * K6: queues a real agent run for the one server worker.
 */
async function handleTriggerWorkflowRun(request, { agentId, triggerId, db, rowsOf, ownerFilter, owner, env, fetcher }) {
  if (!UUID_REGEX.test(triggerId)) return noStore('Not found.', 404);
  const found = await db('dua_agent_triggers', `?select=*&id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
  if (!found.ok) return upstreamFailure(found.status, 'Triggers');
  const trigger = (await rowsOf(found))?.[0];
  if (!trigger) return noStore('That trigger was not found.', 404);
  try { requireEnabled(env); }
  catch (error) { return noStore(error.message, error.status || 503); }

  let agentName = OFFICIAL_AGENTS.find(agent => agent.id === agentId)?.name || null;
  const agentRes = await db('dua_agents', `?select=name&id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
  if (agentRes.ok) agentName = (await rowsOf(agentRes))?.[0]?.name || agentName;

  let run;
  try {
    const job = agentTriggerDefinition(trigger, agentName);
    run = await enqueueExecution({ ownerId: owner.user.id, requestKey: `run:${trigger.id}:${Date.now()}`, ...job },
      { env, fetcher, signal: request.signal, token: owner.token });
  } catch (error) {
    return noStore(error instanceof WorkflowError ? error.message : 'Workflow execution is unavailable. Retry.', error.status || 503);
  }

  const now = new Date().toISOString();
  const response = await db('dua_agent_triggers', `?select=*&id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify({ last_run_at: now }),
  });
  const updated = response.ok ? (await rowsOf(response))?.[0] : null;
  return ok({
    triggered: true,
    trigger: presentTrigger(updated || trigger),
    // Kept for older clients: the push now comes from the worker when the run finishes.
    push: { dispatched: false, reason: 'queued', count: 0 },
    runId: run.id,
    status: run.status,
  });
}

export async function handleAgentTriggersRoutes(request, { url = new URL(request.url), parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher }) {
  // Entry-point owner guard: triggers queue workflow runs, which are 100% owner-only (AGENTS.md rule 4.8).
  if (!isAiOwner(owner.user, env)) return noStore(TRIGGERS_OWNER_ONLY_ERROR, 403);

  const agentId = sub.toLowerCase();
  if (!SLUG_REGEX.test(agentId)) return noStore('Not found.', 404);
  const isOfficial = OFFICIAL_AGENTS.some(o => o.id === agentId);
  const isList = parts.length === 4 && request.method === 'GET';
  let listLimit = null;
  if (isList) {
    const parsedLimit = parseListLimit(url.searchParams.get('limit'));
    if (parsedLimit.error) return noStore(parsedLimit.error, 400);
    listLimit = parsedLimit.value;
  }
  if (!isOfficial) {
    const denied = await verifyOwnedAgent(agentId, { db, rowsOf, ownerFilter, env, fetcher, signal: request.signal });
    if (denied) return denied;
  }

  // POST /api/agents/:id/triggers/:triggerId/run
  if (parts.length === 6 && parts[5] === 'run') {
    return handleTriggerWorkflowRun(request, { agentId, triggerId: parts[4], db, rowsOf, ownerFilter, owner, env, fetcher });
  }

  // GET /api/agents/:id/triggers
  if (isList) {
    const response = await db('dua_agent_triggers', `?select=${TRIGGER_COLUMNS}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&order=created_at.desc&limit=${listLimit}`, { method: 'GET' });
    if (!response.ok) return upstreamFailure(response.status, 'Triggers');
    const rows = await rowsOf(response);
    if (!rows) return noStore('Triggers returned an invalid list.', 502);
    return ok({ triggers: rows.map(presentTrigger) });
  }

  // POST /api/agents/:id/triggers
  if (parts.length === 4 && request.method === 'POST') {
    const { data, response: invalid } = await readBody(request);
    if (invalid) return invalid;
    if (!isObject(data)) return noStore('Invalid request.', 400);

    const triggerType = typeof data.triggerType === 'string' ? data.triggerType.trim().toLowerCase() : '';
    if (!TRIGGER_TYPES.has(triggerType)) return noStore('Invalid triggerType. Must be schedule, webhook, or missed_summary.', 400);

    const prompt = typeof data.prompt === 'string' ? data.prompt.trim() : '';
    if (!prompt || prompt.length > 10000) return noStore('Invalid prompt.', 400);

    let cronExpr = null;
    if (data.cronExpr !== undefined && data.cronExpr !== null) {
      if (typeof data.cronExpr !== 'string' || data.cronExpr.length > 100) return noStore('Invalid cronExpr.', 400);
      cronExpr = data.cronExpr.trim() || null;
    }
    if (triggerType === 'schedule' && !cronExpr) {
      return noStore('cronExpr is required for schedule triggers.', 400);
    }
    if (triggerType === 'schedule') {
      const cron = parseCron(cronExpr);
      if (!cron) return noStore('This schedule is not supported. Use 5 fields: minute hour day month weekday.', 400);
      if (minCronGapMinutes(cron) < MIN_SCHEDULE_GAP_MINUTES) return noStore('Schedules can run at most every 15 minutes.', 400);
    }

    let conversationId = null;
    if (data.conversationId !== undefined && data.conversationId !== null) {
      if (typeof data.conversationId !== 'string' || !UUID_REGEX.test(data.conversationId)) {
        return noStore('Invalid conversationId.', 400);
      }
      conversationId = data.conversationId;
    }

    const enabled = data.enabled !== false;
    const now = new Date().toISOString();
    const row = {
      owner_id: owner.user.id,
      agent_id: agentId,
      trigger_type: triggerType,
      cron_expr: cronExpr,
      prompt,
      conversation_id: conversationId,
      enabled,
      created_at: now,
    };

    const response = await db('dua_agent_triggers', '?select=*', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify(row),
    });
    if (!response.ok) return upstreamFailure(response.status, 'Triggers');
    const stored = (await rowsOf(response))?.[0];
    if (!stored) return noStore('Triggers did not confirm the save.', 502);
    return ok({ trigger: presentTrigger(stored) }, 201);
  }

  if (parts.length === 5) {
    const triggerId = parts[4];
    if (!UUID_REGEX.test(triggerId)) return noStore('Not found.', 404);

    // GET /api/agents/:id/triggers/:triggerId
    if (request.method === 'GET') {
      const response = await db('dua_agent_triggers', `?select=*&id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
      if (!response.ok) return upstreamFailure(response.status, 'Triggers');
      const stored = (await rowsOf(response))?.[0];
      if (!stored) return noStore('That trigger was not found.', 404);
      return ok({ trigger: presentTrigger(stored) });
    }

    // PUT /api/agents/:id/triggers/:triggerId
    if (request.method === 'PUT') {
      const { data, response: invalid } = await readBody(request);
      if (invalid) return invalid;
      if (!isObject(data)) return noStore('Invalid request.', 400);

      const patch = {};
      if (data.triggerType !== undefined) {
        const tt = typeof data.triggerType === 'string' ? data.triggerType.trim().toLowerCase() : '';
        if (!TRIGGER_TYPES.has(tt)) return noStore('Invalid triggerType.', 400);
        patch.trigger_type = tt;
      }
      if (data.prompt !== undefined) {
        const p = typeof data.prompt === 'string' ? data.prompt.trim() : '';
        if (!p || p.length > 10000) return noStore('Invalid prompt.', 400);
        patch.prompt = p;
      }
      if (data.cronExpr !== undefined) {
        if (data.cronExpr === null || data.cronExpr === '') {
          patch.cron_expr = null;
        } else {
          if (typeof data.cronExpr !== 'string' || data.cronExpr.length > 100) return noStore('Invalid cronExpr.', 400);
          patch.cron_expr = data.cronExpr.trim();
        }
      }
      if (data.conversationId !== undefined) {
        if (data.conversationId === null || data.conversationId === '') {
          patch.conversation_id = null;
        } else {
          if (typeof data.conversationId !== 'string' || !UUID_REGEX.test(data.conversationId)) {
            return noStore('Invalid conversationId.', 400);
          }
          patch.conversation_id = data.conversationId;
        }
      }
      if (data.enabled !== undefined) {
        if (typeof data.enabled !== 'boolean') return noStore('Invalid enabled.', 400);
        patch.enabled = data.enabled;
      }
      if (Object.keys(patch).length === 0) return noStore('No fields to update.', 400);

      if (patch.cron_expr !== undefined || patch.trigger_type !== undefined) {
        const currentRes = await db('dua_agent_triggers', `?select=trigger_type,cron_expr&id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
        if (!currentRes.ok) return upstreamFailure(currentRes.status, 'Triggers');
        const current = (await rowsOf(currentRes))?.[0];
        if (!current) return noStore('That trigger was not found.', 404);
        const triggerType = patch.trigger_type ?? current.trigger_type;
        const cronExpr = patch.cron_expr === undefined ? current.cron_expr : patch.cron_expr;
        if (triggerType === 'schedule' && cronExpr) {
          const cron = parseCron(cronExpr);
          if (!cron) return noStore('This schedule is not supported. Use 5 fields: minute hour day month weekday.', 400);
          if (minCronGapMinutes(cron) < MIN_SCHEDULE_GAP_MINUTES) return noStore('Schedules can run at most every 15 minutes.', 400);
        }
      }

      const response = await db('dua_agent_triggers', `?select=*&id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(patch),
      });
      if (!response.ok) return upstreamFailure(response.status, 'Triggers');
      const rows = await rowsOf(response);
      if (!rows || !rows.length) return noStore('That trigger was not found.', 404);
      return ok({ trigger: presentTrigger(rows[0]) });
    }

    // DELETE /api/agents/:id/triggers/:triggerId
    if (request.method === 'DELETE') {
      const response = await db('dua_agent_triggers', `?id=eq.${encodeURIComponent(triggerId)}&agent_id=eq.${encodeURIComponent(agentId)}&${ownerFilter}`, {
        method: 'DELETE',
        headers: { Prefer: 'return=representation' },
      });
      if (!response.ok) return upstreamFailure(response.status, 'Triggers');
      const removed = await rowsOf(response);
      if (!removed || !removed.length) return noStore('That trigger was not found.', 404);
      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }
  }

  return noStore('Not found.', 404);
}
