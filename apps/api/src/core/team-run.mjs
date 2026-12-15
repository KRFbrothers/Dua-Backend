import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { readSse } from './sse.mjs';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fallback = status => {
  console.warn(`[team-run] fallback ${status}`);
  return null;
};

export function canUseTeamRun(data, { env = process.env, conversationChat, role } = {}) {
  const last = data?.messages?.at(-1);
  return env.DUA_TEAM_RUN === '1' && conversationChat?.isMultiAgent === true && role !== 'friend' &&
    conversationChat.isGroupMember !== true && !data.attachments?.length && !last?.files?.length &&
    data.web === undefined && data.xSearch !== true && data.code !== true && !['reasoning', 'build'].includes(data.mode);
}

const planItems = plan => Array.isArray(plan) ? plan.map(item => ({
  agentId: item.agent_id ?? item.agentId,
  agentName: item.agent_name ?? item.agentName,
  task: item.task,
})) : [];

const totalTokens = usage => Number.isFinite(usage?.total_tokens) ? usage.total_tokens : null;
const upstreamMessage = body => typeof (body?.error ?? body?.message) === 'string' && (body.error ?? body.message).trim()
  ? (body.error ?? body.message).slice(0, 600)
  : 'Team run is temporarily unavailable. Retry.';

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

async function relayStream(response, { send, signal, requestSignal, timeout, conversationChat, commitReply }) {
  let text = '';
  let textSent = false;
  try {
    for await (const record of readSse(response.body)) {
      signal.throwIfAborted();
      let event;
      try { event = JSON.parse(record.data); }
      catch { throw Object.assign(new Error('Invalid team-run event.'), { status: 502 }); }
      if (event.type === 'plan') {
        send({ type: 'team_plan', route: event.route ?? null, plan: planItems(event.plan) });
      } else if (event.type === 'agent_done') {
        const agentId = event.agent_id ?? event.agentId;
        const agent = conversationChat.targetAgents.find(target => target.id === agentId);
        send({ type: 'team_step', agentId, agentName: event.agent_name ?? event.agentName ?? agent?.name, status: event.status });
      } else if (event.type === 'text') {
        if (typeof event.delta === 'string') text += event.delta;
        textSent = true;
        send(event);
      } else if (event.type === 'error') {
        send({ type: 'error', message: upstreamMessage(event), status: Number.isInteger(event.status) ? event.status : 502 });
        return true;
      } else if (event.type === 'done') {
        const usage = { totalTokens: totalTokens(event.usage) };
        const notice = event.code === 'token_limit' ? null : await commitReply(conversationChat, {
          text,
          agentId: conversationChat.targetAgents[0].id,
          model: 'team-run',
          usage,
        }, signal);
        if (notice) send({ type: 'notice', message: notice });
        send({ type: 'done', usage });
        return true;
      }
    }
  } catch (error) {
    if (requestSignal.aborted) return true;
    if (!textSent) return fallback(timeout.aborted ? 504 : error?.status || 502);
    send({ type: 'error', message: 'Team run connection dropped mid-reply. Partial reply kept; retry.', status: 502 });
    return true;
  }
  if (!textSent) return fallback(502);
  send({ type: 'error', message: 'Team run ended before the reply was complete. Partial reply kept; retry.', status: 502 });
  return true;
}

/** Attempts one engine team run; null means the existing provider path should continue. */
export async function tryTeamRun({ request, data, env = process.env, fetcher = fetch, conversationChat, role, signal = request.signal, send, commitReply }) {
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
    return fallback(timeout.aborted ? 504 : 'network');
  }

  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return fallback(404);
  }
  if (response.status >= 500) {
    const failure = response.status === 503 ? await responseJson(response) : null;
    const failureText = `${failure?.error || ''} ${failure?.message || ''}`;
    if (response.status === 503 && (failure?.maintenance || failure?.paused || /\b(?:maintenance|paused)\b/i.test(failureText))) {
      return sendFailure({ stream, send, body: failure, status: 503 });
    }
    await response.body?.cancel().catch(() => {});
    return fallback(response.status);
  }
  if (!response.ok) return sendFailure({ stream, send, body: await responseJson(response), status: response.status });

  if (stream) return relayStream(response, { send, signal: upstreamSignal, requestSignal: signal, timeout, conversationChat, commitReply });

  const result = await responseJson(response, 1024 * 1024);
  if (typeof result?.answer !== 'string') return json({ error: 'Team run returned an invalid response. Retry.' }, 502);
  const usage = { totalTokens: totalTokens(result.usage) };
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