import test from 'node:test';
import assert from 'node:assert/strict';
import { handleChat } from '../src/core/providers.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';
import { readEvents, sse, sseResponse } from './helpers.mjs';
import { teamResumeTiming } from '../src/core/team-run.mjs';

const CONVERSATION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const agents = [
  { id: 'agent-a', name: 'Agent A', mode: 'auto', system_prompt: 'Prompt A' },
  { id: 'agent-b', name: 'Agent B', mode: 'auto', system_prompt: 'Prompt B' },
  { id: 'agent-c', name: 'Agent C', mode: 'auto', system_prompt: 'Prompt C' },
  { id: 'agent-d', name: 'Agent D', mode: 'auto', system_prompt: 'Prompt D' },
];

function fixture({ ownerId = UID, assigned = ['dua-ai', 'agent-a'], email = 'owner@example.com', team, provider, userSaveFailure = false, teamRunInsertFailure = false } = {}) {
  const messages = [];
  const teamRuns = [];
  const teamRunRequests = [];
  const engineCalls = [];
  let providerCalls = 0;
  const database = [(url, _init) => url.startsWith(`${SUPA}/rest/v1/`), (url, init) => {
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').at(-1);
    if ((init.method || 'GET') === 'GET') {
      if (table === 'dua_conversations') return Response.json([{ id: CONVERSATION_ID, owner_id: ownerId, agent_id: 'dua-ai', kind: 'chat', title: 'Team chat' }]);
      if (table === 'dua_conversation_agents') return Response.json(assigned.map(agent_id => ({ agent_id })));
      if (table === 'dua_agents') return Response.json(agents);
      return Response.json([]);
    }
    if (init.method === 'POST' && table === 'dua_messages') {
      const row = JSON.parse(init.body);
      if (userSaveFailure && row.role === 'user') return Response.json({ error: 'Conversation storage is down.' }, { status: 503 });
      messages.push(row);
      return Response.json([row], { status: 201 });
    }
    if (init.method === 'POST' && table === 'dua_team_runs') {
      const row = JSON.parse(init.body);
      teamRunRequests.push({ row, init });
      if (teamRunInsertFailure) return Response.json({ error: 'Run history is unavailable.' }, { status: 503 });
      teamRuns.push(row);
      return Response.json([row], { status: 201 });
    }
    return Response.json([]);
  }];
  const providerRoute = [url => url.includes(':generateContent') || url.includes(':streamGenerateContent'), async url => {
    providerCalls++;
    if (provider) return provider(url, providerCalls);
    if (url.includes(':streamGenerateContent')) return sseResponse([sse({ candidates: [{ content: { parts: [{ text: `Provider ${providerCalls}` }] }, finishReason: 'STOP' }] })]);
    return Response.json({ candidates: [{ content: { parts: [{ text: `Provider ${providerCalls}` }] }, finishReason: 'STOP' }] });
  }];
  const engineRoute = ['https://engine.test/api/team/run', async (url, init) => {
    engineCalls.push({ url, init, body: JSON.parse(init.body), messagesAtFetch: messages.slice() });
    if (typeof team === 'function') return team(url, init, engineCalls.at(-1));
    return team || Response.json({ error: 'Unexpected team-run request.' }, { status: 500 });
  }];
  const fetcher = router([engineRoute, providerRoute, database], { email });
  return { fetcher, messages, teamRuns, teamRunRequests, engineCalls, providerCalls: () => providerCalls };
}

function requestBody({ assigned, stream = false, ...overrides } = {}) {
  const history = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 ? 'model' : 'user',
    text: `Earlier turn ${index + 1}`,
  }));
  return {
    model: 'Dua',
    messages: [...history, { role: 'user', text: 'Please answer together.' }],
    conversation_id: CONVERSATION_ID,
    stream,
    ...overrides,
  };
}

