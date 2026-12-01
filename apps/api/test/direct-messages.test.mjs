// Phase 3 DMs (migration 202612030001): a DM is a two-person group on the Phase 2 tables. Anyone in the
// friend circle starts one with another circle person; asking again (from either side) returns the same
// conversation. A fake Supabase applies the migration's rules: a token cannot create a 'dm' row, one row
// per pair, and a DM's only member is the other person of the pair.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { filesEnv } from './files-helpers.mjs';

const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER = { id: '11111111-2222-4333-8444-555555555555', email: 'owner@example.com' };
const FRIEND = { id: '22222222-2222-4333-8444-555555555555', email: 'friend@example.com' };
const OTHER_FRIEND = { id: '44444444-2222-4333-8444-555555555555', email: 'second@example.com' };
const STRANGER = { id: '33333333-2222-4333-8444-555555555555', email: 'stranger@example.com' };
const env = { ...filesEnv, DUA_FRIEND_EMAILS: '' };
const TOKENS = { 'owner-token': OWNER, 'friend-token': FRIEND, 'second-token': OTHER_FRIEND, 'stranger-token': STRANGER };

function supabase() {
  const conversations = [];
  const messages = [];
  const groupMembers = [];
  const circle = [{ user_id: FRIEND.id }, { user_id: OTHER_FRIEND.id }];
  let clock = Date.parse('2026-12-03T00:00:00Z');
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
    calls.push({ url: url.href, method, bearer, body });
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
        const row = { id: body.id || crypto.randomUUID(), agent_id: 'dua-agent', title: 'New chat', pinned: false, last_message_preview: '',
          last_message_at: stamp(), created_at: stamp(), kind: 'chat', dm_user_a: null, dm_user_b: null, ...body };
        if (!service && (row.owner_id !== me || row.kind !== 'chat')) return json({ message: 'rls' }, 403); // insert_own + insert_chat_only
        if (row.kind === 'dm') {
          // dua_conversations_dm_pair check and the unique pair constraint.
          assert.ok(row.dm_user_a < row.dm_user_b && [row.dm_user_a, row.dm_user_b].includes(row.owner_id), 'pair check');
          if (conversations.some(c => c.dm_user_a === row.dm_user_a && c.dm_user_b === row.dm_user_b)) {
            assert.equal(q.get('on_conflict'), 'dm_user_a,dm_user_b');
            return json([], 201); // resolution=ignore-duplicates
          }
        }
        conversations.push(row);
        return json([row], 201);
      }
      let rows = service ? [...conversations] : conversations.filter(row => visible(row, me));
      for (const name of ['id', 'owner_id', 'kind', 'dm_user_a', 'dm_user_b']) if (q.has(name)) rows = rows.filter(row => row[name] === eq(q, name));
      if (q.has('or')) {
        const match = /^\(owner_id\.eq\.([0-9a-f-]{36}),id\.in\.\(([0-9a-f,-]+)\)\)$/.exec(q.get('or'));
        assert.ok(match, 'unexpected or filter ' + q.get('or'));
        const ids = match[2].split(',');
        rows = rows.filter(row => row.owner_id === match[1] || ids.includes(row.id));
      }
      if (method === 'PATCH' || method === 'DELETE') {
        assert.ok(!service);
        rows = rows.filter(row => row.owner_id === me);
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
        const conversation = conversations.find(c => c.id === body.conversation_id);
        // dua_conversation_members_dm_guard: a DM's only member is the other person of the pair.
        if (conversation?.kind === 'dm' && (body.user_id === conversation.owner_id || ![conversation.dm_user_a, conversation.dm_user_b].includes(body.user_id))) {
          return json({ message: 'A DM has exactly two people.' }, 400);
        }
        if (!groupMembers.some(row => row.conversation_id === body.conversation_id && row.user_id === body.user_id)) {
          groupMembers.push({ ...body, added_at: stamp() });
        }
        return json(null, 201);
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

async function dmOwnerAndFriend() {
  const db = supabase();
  const started = await api(db, 'owner-token', 'POST', '/api/conversations/dms', { userId: FRIEND.id });
  assert.equal(started.status, 201);
  const { conversation } = await started.json();
  return { db, dm: conversation };
}

test('starting a DM creates one two-person conversation; both sides see it with the other as peer', async () => {
  const { db, dm } = await dmOwnerAndFriend();
  assert.equal(dm.kind, 'dm');
  assert.equal(dm.peerId, FRIEND.id);
  assert.equal(dm.mine, true);
  assert.equal(dm.title, 'Direct message');
  assert.deepEqual(db.groupMembers.map(m => [m.conversation_id, m.user_id]), [[dm.id, FRIEND.id]]);

  const theirs = await (await api(db, 'friend-token', 'GET', '/api/conversations?kind=dm')).json();
  assert.deepEqual(theirs.conversations.map(c => [c.id, c.kind, c.peerId, c.mine]), [[dm.id, 'dm', OWNER.id, false]]);

  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${dm.id}/messages`, { content: 'Salaam!' })).status, 201);
  const reply = await api(db, 'friend-token', 'POST', `/api/conversations/${dm.id}/messages`, { content: 'Walaikum salaam' });
  assert.equal(reply.status, 201);
  assert.equal((await reply.json()).message.senderId, FRIEND.id);
  const read = await (await api(db, 'friend-token', 'GET', `/api/conversations/${dm.id}/messages`)).json();
  assert.deepEqual(read.messages.map(m => [m.content, m.senderId]), [['Salaam!', OWNER.id], ['Walaikum salaam', FRIEND.id]]);

  const members = await (await api(db, 'friend-token', 'GET', `/api/conversations/${dm.id}/members`)).json();
  assert.deepEqual(members.members.map(m => m.userId), [FRIEND.id]);
  assert.equal(members.ownerId, OWNER.id);
});

test('asking again, from either side, returns the same DM with 200 and creates nothing', async () => {
  const { db, dm } = await dmOwnerAndFriend();
  for (const [token, userId, peer] of [['owner-token', FRIEND.id, FRIEND.id], ['friend-token', OWNER.id, OWNER.id]]) {
    const again = await api(db, token, 'POST', '/api/conversations/dms', { userId: userId.toUpperCase() });
    assert.equal(again.status, 200, token);
    const { conversation } = await again.json();
    assert.equal(conversation.id, dm.id);
    assert.equal(conversation.peerId, peer);
  }
  assert.equal(db.conversations.length, 1);
  assert.equal(db.groupMembers.length, 1);
});

test('two friends can DM each other; the app owner is not let in', async () => {
  const db = supabase();
  const started = await api(db, 'friend-token', 'POST', '/api/conversations/dms', { userId: OTHER_FRIEND.id });
  assert.equal(started.status, 201);
  const { conversation: dm } = await started.json();
  assert.equal(db.conversations[0].owner_id, FRIEND.id);
  assert.equal((await api(db, 'second-token', 'POST', `/api/conversations/${dm.id}/messages`, { content: 'hi' })).status, 201);
  assert.equal((await api(db, 'owner-token', 'GET', `/api/conversations/${dm.id}/messages`)).status, 404);
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${dm.id}/messages`, { content: 'x' })).status, 404);
  assert.deepEqual((await (await api(db, 'owner-token', 'GET', '/api/conversations')).json()).conversations, []);
});

