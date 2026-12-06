// Phase 2 shared groups (migration 202612020001): the owner of a conversation adds people from the
// friend circle; members read it and post 'user' messages; only the owner adds or removes others,
// a member may leave. A fake Supabase applies the same row rules as the migration's RLS policies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv, SUPA } from './files-helpers.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER = { id: '11111111-2222-4333-8444-555555555555', email: 'owner@example.com' };
const FRIEND = { id: '22222222-2222-4333-8444-555555555555', email: 'friend@example.com' };
const OTHER_FRIEND = { id: '44444444-2222-4333-8444-555555555555', email: 'second@example.com' };
const STRANGER = { id: '33333333-2222-4333-8444-555555555555', email: 'stranger@example.com' };
const GROUP = 'aaaaaaaa-0000-4000-8000-000000000001';
const env = { ...filesEnv, DUA_FRIEND_EMAILS: '' };
const TOKENS = { 'owner-token': OWNER, 'friend-token': FRIEND, 'second-token': OTHER_FRIEND, 'stranger-token': STRANGER };

function supabase() {
  const conversations = [];
  const messages = [];
  const groupMembers = [];
  const circle = [{ user_id: FRIEND.id }, { user_id: OTHER_FRIEND.id }];
  let clock = Date.parse('2026-12-02T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString();
  const calls = [];
  const isMember = (conversationId, userId) => groupMembers.some(m => m.conversation_id === conversationId && m.user_id === userId);
  const visible = (conversation, me) => conversation.owner_id === me || isMember(conversation.id, me);
  const json = (value, status = 200) => Response.json(value, { status });
  const eq = (query, name) => query.get(name)?.replace(/^eq\./, '');
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const bearer = headers.get('authorization')?.slice(7);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: url.href, method, bearer });
    if (url.pathname === '/auth/v1/user') return TOKENS[bearer] ? json({ ...TOKENS[bearer], email_confirmed_at: '2026-12-01T00:00:00Z' }) : json({ msg: 'bad jwt' }, 401);
    if (url.pathname === '/auth/v1/admin/users') {
      assert.equal(bearer, SERVICE);
      return json({ users: url.searchParams.get('page') === '1' ? Object.values(TOKENS) : [] });
    }
    const table = url.pathname.replace('/rest/v1/', '');
    const q = url.searchParams;
    const service = bearer === SERVICE;
    const me = service ? null : TOKENS[bearer]?.id;
    if (table === 'dua_members') {
      assert.ok(service, 'the circle is read with the service key');
      return json(circle.filter(row => !q.has('user_id') || row.user_id === eq(q, 'user_id')));
    }
    if (table === 'dua_conversations') {
      if (method === 'POST') {
        if (body.owner_id !== me) return json({ message: 'rls' }, 403);
        const row = { id: body.id || crypto.randomUUID(), agent_id: 'dua-ai', title: 'New chat', pinned: false, last_message_preview: '', last_message_at: stamp(), created_at: stamp(), ...body };
        conversations.push(row);
        return json([row], 201);
      }
      let rows = conversations.filter(row => visible(row, me));
      if (q.has('id')) rows = rows.filter(row => row.id === eq(q, 'id'));
      if (q.has('owner_id')) rows = rows.filter(row => row.owner_id === eq(q, 'owner_id'));
      if (q.has('or')) {
        const match = /^\(owner_id\.eq\.([0-9a-f-]{36}),id\.in\.\(([0-9a-f,-]+)\)\)$/.exec(q.get('or'));
        assert.ok(match, 'unexpected or filter ' + q.get('or'));
        const ids = match[2].split(',');
        rows = rows.filter(row => row.owner_id === match[1] || ids.includes(row.id));
      }
      if (method === 'PATCH' || method === 'DELETE') {
        rows = rows.filter(row => row.owner_id === me); // update/delete policies: owner only
        if (method === 'PATCH') rows.forEach(row => Object.assign(row, body));
        else rows.forEach(row => conversations.splice(conversations.indexOf(row), 1));
      }
      return json(rows);
    }
    if (table === 'dua_messages') {
      if (method === 'POST') {
        const conversation = conversations.find(row => row.id === body.conversation_id);
        const ownInsert = body.owner_id === me;
        const memberInsert = body.role === 'user' && body.sender_id === me && isMember(body.conversation_id, me);
        if (!conversation || conversation.owner_id !== body.owner_id || !(ownInsert || memberInsert)) return json({ message: 'rls' }, 403);
        const row = { id: crypto.randomUUID(), agent_id: null, model: null, token_count: null, usage: null, created_at: stamp(), sender_id: me, ...body };
        messages.push(row);
        conversation.last_message_preview = row.content.slice(0, 200);
        return json([row], 201);
      }
      const rows = messages.filter(row => {
        const conversation = conversations.find(c => c.id === row.conversation_id);
        return conversation && visible(conversation, me) && row.conversation_id === eq(q, 'conversation_id') && row.owner_id === eq(q, 'owner_id');
      });
      return json(rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1)));
    }
    if (table === 'dua_conversation_members') {
      if (!service) {
        assert.equal(method, 'GET', 'a token can only read memberships');
        let rows = groupMembers.filter(row => isMember(row.conversation_id, me) || conversations.some(c => c.id === row.conversation_id && c.owner_id === me));
        if (q.has('conversation_id')) rows = rows.filter(row => row.conversation_id === eq(q, 'conversation_id'));
        if (q.has('user_id')) rows = rows.filter(row => row.user_id === eq(q, 'user_id'));
        return json(rows);
      }
      if (method === 'POST') {
        if (!groupMembers.some(row => row.conversation_id === body.conversation_id && row.user_id === body.user_id)) {
          groupMembers.push({ ...body, added_at: stamp() });
        }
        return json([groupMembers.at(-1)], 201);
      }
      const matches = row => (!q.has('conversation_id') || row.conversation_id === eq(q, 'conversation_id')) && (!q.has('user_id') || row.user_id === eq(q, 'user_id'));
      if (method === 'DELETE') {
        const removed = groupMembers.filter(matches);
        removed.forEach(row => groupMembers.splice(groupMembers.indexOf(row), 1));
        return json(removed);
      }
      return json(groupMembers.filter(matches));
    }
    throw Error('Unexpected fetch ' + url.href);
  };
  return { fetcher, conversations, messages, groupMembers, calls };
}