function chat(body) {
  return new Request('https://dua.test/api/chat', {
    method: 'POST',
    headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const env = overrides => ({ ...filesEnv, DUA_ENGINE_URL: 'https://engine.test', DISABLE_MEMORY_EXTRACTION: '1', ...overrides });

test('switch off keeps the side-by-side provider replies and never calls the engine', async () => {
  const fx = fixture({ assigned: ['dua-ai', 'agent-a'] });
  const response = await handleChat(chat(requestBody()), { env: env(), fetcher: fx.fetcher });

  assert.equal(response.status, 200);
  assert.equal(fx.engineCalls.length, 0);
  assert.equal(fx.providerCalls(), 2);
  assert.equal((await response.json()).replies.length, 2);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 2);
  assert.equal(fx.teamRunRequests.length, 0);
});

test('enabled owner team run sends at most three agents, mapped last-six history, and saves one answer', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a', 'agent-b', 'agent-c'],
    team: Response.json({
      route: 'team',
      plan: [{ agent_id: 'agent-a', agent_name: 'Agent A', task: 'Research this.' }],
      answer: 'One merged answer.',
      usage: { total_tokens: 42 },
    }),
  });
  const body = requestBody();
  body.messages.at(-1).text = 'x'.repeat(4005);
  const response = await handleChat(chat(body), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  const sent = fx.engineCalls[0];
  assert.equal(new URL(sent.url).pathname, '/api/team/run');
  assert.equal(sent.init.redirect, 'error');
  assert.equal(sent.init.headers.Accept, 'application/json');
  assert.equal(sent.body.message.length, 4000);
  assert.equal(sent.messagesAtFetch.filter(row => row.role === 'user').length, 1);
  assert.deepEqual(sent.body.agents.map(agent => agent.id), ['dua-ai', 'agent-a', 'agent-b']);
  assert.equal(sent.body.agents.length, 3);
  assert.deepEqual(sent.body.history, [
    { role: 'user', text: 'Earlier turn 3' },
    { role: 'assistant', text: 'Earlier turn 4' },
    { role: 'user', text: 'Earlier turn 5' },
    { role: 'assistant', text: 'Earlier turn 6' },
    { role: 'user', text: 'Earlier turn 7' },
    { role: 'assistant', text: 'Earlier turn 8' },
  ]);
  assert.equal(data.text, 'One merged answer.');
  assert.equal(data.teamRun.route, 'team');
  assert.deepEqual(data.teamRun.plan, [{ agentId: 'agent-a', agentName: 'Agent A', task: 'Research this.' }]);
  assert.deepEqual(fx.teamRuns, [{
    owner_id: UID,
    conversation_id: CONVERSATION_ID,
    route: 'team',
    agent_ids: ['dua-ai', 'agent-a', 'agent-b'],
    status: 'done',
    total_tokens: 42,
  }]);
  assert.deepEqual(Object.keys(fx.teamRunRequests[0].row).sort(), ['agent_ids', 'conversation_id', 'owner_id', 'route', 'status', 'total_tokens']);
  assert.equal(fx.teamRunRequests[0].init.headers.Authorization, 'Bearer user-token');
  assert.equal(fx.teamRunRequests[0].init.headers.apikey, env({ DUA_TEAM_RUN: '1' }).SUPABASE_ANON_KEY);
  assert.equal(JSON.stringify(fx.teamRunRequests[0].row).includes('Research this.'), false);
  assert.equal(JSON.stringify(fx.teamRunRequests[0].row).includes('Please answer together.'), false);
  assert.equal(JSON.stringify(fx.teamRunRequests[0].row).includes('Prompt A'), false);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 1);
  const saved = fx.messages.find(row => row.role === 'assistant');
  assert.equal(saved.content, 'One merged answer.');
  assert.equal(saved.agent_id, 'dua-ai');
  assert.equal(saved.model, 'team-run');
  assert.equal(saved.token_count, 42);
});

