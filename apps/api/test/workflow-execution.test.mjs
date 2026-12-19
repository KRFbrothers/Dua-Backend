import test from 'node:test';
import assert from 'node:assert/strict';
import { agentTriggerDefinition, handleWorkflowExecution, normalizeDefinition } from '../src/core/workflow-execution.mjs';
import { readAgentOutput, runWorkerOnce } from '../src/core/workflow-worker.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';

const env = { ...filesEnv, DUA_WORKFLOWS_ENABLED: '1' };
const sample = () => ({ workflowId: 'flow', title: 'Review', requestKey: 'delivery-1', steps: [
  { id: 'research', agentName: 'Researcher', instructions: '', prompt: 'Research synthetic topic', allowedTools: ['google_search'] },
  { id: 'review', agentName: 'Reviewer', instructions: 'Check the predecessor output.', prompt: 'Review findings', allowedTools: [] },
] });
const request = (data, suffix = '') => new Request('https://dua.test/api/workflow-executions' + suffix, {
  method: 'POST', headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' }, body: JSON.stringify(data),
});
const row = { id: '11111111-2222-4333-8444-555555555555', workflow_id: 'flow', title: 'Review', status: 'queued', steps: [], attempt: 1, definition: { trigger: { type: 'manual' } } };

test('execution derives owner; client lifecycle and owner fields cannot manufacture success', async () => {
  const fetcher = router([[SUPA + '/rest/v1/rpc/dua_workflow_enqueue', (_url, _init, call) => {
    assert.equal(call.json.p_owner, UID);
    assert.equal(call.json.p_definition.status, undefined);
    assert.equal(call.json.p_definition.steps[0].status, undefined);
    assert.equal(call.json.p_definition.source, undefined, 'server-only source is never taken from a client body');
    assert.equal(call.headers.get('authorization'), 'Bearer user-token');
    assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
    return Response.json(row);
  }]]);
  const data = { ...sample(), owner: 'other', status: 'succeeded', source: { type: 'agent_trigger', triggerId: 'forged', conversationId: 'forged' } };
  data.steps[0].status = 'succeeded';
  const response = await handleWorkflowExecution(request(data), { env, fetcher });
  assert.equal(response.status, 202);
  assert.equal((await response.json()).run.status, 'queued');
});

test('unsupported approval tools and implicit tool scope are refused before enqueue', () => {
  const write = sample(); write.steps[0].allowedTools = ['create_issue'];
  assert.throws(() => normalizeDefinition(write), /unsupported workflow approval/);
  delete write.steps[0].allowedTools;
  assert.throws(() => normalizeDefinition(write), /Explicit tool selection/);
  const duplicates = sample(); duplicates.steps[1].id = duplicates.steps[0].id;
  assert.throws(() => normalizeDefinition(duplicates), /Invalid agent step/);
});

test('owner mismatch and cross-site cookie requests never access execution storage', async () => {
  const fetcher = router([], { email: 'other@example.com' });
  assert.equal((await handleWorkflowExecution(request(sample()), { env, fetcher })).status, 403);
  const crossSite = request(sample()); crossSite.headers.set('sec-fetch-site', 'cross-site');
  assert.equal((await handleWorkflowExecution(crossSite, { env, fetcher })).status, 403);
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('retry forwards expected attempt to make redelivery idempotent', async () => {
  const fetcher = router([[SUPA + '/rest/v1/rpc/dua_workflow_control', (_url, _init, call) => {
    assert.equal(call.json.p_expected_attempt, 3);
    assert.equal(call.json.p_owner, UID);
    assert.equal(call.headers.get('authorization'), 'Bearer user-token');
    assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
    return Response.json({ ...row, attempt: 4 });
  }]]);
  const response = await handleWorkflowExecution(request({ expectedAttempt: 3 }, `/${row.id}/retry`), { env, fetcher });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).run.attempt, 4);
});

test('maintenance blocks new execution while cancellation remains available', async () => {
  const fetcher = router([[SUPA + '/rest/v1/rpc/dua_workflow_control', () => Response.json({ ...row, status: 'cancelled' })]]);
  const paused = { ...env, DUA_MAINTENANCE: '1' };
  assert.equal((await handleWorkflowExecution(request(sample()), { env: paused, fetcher })).status, 503);
  assert.equal((await handleWorkflowExecution(request({ expectedAttempt: 1 }, `/${row.id}/cancel`), { env: paused, fetcher })).status, 200);
});

