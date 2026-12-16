// Agent teams (migration 202612090001): templates are a shared read-only list; POST /api/teams makes a
// group with catalog agents in one call, and leaves nothing half made when a later step fails. People in
// teams were removed with the friends part (2026-12-15): a non-empty memberIds is 400. A fake Supabase
// applies the same row rules as the policies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { parseTeamRequest } from '../src/core/teams.mjs';
import { filesEnv } from './files-helpers.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER = { id: '11111111-2222-4333-8444-555555555555', email: 'owner@example.com' };
const FRIEND = { id: '22222222-2222-4333-8444-555555555555', email: 'friend@example.com' };
const STRANGER = { id: '33333333-2222-4333-8444-555555555555', email: 'stranger@example.com' };
const env = { ...filesEnv, DUA_FRIEND_EMAILS: '' };
const TOKENS = { 'owner-token': OWNER, 'friend-token': FRIEND, 'stranger-token': STRANGER };

const CATALOG = [
  { slug: 'launch-planner', name: 'Launch Planner', description: 'Plans launches.', category: 'marketing', mode: 'auto', version: '1.0.0', system_prompt: 'Plan.' },
  { slug: 'post-writer', name: 'Post Writer', description: 'Writes posts.', category: 'content', mode: 'auto', version: '1.0.0', system_prompt: 'Write.' },
  { slug: 'ui-critic', name: 'UI Critic', description: 'Critiques UI.', category: 'design', mode: 'reasoning', version: '1.0.0', system_prompt: 'Critique.' },
];
const TEMPLATES = [
  { slug: 'launch-crew', name: 'Launch crew', description: 'Launch a feature.', category: 'marketing', tags: ['launch'], agent_slugs: ['launch-planner', 'post-writer', 'ui-critic'], sort_order: 10 },
  { slug: 'broken-team', name: 'Broken team', description: 'Has a removed agent.', category: 'productivity', tags: [], agent_slugs: ['launch-planner', 'gone-agent'], sort_order: 20 },
];

function supabase({ failAgents = false, failAssign = false, failUndo = false } = {}) {
  const agents = [];
  const conversations = [];
  const assigned = [];
  const calls = [];
  const json = (value, status = 200) => Response.json(value, { status });
  const eq = (query, name) => query.get(name)?.replace(/^eq\./, '');
  const inList = (query, name) => /^in\.\((.*)\)$/.exec(query.get(name) || '')?.[1].split(',').map(decodeURIComponent);
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const bearer = new Headers(init.headers).get('authorization')?.slice(7);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname, method, bearer, body });
    if (url.pathname === '/auth/v1/user') return TOKENS[bearer] ? json({ ...TOKENS[bearer], email_confirmed_at: '2026-12-01T00:00:00Z' }) : json({ msg: 'bad jwt' }, 401);
    if (url.pathname === '/auth/v1/admin/users') {
      assert.equal(bearer, SERVICE);
      return json({ users: url.searchParams.get('page') === '1' ? Object.values(TOKENS) : [] });
    }
    const table = url.pathname.replace('/rest/v1/', '');
    const q = url.searchParams;
    const service = bearer === SERVICE;
    const me = service ? null : TOKENS[bearer]?.id;
    if (table === 'dua_team_templates') {
      assert.ok(me && !service, 'templates are read with the caller token');
      let rows = TEMPLATES;
      if (q.has('slug')) rows = rows.filter(row => row.slug === eq(q, 'slug'));
      if (q.has('category')) rows = rows.filter(row => row.category === eq(q, 'category'));
      return json(rows);
    }
    if (table === 'dua_agent_catalog') {
      assert.ok(me && !service);
      const slugs = inList(q, 'slug');
      return json(CATALOG.filter(row => !slugs || slugs.includes(row.slug)));
    }
    if (table === 'dua_agents') {
      assert.equal(method, 'POST');
      if (failAgents) return json({ message: 'down' }, 500);
      const rows = body.map(row => {
        if (row.owner_id !== me) throw new Error('agent row for another owner');
        const index = agents.findIndex(a => a.id === row.id && a.owner_id === row.owner_id);
        if (index >= 0) agents[index] = { ...agents[index], ...row }; else agents.push(row);
        return { id: row.id, name: row.name };
      });
      return json(rows, 201);
    }
    if (table === 'dua_conversations') {
      if (method === 'POST') {
        if (body.owner_id !== me) return json({ message: 'rls' }, 403);
        const row = { id: crypto.randomUUID(), pinned: false, last_message_preview: '', last_message_at: '2026-12-02T00:00:00Z', created_at: '2026-12-02T00:00:00Z', ...body };
        conversations.push(row);
        return json([row], 201);
      }
      if (method === 'DELETE') {
        if (failUndo) return json({ message: 'down' }, 503);
        const doomed = conversations.filter(row => row.id === eq(q, 'id') && row.owner_id === me && eq(q, 'owner_id') === me);
        for (const row of doomed) {
          conversations.splice(conversations.indexOf(row), 1);
          for (let i = assigned.length - 1; i >= 0; i--) if (assigned[i].conversation_id === row.id) assigned.splice(i, 1);
        }
        return json([]);
      }
    }
    if (table === 'dua_conversation_agents') {
      if (failAssign) return json({ message: 'down' }, 500);
      const rows = body.map(row => {
        const conversation = conversations.find(c => c.id === row.conversation_id);
        if (!conversation || conversation.owner_id !== me || row.owner_id !== me) throw new Error('rls');
        assigned.push(row);
        return { agent_id: row.agent_id };
      });
      return json(rows, 201);
    }
    throw new Error('Unexpected ' + method + ' ' + url.href);
  };
  return { fetcher, agents, conversations, assigned, calls };
}

