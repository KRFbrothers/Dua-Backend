import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv as env, router, SUPA, UID } from './files-helpers.mjs';
import { readEvents, sseResponse, sse } from './helpers.mjs';

// #3 (Dua AI brings agents into the chat): an @mention inside a Dua AI conversation goes through
// POST /api/chat, and the reply is tagged with the agent that answered. Own file so its requests
// do not spend another file's per-minute chat limit.
const CONV = '44444444-4444-4444-8444-444444444444';

function world(agents = []) {
  const messages = [];
  const geminiBodies = [];
  const rows = {
    dua_conversations: [{ id: CONV, owner_id: UID, agent_id: 'dua-ai', kind: 'chat', title: 'Dua AI' }],
    dua_agents: agents,
  };
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), (url, init) => {
      geminiBodies.push(JSON.parse(init.body));
      return sseResponse([
        sse({ candidates: [{ content: { parts: [{ text: 'Looks fine' }] } }] }),
        sse({ usageMetadata: { totalTokenCount: 9 } }),
      ]);
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_messages`), (url, init) => {
      if ((init.method || 'GET') !== 'POST') return Response.json([]);
      const row = { id: crypto.randomUUID(), created_at: '2026-12-07T00:00:00Z', ...JSON.parse(init.body) };
      messages.push(row);
      return Response.json([row], { status: 201 });
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/`), url => {
      const table = new URL(url).pathname.split('/').pop();
      return Response.json(rows[table] || []);
    }],
  ]);
  return { fetcher, messages, geminiBodies };
}

const chat = (fetcher, messages, extraHeaders = {}) => handleService(new Request('https://dua.test/api/chat', {
  method: 'POST',
  headers: { authorization: 'Bearer user-token', 'content-type': 'application/json', ...extraHeaders },
  body: JSON.stringify({ model: 'Dua', stream: true, conversation_id: CONV, messages }),
}), { env: { ...env, DISABLE_MEMORY_EXTRACTION: '1', DISABLE_ARTIFACT_AUTOSAVE: '1' }, fetcher });

test('a single @mention in a Dua AI chat streams that agent reply tagged with its name', async () => {
  const db = world([{ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: 'You review code.' }]);
  const response = await chat(db.fetcher, [
    { role: 'user', text: 'Ek plan do' }, { role: 'model', text: 'Dua AI plan' },
    { role: 'user', text: '@CodeHelper is plan ko review karo' },
  ]);
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  const texts = events.filter(e => e.type === 'text');
  assert.ok(texts.length >= 1);
  assert.ok(texts.every(e => e.agentId === 'code-helper' && e.agentName === 'Code Helper'));
  const agentDoneAt = events.findIndex(e => e.type === 'agent_done' && e.agentId === 'code-helper');
  const doneAt = events.findIndex(e => e.type === 'done');
  assert.ok(agentDoneAt >= 0 && agentDoneAt < doneAt, 'agent_done comes before done');
  // The agent answers with its own prompt and sees what Dua AI said earlier in the chat.
  assert.match(JSON.stringify(db.geminiBodies.at(-1)), /You review code\./);
  assert.match(JSON.stringify(db.geminiBodies.at(-1)), /Dua AI plan/);
  assert.equal(db.messages.at(-1).agent_id, 'code-helper');
});

test('a Dua AI chat turn without a mention stays untagged', async () => {
  const db = world();
  const response = await chat(db.fetcher, [{ role: 'user', text: 'hello' }]);
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  const texts = events.filter(e => e.type === 'text');
  assert.ok(texts.length >= 1);
  assert.ok(texts.every(e => !('agentName' in e)));
  assert.equal(events.some(e => e.type === 'agent_done'), false);
  assert.equal(db.messages.at(-1).agent_id, 'dua-ai');
});

const NATIVE = { 'x-dua-native': '1' };
const answeredBy = events => events.filter(e => e.type === 'answered_by');

test('answered_by: a plain Dua reply is normal, sent just before done, and only to the native app', async () => {
  const db = world();
  const events = await readEvents(await chat(db.fetcher, [{ role: 'user', text: 'hello' }], NATIVE));
  assert.deepEqual(answeredBy(events), [{ type: 'answered_by', kind: 'normal' }]);
  assert.deepEqual(events.slice(-2).map(e => e.type), ['answered_by', 'done']);
  const web = await readEvents(await chat(world().fetcher, [{ role: 'user', text: 'hello' }]));
  assert.deepEqual(answeredBy(web), []);
});

test('answered_by: an @mentioned own agent is agent, tagged with its id; one without instructions is normal', async () => {
  const agent = system_prompt => world([{ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt }]);
  const turn = [{ role: 'user', text: '@CodeHelper review karo' }];
  const label = kind => [{ type: 'answered_by', kind, agentId: 'code-helper', agentName: 'Code Helper' }];
  assert.deepEqual(answeredBy(await readEvents(await chat(agent('You review code.').fetcher, turn, NATIVE))), label('agent'));
  assert.deepEqual(answeredBy(await readEvents(await chat(agent('').fetcher, turn, NATIVE))), label('normal'));
});

test('answered_by: two @mentioned agents each get their own label', async () => {
  const db = world(['writer', 'coder'].map(id => ({ id, owner_id: UID, name: id, mode: 'auto', system_prompt: `You are ${id}.` })));
  const events = await readEvents(await chat(db.fetcher, [{ role: 'user', text: '@writer @coder dono batao' }], NATIVE));
  assert.deepEqual(answeredBy(events).map(e => [e.kind, e.agentId]).sort(), [['agent', 'coder'], ['agent', 'writer']]);
});
