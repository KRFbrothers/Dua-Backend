import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { readSse } from './sse.mjs';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fallback = status => {
  console.warn(`[team-run] fallback ${status}`);
  return null;
};

export function canUseTeamRun(data, { env = process.env, conversationChat } = {}) {
  const last = data?.messages?.at(-1);
  return env.DUA_TEAM_RUN === '1' && conversationChat?.isMultiAgent === true &&
    !data.attachments?.length && !last?.files?.length &&
    data.web === undefined && data.xSearch !== true && data.code !== true && !['reasoning', 'build'].includes(data.mode);
}

const planItems = plan => Array.isArray(plan) ? plan.map(item => ({
  agentId: item.agent_id ?? item.agentId,
  agentName: item.agent_name ?? item.agentName,
  task: item.task,
})) : [];

const totalTokens = usage => Number.isFinite(usage?.total_tokens) ? usage.total_tokens : null;
const validRoute = route => route === 'single' || route === 'team' ? route : null;
const upstreamMessage = body => typeof (body?.error ?? body?.message) === 'string' && (body.error ?? body.message).trim()
  ? (body.error ?? body.message).slice(0, 600)
  : 'Team run is temporarily unavailable. Retry.';

async function saveTeamRunRecord({ conversationChat, env, fetcher, status, route, totalTokens: tokens }) {
  try {
    const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
    const key = String(env.SUPABASE_ANON_KEY || '');
    const owner = conversationChat.owner;
    if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_') || !owner?.token || !owner?.user?.id) {
      console.warn('[team-run] record failed not_configured');
      return;
    }
    const row = {
      owner_id: owner.user.id,
      conversation_id: conversationChat.conversationId || null,
      route: validRoute(route),
      agent_ids: conversationChat.targetAgents.slice(0, 3).map(agent => agent.id),
      status,
      total_tokens: Number.isFinite(tokens) ? tokens : null,
    };
    const response = await fetcher(`${base}/rest/v1/dua_team_runs`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${owner.token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Prefer: 'return=representation',
      },
      body: JSON.stringify(row),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) console.warn(`[team-run] record failed ${response.status}`);
  } catch {
    console.warn('[team-run] record failed network');
  }
}

async function responseJson(response, maximumBytes = 65536) {
  try { return await readJsonLimited(response, maximumBytes); } catch { return {}; }
}