function call(method, path, body, token = 'owner-token') {
  return new Request('https://dua.test' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

test('GET /api/teams/templates lists templates with agent names, and marks a removed agent unavailable', async () => {
  const db = supabase();
  const response = await handleService(call('GET', '/api/teams/templates'), { env, fetcher: db.fetcher });
  assert.equal(response.status, 200);
  const { templates, categories } = await response.json();
  assert.ok(categories.includes('marketing'));
  assert.deepEqual(templates[0], {
    slug: 'launch-crew', name: 'Launch crew', description: 'Launch a feature.', category: 'marketing', tags: ['launch'],
    agents: [
      { slug: 'launch-planner', name: 'Launch Planner', available: true },
      { slug: 'post-writer', name: 'Post Writer', available: true },
      { slug: 'ui-critic', name: 'UI Critic', available: true },
    ],
  });
  assert.deepEqual(templates[1].agents[1], { slug: 'gone-agent', name: 'gone-agent', available: false });
});

test('templates: a bad category is 400, a signed-out call 401, a stranger 403, a wrong method 405', async () => {
  const db = supabase();
  assert.equal((await handleService(call('GET', '/api/teams/templates?category=nope'), { env, fetcher: db.fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/teams/templates', undefined, null), { env, fetcher: db.fetcher })).status, 401);
  assert.equal((await handleService(call('GET', '/api/teams/templates', undefined, 'stranger-token'), { env, fetcher: db.fetcher })).status, 403);
  assert.equal((await handleService(call('POST', '/api/teams/templates', {}), { env, fetcher: db.fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/teams'), { env, fetcher: db.fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/teams/other'), { env, fetcher: db.fetcher })).status, 404);
});

test('POST /api/teams from a template installs the agents and makes the group', async () => {
  const db = supabase();
  const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew' }), { env, fetcher: db.fetcher });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.conversation.title, 'Launch crew');
  assert.equal(body.conversation.agentId, 'launch-planner');
  assert.equal(body.templateSlug, 'launch-crew');
  assert.deepEqual(body.agents.map(agent => agent.slug), ['launch-planner', 'post-writer', 'ui-critic']);
  assert.deepEqual(body.members, [], 'members stays in the response for old apps, always empty');

  assert.deepEqual(db.agents.map(agent => [agent.id, agent.owner_id, agent.system_prompt]), [
    ['launch-planner', OWNER.id, 'Plan.'], ['post-writer', OWNER.id, 'Write.'], ['ui-critic', OWNER.id, 'Critique.'],
  ]);
  const conversationId = db.conversations[0].id;
  assert.deepEqual(db.assigned.map(row => row.agent_id), ['launch-planner', 'post-writer', 'ui-critic']);
  assert.ok(db.assigned.every(row => row.conversation_id === conversationId && row.owner_id === OWNER.id));
  // Every write uses the owner's token; nothing uses the service key.
  const serviceWrites = db.calls.filter(c => c.bearer === SERVICE && c.method === 'POST').map(c => c.path);
  assert.deepEqual(serviceWrites, []);
});

test('POST /api/teams with memberIds is 400 and writes nothing; empty or null memberIds still works', async () => {
  for (const memberIds of [[FRIEND.id], [STRANGER.id, FRIEND.id]]) {
    const db = supabase();
    const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew', memberIds }), { env, fetcher: db.fetcher });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'Adding people to a team is no longer supported.');
    assert.equal(db.calls.some(c => c.method === 'POST'), false);
    assert.equal(db.conversations.length, 0);
  }
  for (const memberIds of [[], null, undefined]) {
    const db = supabase();
    const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew', ...(memberIds === undefined ? {} : { memberIds }) }), { env, fetcher: db.fetcher });
    assert.equal(response.status, 201, JSON.stringify(memberIds));
    assert.deepEqual((await response.json()).members, []);
    assert.equal(db.conversations.length, 1);
    assert.deepEqual(db.assigned.map(row => row.agent_id), ['launch-planner', 'post-writer', 'ui-critic']);
  }
});

test('POST /api/teams with own agents and a title, no members, never needs the service key', async () => {
  const db = supabase();
  const response = await handleService(call('POST', '/api/teams', { title: '  Weekend   build ', agentSlugs: ['ui-critic', 'post-writer'] }), { env: { ...env, SUPABASE_SERVICE_ROLE_KEY: '' }, fetcher: db.fetcher });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.conversation.title, 'Weekend build');
  assert.deepEqual(db.assigned.map(row => row.agent_id), ['ui-critic', 'post-writer']);
  assert.deepEqual(body.members, []);
  assert.equal(db.calls.some(c => c.bearer === SERVICE), false);
});

test('a former friend can no longer make a team: 403, nothing written', async () => {
  const db = supabase();
  const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew' }, 'friend-token'), { env: { ...env, DUA_FRIEND_EMAILS: FRIEND.email }, fetcher: db.fetcher });
  assert.equal(response.status, 403);
  assert.equal(db.calls.some(c => c.method === 'POST'), false);
  assert.equal(db.conversations.length, 0);
});

test('refusals happen before anything is written', async () => {
  const cases = [
    [{ templateSlug: 'missing' }, 404],
    [{ templateSlug: 'broken-team' }, 409],
    [{ templateSlug: 'launch-crew', memberIds: [STRANGER.id] }, 400],
    [{ title: 'x', agentSlugs: ['dua-ai'] }, 400],
    [{ title: 'x', agentSlugs: ['catalog'] }, 400],
    [{ title: 'x', agentSlugs: ['not-in-catalog'] }, 409],
  ];
  for (const [payload, status] of cases) {
    const db = supabase();
    const response = await handleService(call('POST', '/api/teams', payload), { env, fetcher: db.fetcher });
    assert.equal(response.status, status, JSON.stringify(payload));
    assert.equal(db.calls.some(c => c.method === 'POST'), false, 'nothing written for ' + JSON.stringify(payload));
  }
});

test('a failed agent assignment deletes the new group again', async () => {
  const db = supabase({ failAssign: true });
  const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew' }), { env, fetcher: db.fetcher });
  assert.equal(response.status, 502);
  assert.equal(db.conversations.length, 0);
  assert.equal(db.assigned.length, 0);
  const deletes = db.calls.filter(c => c.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].bearer, 'owner-token');
});

test('a failed install makes no group', async () => {
  const db = supabase({ failAgents: true });
  const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew' }), { env, fetcher: db.fetcher });
  assert.ok(response.status >= 500);
  assert.equal(db.conversations.length, 0);
});

test('parseTeamRequest refuses bad bodies', () => {
  const bad = [
    null, [], 'x', {}, { extra: 1, templateSlug: 'a' },
    { templateSlug: 'Bad Slug' }, { title: '' }, { title: 'x'.repeat(101), agentSlugs: ['a'] },
    { title: 'x' }, { agentSlugs: ['a'] },
    { title: 'x', agentSlugs: [] }, { title: 'x', agentSlugs: ['a', 'a'] },
    { title: 'x', agentSlugs: ['a'], memberIds: ['nope'] },
    { title: 'x', agentSlugs: ['a'], memberIds: [FRIEND.id, FRIEND.id.toUpperCase()] },
    { title: 'x', agentSlugs: ['a'], memberIds: [OWNER.id] },
    { title: 'x', agentSlugs: ['a'], memberIds: Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) },
    { title: 'x', agentSlugs: ['a'], memberIds: [FRIEND.id] },
    { title: 'x', agentSlugs: ['a'], memberIds: 'nope' },
  ];
  for (const data of bad) assert.ok(parseTeamRequest(data, OWNER.id).error, JSON.stringify(data));
  assert.deepEqual(parseTeamRequest({ templateSlug: 'launch-crew' }, OWNER.id).request,
    { templateSlug: 'launch-crew', title: null, agentSlugs: null });
  assert.deepEqual(parseTeamRequest({ templateSlug: 'launch-crew', memberIds: [] }, OWNER.id).request,
    { templateSlug: 'launch-crew', title: null, agentSlugs: null });
  // Owner decision 2026-12-07: no upper limit on agents in a team.
  const many = Array.from({ length: 12 }, (_, i) => `agent-${i}`);
  assert.deepEqual(parseTeamRequest({ title: 'x', agentSlugs: many }, OWNER.id).request.agentSlugs, many);
});

test('a failed undo is logged as a partial write, and the caller still gets the original error (audit H-4)', async () => {
  const db = supabase({ failAssign: true, failUndo: true });
  const errors = [];
  const original = console.error;
  console.error = message => errors.push(String(message));
  try {
    const response = await handleService(call('POST', '/api/teams', { templateSlug: 'launch-crew' }), { env, fetcher: db.fetcher });
    assert.equal(response.status, 502);
  } finally {
    console.error = original;
  }
  assert.equal(db.conversations.length, 1, 'the half-made group is left behind');
  assert.ok(errors.some(line => /\[dua-teams\] partial write: undo of group .* failed \(HTTP 503\)/.test(line)), errors.join('\n'));
});
