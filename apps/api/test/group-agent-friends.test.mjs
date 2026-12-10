import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv } from './files-helpers.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER = { id: '11111111-2222-4333-8444-555555555555', email: 'owner@example.com', name: 'Fareed' };
const FRIEND = { id: '22222222-2222-4333-8444-555555555555', email: 'friend@example.com', name: 'Ali' };
const OTHER_FRIEND = { id: '44444444-2222-4333-8444-555555555555', email: 'second@example.com', name: 'Zara' };
const STRANGER = { id: '33333333-2222-4333-8444-555555555555', email: 'stranger@example.com', name: 'Outsider' };
const GROUP = 'aaaaaaaa-0000-4000-8000-000000000001';
const DM = 'aaaaaaaa-0000-4000-8000-000000000002';
const TOKENS = { 'owner-token': OWNER, 'friend-token': FRIEND, 'second-token': OTHER_FRIEND, 'stranger-token': STRANGER };

function world() {
  const conversations = [
    { id: GROUP, owner_id: OWNER.id, kind: 'chat', title: 'Study Group', agent_id: 'dua-ai' },
    { id: DM, owner_id: OWNER.id, kind: 'dm', title: 'Direct message', dm_user_a: OWNER.id, dm_user_b: FRIEND.id, agent_id: 'dua-ai' },
  ];
  const groupMembers = [
    { conversation_id: GROUP, user_id: FRIEND.id },
    { conversation_id: DM, user_id: FRIEND.id },
  ];
  const conversationAgents = [
    { conversation_id: GROUP, owner_id: OWNER.id, agent_id: 'group-tutor' },
  ];
  const customAgents = [
    { id: 'group-tutor', owner_id: OWNER.id, name: 'Group Tutor', mode: 'auto', system_prompt: 'GROUP_TUTOR_PROMPT' },
    { id: 'private-owner-agent', owner_id: OWNER.id, name: 'Private Agent', mode: 'auto', system_prompt: 'TOP_SECRET_OWNER_PROMPT' },
    { id: 'team-coach', owner_id: OWNER.id, name: 'Team Coach', mode: 'auto', system_prompt: 'TEAM_COACH_PROMPT', kind: 'team' },
  ];
  const memories = [
    { memory_id: 'm1', owner_id: OWNER.id, title: 'Secret', summary: 'OWNER_PRIVATE_MEMORY', category: 'personal', scope: 'global', updated_at_ms: 10 },
    { memory_id: 'm2', owner_id: FRIEND.id, title: 'FriendSecret', summary: 'FRIEND_PRIVATE_MEMORY', category: 'personal', scope: 'global', updated_at_ms: 10 },
  ];
  const messages = [];
  const notifications = [];
  const quotaCalls = [];
  const geminiBodies = [];
  const eq = (q, k) => q.get(k)?.replace(/^eq\./, '');
  const isMember = (cid, uid) => groupMembers.some(m => m.conversation_id === cid && m.user_id === uid);
  const visible = (c, uid) => c.owner_id === uid || isMember(c.id, uid);

  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const bearer = headers.get('authorization')?.slice(7);
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.hostname === 'generativelanguage.googleapis.com') {
      geminiBodies.push(body);
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'Tutor reply for the group.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 6 },
      });
    }
    if (url.pathname === '/auth/v1/user') {
      const account = TOKENS[bearer];
      return account
        ? Response.json({ id: account.id, email: account.email, email_confirmed_at: '2026-12-01T00:00:00Z', user_metadata: { full_name: account.name } })
        : Response.json({ msg: 'bad jwt' }, { status: 401 });
    }
    const table = url.pathname.replace('/rest/v1/', '');
    const q = url.searchParams;
    const service = bearer === SERVICE;
    const me = service ? null : TOKENS[bearer]?.id;

    if (table === 'rpc/dua_consume_daily_request') {
      assert.ok(service);
      quotaCalls.push(body);
      return Response.json({ allowed: true, used: quotaCalls.length, resetAt: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (table === 'dua_members') {
      assert.ok(service);
      return Response.json([{ user_id: FRIEND.id }, { user_id: OTHER_FRIEND.id }].filter(r => !q.has('user_id') || r.user_id === eq(q, 'user_id')));
    }
    if (table === 'dua_conversations') {
      let rows = conversations.filter(c => visible(c, me));
      if (q.has('id')) rows = rows.filter(c => c.id === eq(q, 'id'));
      return Response.json(rows);
    }
    if (table === 'dua_conversation_members') {
      let rows = groupMembers.filter(m => isMember(m.conversation_id, me) || conversations.some(c => c.id === m.conversation_id && c.owner_id === me));
      if (q.has('conversation_id')) rows = rows.filter(m => m.conversation_id === eq(q, 'conversation_id'));
      return Response.json(rows);
    }
    if (table === 'dua_conversation_agents') {
      const ownerFilter = service ? eq(q, 'owner_id') : me;
      return Response.json(conversationAgents.filter(r => r.conversation_id === eq(q, 'conversation_id') && r.owner_id === ownerFilter));
    }
    if (table === 'dua_agents') {
      const ownerFilter = service ? eq(q, 'owner_id') : me;
      return Response.json(customAgents.filter(a => a.owner_id === ownerFilter && (!q.has('kind') || (a.kind || 'personal') === eq(q, 'kind'))));
    }
    if (table === 'dua_memories') {
      return Response.json(memories.filter(m => m.owner_id === me));
    }
    if (table === 'dua_messages' && method === 'POST') {
      const conv = conversations.find(c => c.id === body.conversation_id);
      if (body.role === 'user') {
        // Enforces dua_messages_insert_member RLS: caller's token, role=user, member of conversation.
        assert.equal(service, false, 'user turn must save with caller token via RLS');
        if (!conv || conv.owner_id !== body.owner_id || (!isMember(conv.id, me) && conv.owner_id !== me)) {
          return Response.json({ message: 'rls' }, { status: 403 });
        }
      } else if (!service && conv?.owner_id !== me) {
        return Response.json({ message: 'rls' }, { status: 403 });
      }
      const row = { id: crypto.randomUUID(), created_at: '2026-12-06T00:00:00Z', ...body };
      messages.push(row);
      return Response.json([row], { status: 201 });
    }
    if (table === 'dua_notifications' && method === 'POST') {
      assert.ok(service);
      notifications.push(...body);
      return Response.json(body, { status: 201 });
    }
    throw new Error(`Unexpected fetch ${method} ${url.href}`);
  };
  return { fetcher, messages, notifications, quotaCalls, geminiBodies, groupMembers };
}

const chat = (db, token, body, extraEnv = {}) => handleService(
  new Request('https://dua.test/api/chat', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'Dua', stream: false, ...body }),
  }),
  { env: { ...filesEnv, DUA_FRIEND_EMAILS: '', DISABLE_MEMORY_EXTRACTION: '1', DISABLE_ARTIFACT_AUTOSAVE: '1', ...extraEnv }, fetcher: db.fetcher },
);

