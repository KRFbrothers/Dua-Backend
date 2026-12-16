import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { mentionsDisabled } from '../src/core/kill-switches.mjs';
import { filesEnv as env, router, SUPA, UID } from './files-helpers.mjs';
import { readEvents, sseResponse, sse } from './helpers.mjs';

const CONV = '55555555-5555-4555-8555-555555555555';
const agents = [1, 2, 3, 4].map(number => ({
  id: `agent-${number}`,
  owner_id: UID,
  name: `Agent ${number}`,
  mode: 'auto',
  system_prompt: `Unique prompt for agent ${number}.`,
}));
const fourMentions = [{ role: 'user', text: agents.map(agent => `@${agent.id}`).join(' ') }];

function world({ candidateAgents = agents, conversationAgentId = 'dua-ai' } = {}) {
  const messages = [];
  const rows = {
    dua_conversations: [{ id: CONV, owner_id: UID, agent_id: conversationAgentId, kind: 'chat', title: 'Dua AI' }],
    dua_agents: candidateAgents,
  };
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), () => sseResponse([
      sse({ candidates: [{ content: { parts: [{ text: 'Looks fine' }] } }] }),
      sse({ usageMetadata: { totalTokenCount: 9 } }),
    ])],
    [url => url.includes(':generateContent'), () => Response.json({
      candidates: [{ content: { parts: [{ text: 'Looks fine' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
    })],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_messages`), (url, init) => {
      if ((init.method || 'GET') !== 'POST') return Response.json([]);
      const row = { id: crypto.randomUUID(), created_at: '2026-12-16T00:00:00Z', ...JSON.parse(init.body) };
      messages.push(row);
      return Response.json([row], { status: 201 });
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/`), url => {
      const table = new URL(url).pathname.split('/').pop();
      return Response.json(rows[table] || []);
    }],
  ]);
  return { fetcher, messages };
}

const chat = (fetcher, messages, { stream = true, envOverrides = {} } = {}) => handleService(new Request('https://dua.test/api/chat', {
  method: 'POST',
  headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'Dua', stream, conversation_id: CONV, messages }),
}), {
  env: { ...env, DUA_TEAM_RUN: '0', DISABLE_MEMORY_EXTRACTION: '1', DISABLE_ARTIFACT_AUTOSAVE: '1', ...envOverrides },
  fetcher,
});

const providerCalls = (fetcher, endpoint) => fetcher.calls.filter(call => call.url.includes(endpoint));
const promptedAgentNumbers = calls => calls.flatMap(call => {
  const body = JSON.stringify(call.json);
  const match = body.match(/Unique prompt for agent (\d)\./);
  return match ? Number(match[1]) : [];
});

test('four @mentions stream model calls and events only for the first three agents', async () => {
  const db = world();
  const response = await chat(db.fetcher, fourMentions);
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  const calls = providerCalls(db.fetcher, ':streamGenerateContent');

  assert.equal(calls.length, 3);
  assert.deepEqual(promptedAgentNumbers(calls).sort(), [1, 2, 3]);
  const completed = events.filter(event => event.type === 'agent_done').map(event => event.agentId).sort();
  assert.deepEqual(completed, ['agent-1', 'agent-2', 'agent-3']);
  assert.equal(events.some(event => event.agentId === 'agent-4'), false);
});

test('four @mentions return non-streaming replies only for the first three agents', async () => {
  const db = world();
  const response = await chat(db.fetcher, fourMentions, { stream: false });
  assert.equal(response.status, 200);
  const body = await response.json();
  const calls = providerCalls(db.fetcher, ':generateContent');

  assert.equal(calls.length, 3);
  assert.deepEqual(promptedAgentNumbers(calls).sort(), [1, 2, 3]);
  assert.deepEqual(body.replies.map(reply => reply.agentId).sort(), ['agent-1', 'agent-2', 'agent-3']);
});

test('DUA_DISABLE_MENTIONS=1 ignores mentions and uses the conversation agent', async () => {
  const conversationAgent = { ...agents[0], id: 'conversation-agent', name: 'Conversation Agent' };
  const mentionedAgent = { ...agents[1], id: 'mentioned-agent', name: 'Mentioned Agent' };
  const db = world({ candidateAgents: [conversationAgent, mentionedAgent], conversationAgentId: conversationAgent.id });
  const response = await chat(db.fetcher, [{ role: 'user', text: '@mentioned-agent please help' }], {
    envOverrides: { DUA_DISABLE_MENTIONS: '1' },
  });
  assert.equal(response.status, 200);
  const events = await readEvents(response);

  assert.equal(providerCalls(db.fetcher, ':streamGenerateContent').length, 1);
  assert.equal(events.some(event => event.type === 'agent_done'), false);
  assert.equal(events.some(event => event.agentName === 'Mentioned Agent'), false);
  assert.equal(db.messages.at(-1).agent_id, conversationAgent.id);
});

test('DUA_DISABLE_MENTIONS is enabled only by the exact value 1', () => {
  assert.equal(mentionsDisabled({}), false);
  assert.equal(mentionsDisabled({ DUA_DISABLE_MENTIONS: '1' }), true);
  for (const value of ['true', ' 1', '1 ', '0', '']) {
    assert.equal(mentionsDisabled({ DUA_DISABLE_MENTIONS: value }), false, value);
  }
});