function stream(events, bytesPerChunk = 9) {
  const bytes = new TextEncoder().encode(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''));
  return new ReadableStream({ start(controller) {
    for (let i = 0; i < bytes.length; i += bytesPerChunk) controller.enqueue(bytes.slice(i, i + bytesPerChunk));
    controller.close();
  } });
}
test('actual output requires done, handles fragmented UTF-8 and rejects approvals/errors/truncation', async () => {
  const signal = new AbortController().signal;
  assert.equal(await readAgentOutput(stream([{ type: 'text', delta: 'Verified तथ्य' }, { type: 'done' }], 1), signal), 'Verified तथ्य');
  for (const final of [{ type: 'error' }, { type: 'approval' }, { type: 'done', truncated: true }]) {
    await assert.rejects(readAgentOutput(stream([{ type: 'text', delta: 'Partial' }, final]), signal));
  }
  await assert.rejects(readAgentOutput(stream([{ type: 'text', delta: 'Partial' }]), signal), /without a complete output/);
});

test('one-shot idempotent redelivery can normalize a past timestamp; transaction decides if request is new', () => {
  const data = sample(); data.trigger = { type: 'once', at: '2020-01-01T00:00:00Z' };
  assert.equal(normalizeDefinition(data).trigger.at, '2020-01-01T00:00:00.000Z');
  data.trigger = { type: 'cron', expression: '* * * * *' };
  assert.throws(() => normalizeDefinition(data), /Recurring cron is not supported/);
});

test('worker dispatches real engine requests and saves predecessor output before the next agent', async () => {
  let run = { ...row, owner_id: UID, definition: normalizeDefinition(sample()), steps: sample().steps.map(s => ({ id: s.id, agentName: s.agentName, status: 'queued', output: '' })) };
  const dispatched = [];
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
      return Response.json([run]);
    }],
    [SUPA + '/rest/v1/rpc/dua_workflow_checkpoint', (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      run = { ...run, status: call.json.p_status, steps: call.json.p_steps ?? run.steps };
      return Response.json(run);
    }],
    ['https://engine.test/api/agent/capabilities', () => Response.json({ tools: ['google_search'], toolCatalog: [] })],
    ['https://engine.test/api/chat', (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.deepEqual(call.json.allowedTools, dispatched.length ? [] : ['google_search']);
      if (dispatched.length) {
        assert.equal(run.steps[0].status, 'succeeded');
        assert.equal(run.steps[0].output, 'Synthetic finding');
        assert.match(call.json.messages[0].text, /Synthetic finding/);
        assert.equal(call.json.systemInstruction, 'Check the predecessor output.');
      }
      dispatched.push(call.json);
      return new Response(stream([{ type: 'text', delta: dispatched.length === 1 ? 'Synthetic finding' : 'Reviewed finding' }, { type: 'done' }]), { headers: { 'content-type': 'text/event-stream' } });
    }],
  ]);
  const getOwner = async () => ({ user: { id: UID }, token: 'user-token', request: request(sample()) });
  await runWorkerOnce({ env: { ...env, DUA_ENGINE_URL: 'https://engine.test' }, fetcher, getOwner });
  assert.equal(dispatched.length, 2);
  assert.equal(run.status, 'succeeded');
  assert.deepEqual(run.steps.map(s => s.output), ['Synthetic finding', 'Reviewed finding']);
});

test('worker respects acknowledged cancellation before dispatching any provider work', async () => {
  const run = { ...row, owner_id: UID, definition: normalizeDefinition(sample()), steps: [] };
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([run])],
    [SUPA + '/rest/v1/rpc/dua_workflow_checkpoint', () => Response.json({ ...run, status: 'cancelled' })],
  ]);
  const getOwner = async () => ({ user: { id: UID }, token: 'user-token', request: request(sample()) });
  await runWorkerOnce({ env, fetcher, getOwner });
  assert.equal(fetcher.calls.some(c => c.url.includes('engine.test')), false);
});

test('history and get-one use the owner access token and the anon key', async () => {
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_history', (_url, _init, call) => {
      assert.equal(call.json.p_owner, UID);
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
      return Response.json([{ ...row, steps: [] }]);
    }],
    [SUPA + '/rest/v1/dua_workflow_executions?', (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.equal(call.method, 'GET');
      return Response.json([row]);
    }],
  ]);
  const list = await handleWorkflowExecution(new Request('https://dua.test/api/workflow-executions', { headers: { authorization: 'Bearer user-token' } }), { env, fetcher });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).runs[0].id, row.id);
  const one = await handleWorkflowExecution(new Request('https://dua.test/api/workflow-executions/' + row.id, { headers: { authorization: 'Bearer user-token' } }), { env, fetcher });
  assert.equal(one.status, 200);
});