// Dua AI is 100% owner-only: a group member (friend or invited member) can read and post group messages
// (conversations.mjs, unchanged), but any AI request from them is 403 before the quota, the model or a write.
const AI_ASKS = [
  { conversation_id: GROUP, messages: [{ role: 'user', text: '@GroupTutor explain this please' }] },
  { conversation_id: GROUP, agent_id: 'team-coach', messages: [{ role: 'user', text: 'hi' }] },
  { conversation_id: GROUP, agent_id: 'private-owner-agent', messages: [{ role: 'user', text: 'Run private agent' }] },
  { conversation_id: DM, messages: [{ role: 'user', text: 'hi' }] },
  { messages: [{ role: 'user', text: 'plain chat' }] },
];

test('group AI is owner-only: friends, other members and strangers get 403 with no quota, model call or write', async () => {
  const db = world();
  for (const token of ['friend-token', 'second-token', 'stranger-token']) {
    for (const body of AI_ASKS) {
      const res = await chat(db, token, body, { DUA_AI_OWNER_USER_ID: OWNER.id, DUA_DAILY_REQUEST_LIMIT: '50' });
      assert.equal(res.status, 403, `${token} ${JSON.stringify(body)}`);
      assert.equal(res.headers.get('Cache-Control'), 'no-store');
    }
  }
  assert.deepEqual([db.quotaCalls, db.geminiBodies, db.messages, db.notifications], [[], [], [], []]);
});

test('Phase 5 (owner): the owner @mentions the assigned group agent; owner quota pays, group gets the reply, private memories/agents never leak', async () => {
  const db = world();
  const res = await chat(db, 'owner-token', {
    conversation_id: GROUP,
    messages: [{ role: 'user', text: '@GroupTutor explain this please' }],
  }, { DUA_DAILY_REQUEST_LIMIT: '50' });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.text, 'Tutor reply for the group.');

  assert.deepEqual(db.quotaCalls, [{ account_id: OWNER.id, daily_limit: 50 }]);
  assert.equal(db.messages.length, 2);
  // The owner's own turn carries no sender_id (clients show it as the owner; API_CONTRACT.md, Shared groups).
  assert.deepEqual([db.messages[0].role, db.messages[0].owner_id, db.messages[0].sender_id], ['user', OWNER.id, undefined]);
  assert.deepEqual([db.messages[1].role, db.messages[1].owner_id, db.messages[1].agent_id], ['assistant', OWNER.id, 'group-tutor']);

  // A friend's memories and agents never reach the owner's request; the @mentioned group agent answers.
  const promptText = JSON.stringify(db.geminiBodies[0]);
  assert.match(promptText, /GROUP_TUTOR_PROMPT/);
  assert.doesNotMatch(promptText, /FRIEND_PRIVATE_MEMORY|TOP_SECRET_OWNER_PROMPT/);
});

test('DMs stay 409 for AI even for the owner', async () => {
  const db = world();
  assert.equal((await chat(db, 'owner-token', { conversation_id: DM, messages: [{ role: 'user', text: 'hi' }] })).status, 409);
  assert.deepEqual([db.geminiBodies, db.messages], [[], []]);
});

test('team agents (A3, owner): the owner @mentions an unassigned team agent; other private agents stay out', async () => {
  const db = world();
  const teamEnv = { DUA_AI_OWNER_USER_ID: OWNER.id };
  const res = await chat(db, 'owner-token', {
    conversation_id: GROUP,
    messages: [{ role: 'user', text: '@TeamCoach plan our week' }],
  }, teamEnv);
  assert.equal(res.status, 200);
  assert.equal(db.messages.at(-1).agent_id, 'team-coach');
  const promptText = JSON.stringify(db.geminiBodies.at(-1));
  assert.match(promptText, /TEAM_COACH_PROMPT/);
  assert.doesNotMatch(promptText, /TOP_SECRET_OWNER_PROMPT|FRIEND_PRIVATE_MEMORY/);

  const byId = await chat(db, 'owner-token', { conversation_id: GROUP, agent_id: 'team-coach', messages: [{ role: 'user', text: 'hi' }] }, teamEnv);
  assert.equal(byId.status, 200);
});