test('a failed team-run record insert logs once and does not change the reply', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    teamRunInsertFailure: true,
    team: Response.json({ route: 'team', plan: [], answer: 'Merged answer remains available.', usage: { total_tokens: 7 } }),
  });
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  let response;
  try {
    response = await handleChat(chat(requestBody()), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  } finally {
    console.warn = originalWarn;
  }

  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, 'Merged answer remains available.');
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.teamRunRequests.length, 1);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 1);
  assert.equal(fx.messages.find(row => row.role === 'assistant').content, 'Merged answer remains available.');
  assert.deepEqual(warnings, ['[team-run] record failed 503']);
});

test('team-run user-message save errors are returned without calling the engine', async t => {
  await t.test('non-stream response', async () => {
    const fx = fixture({ assigned: ['dua-ai', 'agent-a'], userSaveFailure: true });
    const response = await handleChat(chat(requestBody()), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });

    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'Conversations are temporarily unavailable. Retry.' });
    assert.equal(fx.engineCalls.length, 0);
    assert.equal(fx.providerCalls(), 0);
  });
  await t.test('stream event', async () => {
    const fx = fixture({ assigned: ['dua-ai', 'agent-a'], userSaveFailure: true });
    const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });

    assert.equal(response.status, 200);
    assert.deepEqual(await readEvents(response), [{ type: 'error', message: 'Conversations are temporarily unavailable. Retry.', status: 502 }]);
    assert.equal(fx.engineCalls.length, 0);
    assert.equal(fx.providerCalls(), 0);
  });
});

test('attachments keep the existing provider path', async () => {
  const fx = fixture({ assigned: ['dua-ai', 'agent-a'] });
  const response = await handleChat(chat(requestBody({ attachments: [{ name: 'notes.txt', mimeType: 'text/plain', data: Buffer.from('attached').toString('base64') }] })), {
    env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher,
  });

  assert.equal(response.status, 200);
  assert.equal(fx.engineCalls.length, 0);
  assert.equal(fx.providerCalls(), 2);
});

for (const [label, failure] of [
  ['404', () => Response.json({ error: 'Team run is off.' }, { status: 404 })],
  ['502', () => Response.json({ error: 'Unavailable.' }, { status: 502 })],
  ['network error', () => { throw new Error('network down'); }],
]) {
  test(`engine ${label} falls back to the old provider path`, async () => {
    const fx = fixture({ assigned: ['dua-ai', 'agent-a'], team: failure });
    const response = await handleChat(chat(requestBody()), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
    assert.equal(response.status, 200);
    assert.equal(fx.engineCalls.length, 1);
    assert.equal(fx.providerCalls(), 2);
    assert.equal(fx.teamRuns.length, 1);
    assert.equal(fx.teamRuns[0].status, 'failed');
    assert.equal((await response.json()).replies.length, 2);
  });
}

test('engine token_limit answer is returned without provider fallback', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: Response.json({ route: null, plan: [], answer: 'Daily team-run limit reached.', usage: { total_tokens: 0 }, code: 'token_limit' }),
  });
  const response = await handleChat(chat(requestBody()), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, 'Daily team-run limit reached.');
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.messages.filter(row => row.role === 'user').length, 1);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 0);
  assert.equal(fx.teamRuns.length, 1);
  assert.equal(fx.teamRuns[0].status, 'token_limit');
});

test('maintenance or paused 503 is sent as an error without provider fallback', async () => {
  const fx = fixture({ assigned: ['dua-ai', 'agent-a'], team: Response.json({ error: 'Team run is paused.', paused: 'agent' }, { status: 503 }) });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);

  assert.equal(response.status, 200);
  assert.deepEqual(events, [{ type: 'error', message: 'Team run is paused.', status: 503 }]);
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.teamRuns.length, 1);
  assert.equal(fx.teamRuns[0].status, 'failed');
});