const api = (db, token, method, path, body) => handleService(new Request('https://dua.test' + path, {
  method, headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}), { env, fetcher: db.fetcher });

async function groupWithFriend() {
  const db = supabase();
  assert.equal((await api(db, 'owner-token', 'POST', '/api/conversations', { id: GROUP, title: 'Weekend plan' })).status, 201);
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/messages`, { content: 'Who is free on Sunday?' })).status, 201);
  const added = await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: FRIEND.id });
  assert.equal(added.status, 201);
  return db;
}

test('the owner adds a friend; the friend sees the group, reads it and posts as themselves', async () => {
  const db = await groupWithFriend();

  const list = await (await api(db, 'friend-token', 'GET', '/api/conversations')).json();
  assert.deepEqual(list.conversations.map(c => [c.id, c.title, c.mine, c.ownerId]), [[GROUP, 'Weekend plan', false, OWNER.id]]);

  const posted = await api(db, 'friend-token', 'POST', `/api/conversations/${GROUP}/messages`, { content: '  Me! ' });
  assert.equal(posted.status, 201);
  const { message } = await posted.json();
  assert.equal(message.content, 'Me!');
  assert.equal(message.senderId, FRIEND.id);
  assert.equal(message.role, 'user');

  const read = await (await api(db, 'owner-token', 'GET', `/api/conversations/${GROUP}/messages`)).json();
  assert.deepEqual(read.messages.map(m => [m.content, m.senderId]), [['Who is free on Sunday?', OWNER.id], ['Me!', FRIEND.id]]);
  const members = await (await api(db, 'friend-token', 'GET', `/api/conversations/${GROUP}/members`)).json();
  assert.deepEqual(members, { ownerId: OWNER.id, members: [{ userId: FRIEND.id, addedAt: db.groupMembers[0].added_at }] });

  const ownList = await (await api(db, 'owner-token', 'GET', '/api/conversations')).json();
  assert.equal(ownList.conversations[0].mine, true);
});

test('only circle members can be added, and only by the group owner', async () => {
  const db = await groupWithFriend();
  const stranger = await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: STRANGER.id });
  assert.equal(stranger.status, 403);
  assert.match((await stranger.json()).error, /friend circle/);
  const byFriend = await api(db, 'friend-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: OTHER_FRIEND.id });
  assert.equal(byFriend.status, 403);
  for (const userId of ['nope', OWNER.id]) {
    assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId })).status, 400, userId);
  }
  assert.deepEqual(db.groupMembers.map(m => m.user_id), [FRIEND.id]);
  assert.ok(db.calls.filter(call => call.url.includes('dua_conversation_members') && call.method !== 'GET').every(call => call.bearer === SERVICE),
    'membership writes use the service key only');
});

test('a stranger or a friend outside the group sees nothing and cannot post', async () => {
  const db = await groupWithFriend();
  for (const token of ['stranger-token', 'second-token']) {
    const expected = token === 'stranger-token' ? 403 : 404; // a stranger is not in the circle at all
    assert.equal((await api(db, token, 'GET', `/api/conversations/${GROUP}/messages`)).status, expected, token);
    assert.equal((await api(db, token, 'POST', `/api/conversations/${GROUP}/messages`, { content: 'hi' })).status, expected, token);
    assert.equal((await api(db, token, 'GET', `/api/conversations/${GROUP}/members`)).status, expected, token);
  }
  const outsider = await (await api(db, 'second-token', 'GET', '/api/conversations')).json();
  assert.deepEqual(outsider.conversations, []);
  assert.equal(db.messages.length, 1);
});

test('a member cannot pin, delete, remove others or add agents; they can leave', async () => {
  const db = await groupWithFriend();
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: OTHER_FRIEND.id })).status, 201);
  assert.equal((await api(db, 'friend-token', 'PUT', `/api/conversations/${GROUP}/pin`, { pinned: true })).status, 404);
  assert.equal((await api(db, 'friend-token', 'DELETE', `/api/conversations/${GROUP}`)).status, 404);
  assert.equal((await api(db, 'friend-token', 'DELETE', `/api/conversations/${GROUP}/members/${OTHER_FRIEND.id}`)).status, 403);
  assert.equal((await api(db, 'friend-token', 'POST', `/api/conversations/${GROUP}/agents`, { agentId: 'dua-ai' })).status, 404);
  assert.equal(db.conversations.length, 1);
  assert.equal(db.conversations[0].pinned, false);

  assert.equal((await api(db, 'friend-token', 'DELETE', `/api/conversations/${GROUP}/members/${FRIEND.id}`)).status, 204);
  assert.equal((await api(db, 'friend-token', 'GET', `/api/conversations/${GROUP}/messages`)).status, 404);
  assert.equal((await api(db, 'owner-token', 'DELETE', `/api/conversations/${GROUP}/members/${OTHER_FRIEND.id}`)).status, 204);
  assert.equal((await api(db, 'owner-token', 'DELETE', `/api/conversations/${GROUP}/members/${OTHER_FRIEND.id}`)).status, 404);
  assert.deepEqual(db.groupMembers, []);
});

test('group messages are 1 to 4000 characters and nothing else', async () => {
  const db = await groupWithFriend();
  for (const body of [{ content: '' }, { content: '   ' }, { content: 'x'.repeat(4001) }, { content: 'hi', role: 'assistant' }, { content: 'hi', senderId: OWNER.id }, { text: 'hi' }]) {
    assert.equal((await api(db, 'friend-token', 'POST', `/api/conversations/${GROUP}/messages`, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(db.messages.length, 1);
});

test('a group holds 20 people, the owner included', async () => {
  const db = await groupWithFriend(); // the owner plus FRIEND
  const filler = n => ({ conversation_id: GROUP, user_id: `99999999-0000-4000-8000-${String(n).padStart(12, '0')}`, added_at: '2026-12-02T00:00:00Z' });
  for (let n = 1; n <= 18; n += 1) db.groupMembers.push(filler(n)); // 19 members + owner = 20 people
  const full = await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: OTHER_FRIEND.id });
  assert.equal(full.status, 409);
  assert.match((await full.json()).error, /20 people, the owner included/);
  db.groupMembers.pop(); // 18 members + owner = 19 people, so one more fits
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${GROUP}/members`, { userId: OTHER_FRIEND.id })).status, 201);
});
