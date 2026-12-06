import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { prepareConversationChat } from '../src/core/conversations.mjs';
import { filesEnv } from './files-helpers.mjs';

const OWNER = { id: '11111111-2222-4333-8444-555555555555', email: 'owner@example.com', name: 'Fareed' };
const FRIEND = { id: '22222222-2222-4333-8444-555555555555', email: 'friend@example.com', name: 'Ali' };
const OTHER_FRIEND = { id: '44444444-2222-4333-8444-555555555555', email: 'second@example.com', name: 'Zara' };
const STRANGER = { id: '33333333-2222-4333-8444-555555555555', email: 'stranger@example.com', name: 'Outsider' };
const GROUP = 'aaaaaaaa-0000-4000-8000-000000000001';
const SOLO = 'aaaaaaaa-0000-4000-8000-000000000002';
const DM = 'aaaaaaaa-0000-4000-8000-000000000003';
const TOKENS = { 'owner-token': OWNER, 'friend-token': FRIEND, 'second-token': OTHER_FRIEND, 'stranger-token': STRANGER };

function world({ failNotifications = false } = {}) {
  const conversations = [
    { id: GROUP, owner_id: OWNER.id, kind: 'chat', title: 'Weekend Plan', agent_id: 'dua-work' },
    { id: SOLO, owner_id: OWNER.id, kind: 'chat', title: 'Private Notes', agent_id: 'dua-work' },
    { id: DM, owner_id: FRIEND.id, kind: 'dm', title: 'Direct message', dm_user_a: FRIEND.id, dm_user_b: OTHER_FRIEND.id, agent_id: 'dua-work' },
  ];
  const groupMembers = [
    { conversation_id: GROUP, user_id: FRIEND.id },
    { conversation_id: GROUP, user_id: OTHER_FRIEND.id },
    { conversation_id: DM, user_id: OTHER_FRIEND.id },
  ];
  const messages = [];
  const notifications = [];
  const deviceTokens = [
    { owner_id: OWNER.id, token: 'tok-owner', platform: 'android' },
    { owner_id: FRIEND.id, token: 'tok-friend', platform: 'android' },
    { owner_id: OTHER_FRIEND.id, token: 'tok-second', platform: 'android' },
    { owner_id: STRANGER.id, token: 'tok-stranger', platform: 'android' },
  ];
  const fcmSent = [];
  const eq = (q, k) => q.get(k)?.replace(/^eq\./, '');
  const inList = (q, k) => {
    const m = /^in\.\(([^)]+)\)$/.exec(q.get(k) || '');
    return m ? new Set(m[1].split(',')) : null;
  };
  const isMember = (cid, uid) => groupMembers.some(m => m.conversation_id === cid && m.user_id === uid);
  const visible = (c, uid) => c.owner_id === uid || isMember(c.id, uid);

  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const bearer = headers.get('authorization')?.slice(7);
    const body = init.body ? JSON.parse(init.body) : undefined;
    if (url.hostname === 'fcm.googleapis.com') {
      fcmSent.push(body);
      return Response.json({ name: 'projects/test/messages/1' });
    }
    if (url.pathname === '/auth/v1/user') {
      const account = TOKENS[bearer];
      return account
        ? Response.json({ id: account.id, email: account.email, email_confirmed_at: '2026-12-01T00:00:00Z', user_metadata: { full_name: account.name } })
        : Response.json({ msg: 'bad jwt' }, { status: 401 });
    }
    const table = url.pathname.replace('/rest/v1/', '');
    const q = url.searchParams;
    const service = bearer === filesEnv.SUPABASE_SERVICE_ROLE_KEY;
    const me = service ? null : TOKENS[bearer]?.id;

    if (table === 'dua_members') {
      return Response.json([{ user_id: FRIEND.id }, { user_id: OTHER_FRIEND.id }].filter(r => !q.has('user_id') || r.user_id === eq(q, 'user_id')));
    }
    if (table === 'dua_conversations') {
      let rows = conversations.filter(c => visible(c, me));
      if (q.has('id')) rows = rows.filter(c => c.id === eq(q, 'id'));
      if (q.has('owner_id')) rows = rows.filter(c => c.owner_id === eq(q, 'owner_id'));
      return Response.json(rows);
    }
    if (table === 'dua_conversation_members') {
      let rows = groupMembers.filter(m => isMember(m.conversation_id, me) || conversations.some(c => c.id === m.conversation_id && c.owner_id === me));
      if (q.has('conversation_id')) rows = rows.filter(m => m.conversation_id === eq(q, 'conversation_id'));
      return Response.json(rows);
    }
    if (table === 'dua_messages' && method === 'POST') {
      const row = { id: crypto.randomUUID(), agent_id: null, model: null, token_count: null, usage: null, created_at: '2026-12-06T00:00:00Z', sender_id: me, ...body };
      messages.push(row);
      return Response.json([row], { status: 201 });
    }
    if (table === 'dua_memories' || table === 'dua_conversation_agents' || table === 'dua_agents') {
      return Response.json([]);
    }
    if (table === 'dua_device_tokens') {
      assert.ok(service, 'recipient device tokens are queried server-side with service role');
      const ids = inList(q, 'owner_id');
      return Response.json(deviceTokens.filter(t => !ids || ids.has(t.owner_id)));
    }
    if (table === 'dua_notifications') {
      assert.ok(service, 'cross-account notifications require service role');
      if (failNotifications) return Response.json({ error: 'db error' }, { status: 500 });
      if (method === 'POST') {
        const added = body.map(row => ({ id: crypto.randomUUID(), created_at: '2026-12-06T00:00:00Z', sent_at: null, ...row }));
        notifications.push(...added);
        return Response.json(added, { status: 201 });
      }
      if (method === 'PATCH') {
        const ids = inList(q, 'id');
        for (const row of notifications) if (ids?.has(row.id)) Object.assign(row, body);
        return Response.json([]);
      }
    }
    throw new Error(`Unexpected fetch ${method} ${url.href}`);
  };
  return { fetcher, notifications, fcmSent, messages };
}