// K6: agent trigger runs (PR H) through the same worker.
const TRIGGER = { id: '22222222-3333-4444-8555-666666666666', agent_id: 'research-bot', conversation_id: '33333333-4444-4555-8666-777777777777',
  trigger_type: 'schedule', prompt: 'Morning research digest' };
function triggerHarness({ engineOk = true, fcm = false, channel = null, channelDown = false, env: extraEnv = {} } = {}) {
  const job = agentTriggerDefinition(TRIGGER, 'Research Bot');
  let run = { ...row, owner_id: UID, workflow_id: job.workflowId, definition: job.definition, steps: [{ id: 'trigger', agentName: 'Research Bot', status: 'queued', output: '' }] };
  const saved = { messages: [], notifications: [], chats: [], pushes: [] };
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([run])],
    [SUPA + '/rest/v1/rpc/dua_workflow_checkpoint', (_url, _init, call) => {
      run = { ...run, status: call.json.p_status, steps: call.json.p_steps ?? run.steps };
      return Response.json(run);
    }],
    [SUPA + '/rest/v1/dua_agents?', (url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.equal(call.headers.get('apikey'), 'sb_publishable_test');
      assert.match(url, /id=eq\.research-bot/);
      return Response.json([{ system_prompt: 'You are Research Bot.' }]);
    }],
    [SUPA + '/rest/v1/dua_messages', (_url, init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      saved.messages.push(call.json);
      return new Response(null, { status: 201 });
    }],
    [SUPA + '/rest/v1/dua_notifications', (_url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      saved.notifications.push(call.json);
      return new Response(null, { status: 201 });
    }],
    // Chat channels: `channel` is { title, rules } when the trigger's conversation is one of the owner's channels.
    [SUPA + '/rest/v1/dua_chat_channels?', (url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.match(url, new RegExp('conversation_id=eq\\.' + TRIGGER.conversation_id));
      assert.match(url, new RegExp('owner_id=eq\\.' + UID));
      if (channelDown) return Response.json({ message: 'down' }, { status: 503 });
      return Response.json(channel ? [{ conversation_id: TRIGGER.conversation_id }] : []);
    }],
    [SUPA + '/rest/v1/dua_conversations?', () => Response.json(channel ? [{ title: channel.title }] : [])],
    [SUPA + '/rest/v1/dua_chat_channel_rules?', (url, _init, call) => {
      assert.equal(call.headers.get('authorization'), 'Bearer user-token');
      assert.match(url, /order=created_at\.asc/);
      return Response.json((channel?.rules || []).map(rule => ({ rule })));
    }],
    [SUPA + '/rest/v1/dua_device_tokens', () => Response.json([{ token: 'device-fcm-token', platform: 'android' }])],
    [url => url.includes('fcm.googleapis.com'), (_url, _init, call) => { saved.pushes.push(call.json); return Response.json({ name: 'projects/p/messages/1' }); }],
    ['https://engine.test/api/agent/capabilities', () => Response.json({ tools: ['google_search', 'search_documents'], toolCatalog: [] })],
    ['https://engine.test/api/chat', (_url, _init, call) => {
      saved.chats.push(call.json);
      if (!engineOk) return Response.json({ error: 'down' }, { status: 502 });
      return new Response(stream([{ type: 'text', delta: 'Digest ready' }, { type: 'done' }]), { headers: { 'content-type': 'text/event-stream' } });
    }],
  ]);
  const runEnv = { ...env, DUA_ENGINE_URL: 'https://engine.test', ...(fcm ? { FCM_PROJECT_ID: 'dua-project', FCM_ACCESS_TOKEN: 'ya29.test' } : {}), ...extraEnv };
  const getOwner = async () => ({ user: { id: UID }, token: 'user-token', request: request(sample()) });
  return { fetcher, saved, runEnv, getOwner, get run() { return run; } };
}