test('team stream maps plan and agent steps, saves one merged reply', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: sseResponse([
      sse({ type: 'plan', route: 'team', plan: [{ agent_id: 'agent-a', agent_name: 'Agent A', task: 'Research.' }] }),
      sse({ type: 'agent_done', agent_id: 'agent-a', status: 'done' }),
      sse({ type: 'text', delta: 'Merged answer.' }),
      sse({ type: 'done', route: 'team', usage: { total_tokens: 9 } }),
    ]),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);

  assert.equal(response.status, 200);
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.engineCalls[0].init.headers.Accept, 'text/event-stream');
  assert.deepEqual(events, [
    { type: 'team_plan', route: 'team', plan: [{ agentId: 'agent-a', agentName: 'Agent A', task: 'Research.' }] },
    { type: 'team_step', agentId: 'agent-a', agentName: 'Agent A', status: 'done' },
    { type: 'text', delta: 'Merged answer.' },
    { type: 'done', usage: { totalTokens: 9 } },
  ]);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 1);
  assert.equal(fx.messages.find(row => row.role === 'assistant').content, 'Merged answer.');
  assert.deepEqual(fx.teamRuns.map(({ route, status, total_tokens }) => ({ route, status, total_tokens })), [
    { route: 'team', status: 'done', total_tokens: 9 },
  ]);
});

test('team stream token_limit relays the text without saving an assistant reply', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: sseResponse([
      sse({ type: 'text', delta: 'Daily team-run limit reached.' }),
      sse({ type: 'done', code: 'token_limit', usage: { total_tokens: 0 } }),
    ]),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);

  assert.equal(response.status, 200);
  assert.deepEqual(events, [
    { type: 'text', delta: 'Daily team-run limit reached.' },
    { type: 'done', usage: { totalTokens: 0 } },
  ]);
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.messages.filter(row => row.role === 'user').length, 1);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 0);
  assert.deepEqual(fx.teamRuns.map(({ route, status, total_tokens }) => ({ route, status, total_tokens })), [
    { route: null, status: 'token_limit', total_tokens: 0 },
  ]);
});

test('team stream error after text sends one error and never falls back', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: sseResponse([
      sse({ type: 'text', delta: 'Partial answer.' }),
      sse({ type: 'error', message: 'The merge failed.', status: 502 }),
    ]),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);

  assert.equal(response.status, 200);
  assert.deepEqual(events, [
    { type: 'text', delta: 'Partial answer.' },
    { type: 'error', message: 'The merge failed.', status: 502 },
  ]);
  assert.equal(events.filter(event => event.type === 'error').length, 1);
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 0);
  assert.equal(fx.teamRuns.length, 1);
  assert.equal(fx.teamRuns[0].status, 'failed');
});

// ---------------------------------------------------------------- one automatic resume (engine TEAM_RUN_RESUME=1)
const RUN_ID = '7b6f1c2e-4d3a-4f5b-9a8c-1e2d3c4b5a69';
teamResumeTiming.delayMs = 0;

// Sends the chunks, then fails the next read, like an engine instance that stops mid-run. (error() in start
// would drop chunks that were not read yet.)
function brokenStream(chunks) {
  const encoder = new TextEncoder();
  const queue = [...chunks];
  const body = new ReadableStream({
    pull(controller) {
      if (queue.length) controller.enqueue(encoder.encode(queue.shift()));
      else controller.error(new Error('engine instance stopped'));
    }
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const startOfRun = [
  sse({ type: 'plan', route: 'team', plan: [{ agent_id: 'agent-a', agent_name: 'Agent A', task: 'Research.' }] }),
  sse({ type: 'team_session', runId: RUN_ID, resumable: true }),
  sse({ type: 'agent_done', agent_id: 'agent-a', status: 'done' }),
];

test('team stream that stops before any text resumes once with resumeRunId and saves one reply', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: (_url, _init, call) => call.body.resumeRunId
      ? sseResponse([
        ...startOfRun,
        sse({ type: 'text', delta: 'Merged answer.' }),
        sse({ type: 'done', route: 'team', usage: { total_tokens: 5 } }),
      ])
      : brokenStream(startOfRun),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);

  assert.equal(fx.engineCalls.length, 2);
  assert.equal(fx.engineCalls[0].body.resumeRunId, undefined);
  assert.equal(fx.engineCalls[1].body.resumeRunId, RUN_ID);
  assert.equal(fx.engineCalls[1].body.message, fx.engineCalls[0].body.message);
  assert.deepEqual(events, [
    { type: 'team_plan', route: 'team', plan: [{ agentId: 'agent-a', agentName: 'Agent A', task: 'Research.' }] },
    { type: 'team_step', agentId: 'agent-a', agentName: 'Agent A', status: 'done' },
    { type: 'text', delta: 'Merged answer.' },
    { type: 'done', usage: { totalTokens: 5 } },
  ]);
  assert.equal(fx.providerCalls(), 0);
  assert.equal(fx.messages.filter(row => row.role === 'assistant').length, 1);
  assert.deepEqual(fx.teamRuns.map(({ status }) => status), ['done']);
});

test('team stream without a team_session id does not resume', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: () => brokenStream([sse({ type: 'agent_done', agent_id: 'agent-a', status: 'done' })]),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  await response.text();
  assert.equal(fx.engineCalls.length, 1);
  assert.equal(fx.teamRuns[0].status, 'failed');
});