function sendFailure({ stream, send, body, status }) {
  const message = upstreamMessage(body);
  if (stream) {
    send({ type: 'error', message, status });
    return true;
  }
  return json({ error: message, ...(body?.maintenance === true ? { maintenance: true } : {}), ...(body?.paused ? { paused: body.paused } : {}) }, status);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Wait before the one automatic resume, so the stopped engine run frees its lock first (tests set 0).
export const teamResumeTiming = { delayMs: 1500 };

async function relayStream(response, { send, signal, requestSignal, timeout, conversationChat, commitReply, recordTeamRun, resume, labelled = false }) {
  let text = '';
  let textSent = false;
  let route = null;
  let runId = null;
  let resumed = false;
  let planSent = false;
  const finishedAgents = [];
  const stepsSent = new Set();
  // One automatic resume: only when the engine said this run is saved (TEAM_RUN_RESUME=1), no reply text reached
  // the app yet (so nothing is shown twice), and neither the app nor the 120 s limit stopped the request.
  const canResume = () => Boolean(resume && runId && !resumed && !textSent && !requestSignal.aborted && !timeout.aborted);
  for (;;) {
    let failure = null;
    try {
      for await (const record of readSse(response.body)) {
        signal.throwIfAborted();
        let event;
        try { event = JSON.parse(record.data); }
        catch { throw Object.assign(new Error('Invalid team-run event.'), { status: 502 }); }
        if (event.type === 'team_session') {
          if (typeof event.runId === 'string' && UUID.test(event.runId)) runId = event.runId;
        } else if (event.type === 'plan') {
          route = validRoute(event.route) || route;
          if (!planSent) send({ type: 'team_plan', route: event.route ?? null, plan: planItems(event.plan) });
          planSent = true;
        } else if (event.type === 'agent_done') {
          const agentId = event.agent_id ?? event.agentId;
          const agent = conversationChat.targetAgents.find(target => target.id === agentId);
          const key = `${agentId}:${event.status}`;
          if (!stepsSent.has(key)) {
            stepsSent.add(key);
            const agentName = event.agent_name ?? event.agentName ?? agent?.name;
            if (event.status === 'done') finishedAgents.push(agentName || agentId);
            send({ type: 'team_step', agentId, agentName, status: event.status });
          }
        } else if (event.type === 'text') {
          if (typeof event.delta === 'string') text += event.delta;
          textSent = true;
          send(event);
        } else if (event.type === 'error') {
          await recordTeamRun({ status: 'failed', route });
          send({ type: 'error', message: upstreamMessage(event), status: Number.isInteger(event.status) ? event.status : 502 });
          return true;
        } else if (event.type === 'done') {
          const usage = { totalTokens: totalTokens(event.usage) };
          await recordTeamRun({
            status: event.code === 'token_limit' ? 'token_limit' : 'done',
            route: validRoute(event.route) || route,
            totalTokens: usage.totalTokens,
          });
          const notice = event.code === 'token_limit' ? null : await commitReply(conversationChat, {
            text,
            agentId: conversationChat.targetAgents[0].id,
            model: 'team-run',
            usage,
          }, signal);
          if (notice) send({ type: 'notice', message: notice });
          // Only agents that reported "done" count; none (a limit, or a resumed saved answer) means no label.
          if (labelled && event.code !== 'token_limit' && finishedAgents.length) {
            send((validRoute(event.route) || route) === 'team'
              ? { type: 'answered_by', kind: 'sub_agents', agents: finishedAgents }
              : { type: 'answered_by', kind: 'agent' });
          }
          send({ type: 'done', usage });
          if (resumed) console.warn('[team-run] resumed run finished');
          return true;
        }
      }
    } catch (error) {
      if (requestSignal.aborted) return true;
      failure = error;
    }
    if (canResume()) {
      resumed = true;
      console.warn('[team-run] stream stopped early; resuming saved run');
      await response.body?.cancel().catch(() => {});
      const next = await resume(runId).catch(() => null);
      if (next) {
        response = next;
        continue;
      }
      console.warn('[team-run] resume failed');
    }
    if (failure) {
      await recordTeamRun({ status: 'failed', route });
      if (!textSent) return fallback(timeout.aborted ? 504 : failure?.status || 502);
      send({ type: 'error', message: 'Team run connection dropped mid-reply. Partial reply kept; retry.', status: 502 });
      return true;
    }
    if (!textSent) {
      await recordTeamRun({ status: 'failed', route });
      return fallback(502);
    }
    await recordTeamRun({ status: 'failed', route });
    send({ type: 'error', message: 'Team run ended before the reply was complete. Partial reply kept; retry.', status: 502 });
    return true;
  }
}

/** Attempts one engine team run; null means the existing provider path should continue. */
export async function tryTeamRun({ request, data, env = process.env, fetcher = fetch, conversationChat, role, signal = request.signal, send, commitReply, labelled = false }) {
  if (!canUseTeamRun(data, { env, conversationChat, role })) return null;
  const target = engineEndpoint(env, '/api/team/run');
  if (!target) return fallback('not_configured');

  const stream = data.stream === true;
  let headers;
  try {
    headers = await resolveEngineHeaders(env, conversationChat.owner.token, {
      fetcher,
      incoming: request.headers,
      accept: stream ? 'text/event-stream' : 'application/json',
    });
  } catch (error) {
    if (error instanceof EngineAuthError) return fallback(503);
    if (stream) {
      send({ type: 'error', message: 'Team run authentication is unavailable. Try again.', status: 503 });
      return true;
    }
    return json({ error: 'Team run authentication is unavailable. Try again.' }, 503);
  }

  const timeout = AbortSignal.timeout(120000);
  const upstreamSignal = AbortSignal.any([signal, timeout]);
  const last = data.messages.at(-1);
  const body = {
    message: last.text.slice(0, 4000),
    agents: conversationChat.targetAgents.slice(0, 3).map(agent => ({
      id: agent.id,
      name: agent.name,
      systemPrompt: agent.systemPrompt || '',
    })),
    history: data.messages.slice(0, -1).slice(-6).map(message => ({
      role: message.role === 'model' ? 'assistant' : message.role,
      text: message.text,
    })),
    stream,
  };
  let recordStarted = false;
  const recordTeamRun = details => {
    if (recordStarted) return Promise.resolve();
    recordStarted = true;
    return saveTeamRunRecord({ conversationChat, env, fetcher, ...details });
  };

  let response;
  try { await conversationChat.saveUserMessage(signal); }
  catch (error) {
    const message = error.message || 'Conversations storage is temporarily unavailable. Retry.';
    const status = error.status || 502;
    if (stream) {
      send({ type: 'error', message, status });
      return true;
    }
    return json({ error: message }, status);
  }
  try {
    response = await fetcher(target, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: upstreamSignal,
    });
  } catch {
    if (signal.aborted) return stream ? true : json({ error: 'Request stopped.' }, 504);
    await recordTeamRun({ status: 'failed' });
    return fallback(timeout.aborted ? 504 : 'network');
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    await recordTeamRun({ status: 'failed' });
    return fallback(404);
  }
  if (response.status >= 500) {
    const failure = response.status === 503 ? await responseJson(response) : null;
    const failureText = `${failure?.error || ''} ${failure?.message || ''}`;
    if (response.status === 503 && (failure?.maintenance || failure?.paused || /\b(?:maintenance|paused)\b/i.test(failureText))) {
      await recordTeamRun({ status: 'failed' });
      return sendFailure({ stream, send, body: failure, status: 503 });
    }
    await response.body?.cancel().catch(() => {});
    await recordTeamRun({ status: 'failed' });
    return fallback(response.status);
  }
  if (!response.ok) {
    const failure = await responseJson(response);
    await recordTeamRun({ status: 'failed' });
    return sendFailure({ stream, send, body: failure, status: response.status });
  }

  // Same request again with the engine's saved run id: the engine skips the lead and helpers that already finished.
  const resume = async runId => {
    await new Promise(resolve => setTimeout(resolve, teamResumeTiming.delayMs));
    upstreamSignal.throwIfAborted();
    const next = await fetcher(target, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, resumeRunId: runId }),
      redirect: 'error',
      signal: upstreamSignal,
    });
    if (next.ok && next.body) return next;
    await next.body?.cancel().catch(() => {});
    return null;
  };

  if (stream) return relayStream(response, { send, signal: upstreamSignal, requestSignal: signal, timeout, conversationChat, commitReply, recordTeamRun, resume, labelled });

  const result = await responseJson(response, 1024 * 1024);
  if (typeof result?.answer !== 'string') {
    await recordTeamRun({ status: 'failed' });
    return json({ error: 'Team run returned an invalid response. Retry.' }, 502);
  }
  const usage = { totalTokens: totalTokens(result.usage) };
  await recordTeamRun({
    status: result.code === 'token_limit' ? 'token_limit' : 'done',
    route: validRoute(result.route),
    totalTokens: usage.totalTokens,
  });
  const notice = result.code === 'token_limit' ? null : await commitReply(conversationChat, {
    text: result.answer,
    agentId: conversationChat.targetAgents[0].id,
    model: 'team-run',
    usage,
  }, signal);
  return json({
    text: result.answer,
    teamRun: { route: result.route ?? null, plan: planItems(result.plan) },
    usage: result.usage ?? null,
    ...(notice ? { notice } : {}),
  });
}