test('a stranger or a third friend sees nothing in a DM and cannot post', async () => {
  const { db, dm } = await dmOwnerAndFriend();
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${dm.id}/messages`, { content: 'private' })).status, 201);
  for (const token of ['stranger-token', 'second-token']) {
    const expected = token === 'stranger-token' ? 403 : 404; // a stranger is not in the circle at all
    assert.equal((await api(db, token, 'GET', `/api/conversations/${dm.id}/messages`)).status, expected, token);
    assert.equal((await api(db, token, 'POST', `/api/conversations/${dm.id}/messages`, { content: 'hi' })).status, expected, token);
    assert.equal((await api(db, token, 'GET', `/api/conversations/${dm.id}/members`)).status, expected, token);
  }
  assert.deepEqual((await (await api(db, 'second-token', 'GET', '/api/conversations')).json()).conversations, []);
  assert.equal((await api(db, 'stranger-token', 'POST', '/api/conversations/dms', { userId: OWNER.id })).status, 403);
  assert.equal(db.messages.length, 1);
});

test('only circle people can be messaged, never yourself, and the body is checked first', async () => {
  const db = supabase();
  const stranger = await api(db, 'owner-token', 'POST', '/api/conversations/dms', { userId: STRANGER.id });
  assert.equal(stranger.status, 403);
  assert.match((await stranger.json()).error, /friend circle/);
  assert.equal((await api(db, 'owner-token', 'POST', '/api/conversations/dms', { userId: OWNER.id })).status, 400);
  for (const body of [{}, { userId: 'nope' }, { userId: 42 }, []]) {
    assert.equal((await api(db, 'owner-token', 'POST', '/api/conversations/dms', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await api(db, 'owner-token', 'GET', '/api/conversations/dms')).status, 405);
  assert.equal(db.conversations.length, 0);
  assert.equal((await api(db, 'owner-token', 'GET', '/api/conversations?kind=group')).status, 400);
});

test('a DM stays two people: no add, remove, leave or agents, and no AI replies', async () => {
  const { db, dm } = await dmOwnerAndFriend();
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${dm.id}/members`, { userId: OTHER_FRIEND.id })).status, 409);
  assert.equal((await api(db, 'owner-token', 'DELETE', `/api/conversations/${dm.id}/members/${FRIEND.id}`)).status, 409);
  assert.equal((await api(db, 'friend-token', 'DELETE', `/api/conversations/${dm.id}/members/${FRIEND.id}`)).status, 409);
  assert.equal((await api(db, 'owner-token', 'POST', `/api/conversations/${dm.id}/agents`, { agentId: 'dua-work' })).status, 409);
  const ai = await api(db, 'owner-token', 'POST', '/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'hi' }], conversation_id: dm.id });
  assert.equal(ai.status, 409);
  assert.match((await ai.json()).error, /not available in a DM/);
  assert.deepEqual(db.groupMembers.map(m => m.user_id), [FRIEND.id]);
  assert.equal(db.messages.length, 0);
});