test('K6 worker: trigger run uses the agent persona, keeps only engine-offered read tools, then saves reply + notification + push', async () => {
  const h = triggerHarness({ fcm: true });
  await runWorkerOnce({ env: h.runEnv, fetcher: h.fetcher, getOwner: h.getOwner, log: () => {} });
  assert.equal(h.run.status, 'succeeded');
  assert.equal(h.saved.chats.length, 1);
  assert.equal(h.saved.chats[0].systemInstruction, 'You are Research Bot.');
  assert.deepEqual(h.saved.chats[0].allowedTools, ['google_search', 'search_documents']);
  assert.equal(h.saved.chats[0].messages.at(-1).text, 'Morning research digest');
  assert.deepEqual(h.saved.messages, [{ conversation_id: TRIGGER.conversation_id, owner_id: UID, agent_id: 'research-bot', role: 'assistant', content: 'Digest ready', model: null }]);
  assert.equal(h.saved.notifications.length, 1);
  const note = h.saved.notifications[0];
  assert.equal(note.title, 'Research Bot finished');
  assert.equal(note.body, 'Digest ready');
  assert.equal(note.status, 'sent');
  assert.ok(note.sent_at);
  assert.equal(note.conversation_id, TRIGGER.conversation_id);
  assert.deepEqual(note.data, { triggerId: TRIGGER.id, triggerType: 'schedule', runId: row.id, status: 'succeeded', conversationId: TRIGGER.conversation_id });
  assert.equal(h.saved.pushes.length, 1);
  assert.equal(h.saved.pushes[0].message.token, 'device-fcm-token');
});

test('channel schedule: a trigger in one of the owner\'s channels runs with that channel\'s saved rules', async () => {
  const h = triggerHarness({ channel: { title: 'Email checker', rules: ['Only important mails', 'Reply in\nHinglish'] } });
  await runWorkerOnce({ env: h.runEnv, fetcher: h.fetcher, getOwner: h.getOwner, log: () => {} });
  assert.equal(h.run.status, 'succeeded');
  assert.equal(h.saved.chats[0].systemInstruction, [
    'You are Research Bot.',
    'This scheduled task runs in the owner\'s channel "Email checker". Rules the owner saved for this channel (follow them here):\n- Only important mails\n- Reply in Hinglish',
  ].join('\n\n'));
  // The reply is still saved once, by the worker, in the channel's chat.
  assert.equal(h.saved.messages.length, 1);
  assert.equal(h.saved.chats[0].conversationId, undefined);
});

test('channel schedule: no rules, not a channel, storage down or DUA_DISABLE_CHANNEL_RULES add nothing', async () => {
  for (const options of [
    { channel: { title: 'Email checker', rules: [] } },
    { channel: null },
    { channel: { title: 'Email checker', rules: ['x'] }, channelDown: true },
    { channel: { title: 'Email checker', rules: ['x'] }, env: { DUA_DISABLE_CHANNEL_RULES: '1' } },
  ]) {
    const h = triggerHarness(options);
    await runWorkerOnce({ env: h.runEnv, fetcher: h.fetcher, getOwner: h.getOwner, log: () => {} });
    assert.equal(h.run.status, 'succeeded');
    assert.equal(h.saved.chats[0].systemInstruction, 'You are Research Bot.');
  }
});

test('K6 worker: failed trigger run records failure and sends a failure notification (pending without FCM)', async () => {
  const h = triggerHarness({ engineOk: false });
  await runWorkerOnce({ env: h.runEnv, fetcher: h.fetcher, getOwner: h.getOwner, log: () => {} });
  assert.equal(h.run.status, 'failed');
  assert.equal(h.saved.messages.length, 0);
  assert.equal(h.saved.notifications.length, 1);
  assert.equal(h.saved.notifications[0].title, 'Research Bot trigger failed');
  assert.equal(h.saved.notifications[0].status, 'pending');
  assert.equal(h.saved.notifications[0].data.status, 'failed');
  assert.equal(h.saved.pushes.length, 0);
});

test('K6 worker: client-defined workflows get no trigger notification and still fail on missing tools', async () => {
  const h = triggerHarness();
  const fetcher = router([
    [SUPA + '/rest/v1/rpc/dua_workflow_claim', () => Response.json([{ ...row, owner_id: UID, definition: normalizeDefinition({ ...sample(), steps: [{ ...sample().steps[0], allowedTools: ['fetch_url'] }] }), steps: [{ id: 'research', status: 'queued', output: '' }] }])],
    [SUPA + '/rest/v1/rpc/dua_workflow_checkpoint', (_url, _init, call) => Response.json({ ...row, status: call.json.p_status })],
    ['https://engine.test/api/agent/capabilities', () => Response.json({ tools: ['google_search'], toolCatalog: [] })],
  ]);
  await runWorkerOnce({ env: h.runEnv, fetcher, getOwner: h.getOwner, log: () => {} });
  assert.equal(fetcher.calls.some(c => c.url.includes('/api/chat') || c.url.includes('dua_notifications')), false);
});