test('team stream that stops after reply text does not resume, so nothing is shown twice', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: () => brokenStream([...startOfRun, sse({ type: 'text', delta: 'Partial.' })]),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  const events = await readEvents(response);
  assert.equal(fx.engineCalls.length, 1);
  assert.deepEqual(events.at(-1), { type: 'error', message: 'Team run connection dropped mid-reply. Partial reply kept; retry.', status: 502 });
});

test('a resume that also stops ends with one error and no third engine call', async () => {
  const fx = fixture({
    assigned: ['dua-ai', 'agent-a'],
    team: () => brokenStream(startOfRun),
  });
  const response = await handleChat(chat(requestBody({ stream: true })), { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher });
  await response.text();
  assert.equal(fx.engineCalls.length, 2);
  assert.equal(fx.teamRuns.length, 1);
  assert.equal(fx.teamRuns[0].status, 'failed');
});

// ---------------------------------------------------------------- answered_by (the app's Agent / N sub-agents label)
async function labelOf(engineEvents) {
  const fx = fixture({ assigned: ['agent-a', 'agent-b'], team: sseResponse(engineEvents.map(sse)) });
  const request = chat(requestBody({ stream: true }));
  request.headers.set('x-dua-native', '1');
  const events = await readEvents(await handleChat(request, { env: env({ DUA_TEAM_RUN: '1' }), fetcher: fx.fetcher }));
  assert.equal(events.at(-1).type, 'done');
  return events.filter(event => event.type === 'answered_by');
}
const plan = route => ({ type: 'plan', route, plan: [
  { agent_id: 'agent-a', agent_name: 'Agent A', task: 'One.' }, { agent_id: 'agent-b', agent_name: 'Agent B', task: 'Two.' }] });
const step = (id, status) => ({ type: 'agent_done', agent_id: id, status });
const text = { type: 'text', delta: 'Answer.' };
const finished = (route, extra = {}) => ({ type: 'done', route, usage: { total_tokens: 1 }, ...extra });

test('answered_by names only the team agents that finished', async () => {
  assert.deepEqual(await labelOf([plan('team'), step('agent-a', 'done'), step('agent-b', 'done'), text, finished('team')]),
    [{ type: 'answered_by', kind: 'sub_agents', agents: ['Agent A', 'Agent B'] }]);
  assert.deepEqual(await labelOf([plan('team'), step('agent-a', 'done'), step('agent-b', 'failed'), text, finished('team')]),
    [{ type: 'answered_by', kind: 'sub_agents', agents: ['Agent A'] }]);
});

test('answered_by is agent for a single route and absent when no agent finished', async () => {
  assert.deepEqual(await labelOf([plan('single'), text, step('agent-a', 'done'), finished('single')]), [{ type: 'answered_by', kind: 'agent' }]);
  assert.deepEqual(await labelOf([plan('single'), text, step('agent-a', 'skipped'), finished('single')]), []);
  assert.deepEqual(await labelOf([text, finished(null, { code: 'token_limit' })]), []);
});