const postMsg = (db, token, convId, content, extraEnv = {}) => handleService(
  new Request(`https://dua.test/api/conversations/${convId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ content }),
  }),
  { env: { ...filesEnv, DUA_FRIEND_EMAILS: '', ...extraEnv }, fetcher: db.fetcher },
);

test('group message notifies other participants with FCM push, excludes sender and outsiders, and never leaks emails', async () => {
  const db = world();
  const res = await postMsg(db, 'friend-token', GROUP, 'Meeting at 7 PM', {
    FCM_PROJECT_ID: 'test-proj',
    FCM_ACCESS_TOKEN: 'fcm-oauth-tok',
  });
  assert.equal(res.status, 201);

  assert.deepEqual(db.notifications.map(n => n.owner_id).sort(), [OWNER.id, OTHER_FRIEND.id].sort());
  for (const n of db.notifications) {
    assert.equal(n.title, 'Ali in Weekend Plan');
    assert.equal(n.body, 'Meeting at 7 PM');
    assert.equal(n.status, 'sent');
    assert.ok(n.sent_at);
    assert.equal(n.data.type, 'group_message');
    assert.equal(n.data.conversationId, GROUP);
    assert.equal(n.data.senderId, FRIEND.id);
    assert.equal(JSON.stringify(n).includes('@'), false);
  }
  assert.deepEqual(db.fcmSent.map(p => p.message.token).sort(), ['tok-owner', 'tok-second'].sort());
});

test('DM notifies only the peer, and private 1-on-1 chat notifies nobody', async () => {
  const db = world();
  const dmRes = await postMsg(db, 'second-token', DM, 'Hey Ali!');
  assert.equal(dmRes.status, 201);
  assert.equal(db.notifications.length, 1);
  assert.equal(db.notifications[0].owner_id, FRIEND.id);
  assert.equal(db.notifications[0].title, 'Zara');
  assert.equal(db.notifications[0].data.type, 'dm_message');
  assert.equal(db.notifications[0].status, 'pending');

  const soloRes = await postMsg(db, 'owner-token', SOLO, 'Personal thought');
  assert.equal(soloRes.status, 201);
  assert.equal(db.notifications.length, 1, 'private chat creates zero notifications');
});

test('shared-group AI reply notifies group members, and notification failures never fail message posting', async () => {
  const db = world();
  const req = new Request('https://dua.test/api/chat', {
    method: 'POST',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'Dua', conversation_id: GROUP, messages: [{ role: 'user', text: 'Summarize plan' }] }),
  });
  const prep = await prepareConversationChat(req, { conversation_id: GROUP, messages: [{ role: 'user', text: 'Summarize plan' }] }, {
    env: { ...filesEnv, DUA_FRIEND_EMAILS: '', DISABLE_MEMORY_EXTRACTION: '1', DISABLE_ARTIFACT_AUTOSAVE: '1' },
    fetcher: db.fetcher,
  });
  await prep.commitAssistantMessage({ text: 'Here is the summary.', model: 'gemini-3.8-flash', agentId: 'dua-work' });

  assert.deepEqual(db.notifications.map(n => n.owner_id).sort(), [FRIEND.id, OTHER_FRIEND.id].sort());
  assert.equal(db.notifications[0].title, 'Dua Work in Weekend Plan');
  assert.equal(db.notifications[0].data.type, 'group_agent_reply');
  assert.equal(db.notifications[0].data.agentId, 'dua-work');

  const failingDb = world({ failNotifications: true });
  const okRes = await postMsg(failingDb, 'friend-token', GROUP, 'Still succeeds');
  assert.equal(okRes.status, 201);
  assert.equal(failingDb.messages.length, 1);
});