test('a token never creates a DM row: DM rows and memberships are written with the service key only', async () => {
  const { db } = await dmOwnerAndFriend();
  // Even through the plain create route, a kind or pair in the body is ignored (only id, title, agentId are read).
  const sneaky = await api(db, 'friend-token', 'POST', '/api/conversations', { title: 'x', kind: 'dm', dm_user_a: OWNER.id });
  assert.equal(sneaky.status, 201);
  assert.equal((await sneaky.json()).conversation.kind, 'chat');
  const writes = db.calls.filter(call => call.method !== 'GET' && (call.url.includes('dua_conversation_members') || call.body?.kind === 'dm'));
  assert.ok(writes.length >= 2);
  assert.ok(writes.every(call => call.bearer === SERVICE));
});

test('starting the DM again restores a missing member row', async () => {
  const { db, dm } = await dmOwnerAndFriend();
  db.groupMembers.length = 0; // for example the friend left the circle and was invited back
  assert.equal((await api(db, 'friend-token', 'GET', `/api/conversations/${dm.id}/messages`)).status, 404);
  assert.equal((await api(db, 'friend-token', 'POST', '/api/conversations/dms', { userId: OWNER.id })).status, 200);
  assert.equal((await api(db, 'friend-token', 'GET', `/api/conversations/${dm.id}/messages`)).status, 200);
});
