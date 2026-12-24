// Phase 1 feedback on assistant replies (feedback.mjs, migration 202612220001_dua_feedback_events).
// The fake PostgREST applies the migration's rules: a caller reads and inserts only rows with their own
// owner_id, and a feedback row must point at a message with the same owner (the composite foreign key).
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { feedbackRoute, summarize, handleFeedback } from '../src/core/feedback.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { filesEnv, SUPA, UID, OTHER } from './files-helpers.mjs';

const STRANGER = 'cccccccc-2222-4333-8444-555555555555';
const USERS = {
  'owner-token': { id: UID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
  'friend-token': { id: OTHER, email: 'friend@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
  'stranger-token': { id: STRANGER, email: 'stranger@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
};
const REPLY = 'aaaaaaaa-0000-4000-8000-000000000001';
const QUESTION = 'aaaaaaaa-0000-4000-8000-000000000002';
const STRANGER_REPLY = 'aaaaaaaa-0000-4000-8000-000000000003';
const env = { ...filesEnv, DUA_FRIEND_EMAILS: 'friend@example.com' };

function world() {
  const db = {
    messages: [
      { id: REPLY, owner_id: UID, role: 'assistant' },
      { id: QUESTION, owner_id: UID, role: 'user' },
      { id: STRANGER_REPLY, owner_id: STRANGER, role: 'assistant' },
    ],
    feedback: [],
  };
  const calls = [];
  const fetcher = async (url, init = {}) => {
    url = String(url);
    const token = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
    calls.push({ url, method: init.method || 'GET', token });
    if (url === SUPA + '/auth/v1/user') return USERS[token] ? Response.json(USERS[token]) : Response.json({}, { status: 401 });
    const user = USERS[token]?.id;
    const u = new URL(url);
    const q = u.searchParams;
    const eq = name => q.get(name)?.replace(/^eq\./, '');
    const table = u.pathname.split('/').pop();
    if (table === 'dua_messages') {
      return Response.json(db.messages.filter(m => m.owner_id === user && m.id === eq('id') && m.owner_id === eq('owner_id'))
        .map(({ id, role }) => ({ id, role })));
    }
    if (table === 'dua_feedback_events') {
      if ((init.method || 'GET') === 'POST') {
        const body = JSON.parse(init.body);
        if (body.owner_id !== user) return Response.json({ code: '42501' }, { status: 403 });
        if (!db.messages.some(m => m.id === body.message_id && m.owner_id === body.owner_id)) return Response.json({ code: '23503' }, { status: 409 });
        const row = { id: `bbbbbbbb-0000-4000-8000-00000000000${db.feedback.length + 1}`, created_at: `2026-12-11T00:00:0${db.feedback.length}Z`, ...body };
        db.feedback.push(row);
        return Response.json([row], { status: 201 });
      }
      return Response.json(db.feedback.filter(f => f.owner_id === user && f.message_id === eq('message_id') && f.owner_id === eq('owner_id'))
        .sort((a, b) => b.created_at.localeCompare(a.created_at)).map(({ kind, created_at }) => ({ kind, created_at })));
    }
    throw new Error('Unexpected fetch ' + url);
  };
  const call = (token, method, id, data) => handleService(new Request(`https://dua.test/api/messages/${id}/feedback`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(data ? { 'content-type': 'application/json' } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  }), { env, fetcher });
  return { db, calls, call, fetcher };
}

test('feedbackRoute and summarize accept only the documented shapes', () => {
  assert.equal(feedbackRoute(`/api/messages/${REPLY.toUpperCase()}/feedback`), REPLY);
  assert.equal(feedbackRoute('/api/messages/not-a-uuid/feedback'), '');
  assert.equal(feedbackRoute(`/api/messages/${REPLY}`), null);
  assert.equal(feedbackRoute(`/api/conversations/${REPLY}/messages`), null);
  assert.deepEqual(summarize([]), { rating: null, regenerations: 0 });
  assert.deepEqual(summarize([{ kind: 'regenerate' }, { kind: 'thumbs_down' }, { kind: 'thumbs_up' }, { kind: 'regenerate' }]),
    { rating: 'down', regenerations: 2 });
  assert.deepEqual(summarize([{ kind: 'thumbs_cleared' }, { kind: 'thumbs_up' }]), { rating: null, regenerations: 0 });
});

test('the owner rates a reply, changes it, regenerates, and reads the current state', async () => {
  const { db, call } = world();
  const first = await call('owner-token', 'POST', REPLY, { kind: 'thumbs_up' });
  assert.equal(first.status, 201);
  assert.equal(first.headers.get('cache-control'), 'no-store');
  const { feedback } = await first.json();
  assert.deepEqual(Object.keys(feedback).sort(), ['createdAt', 'id', 'kind', 'messageId']);
  assert.equal(feedback.messageId, REPLY);
  assert.equal(feedback.kind, 'thumbs_up');
  assert.equal((await call('owner-token', 'POST', REPLY, { kind: 'thumbs_down' })).status, 201);
  assert.equal((await call('owner-token', 'POST', REPLY, { kind: 'regenerate' })).status, 201);
  assert.equal(db.feedback.length, 3);
  assert.ok(db.feedback.every(row => row.owner_id === UID && row.message_id === REPLY));
  const state = await call('owner-token', 'GET', REPLY);
  assert.equal(state.status, 200);
  assert.deepEqual(await state.json(), { messageId: REPLY, rating: 'down', regenerations: 1 });
  assert.equal((await call('owner-token', 'POST', REPLY, { kind: 'thumbs_cleared' })).status, 201);
  assert.deepEqual(await (await call('owner-token', 'GET', REPLY)).json(), { messageId: REPLY, rating: null, regenerations: 1 });
});

test('a stranger\'s message is not found for the owner, and nothing is written', async () => {
  const { db, call } = world();
  const response = await call('owner-token', 'POST', STRANGER_REPLY, { kind: 'thumbs_down' });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'Message not found.' });
  assert.equal((await call('owner-token', 'GET', STRANGER_REPLY)).status, 404);
  assert.deepEqual(db.feedback, []);
});

test('friends and strangers never reach feedback (Dua AI is owner-only), and nothing is read or written', async () => {
  for (const token of ['friend-token', 'stranger-token']) {
    const { db, calls, call } = world();
    for (const [method, data] of [['POST', { kind: 'thumbs_up' }], ['GET', null]]) {
      const response = await call(token, method, REPLY, data);
      assert.equal(response.status, 403, `${token} ${method}`);
    }
    assert.deepEqual(db.feedback, []);
    assert.ok(calls.every(c => c.url === SUPA + '/auth/v1/user'), `${token} must not touch any table`);
  }
});

test('DUA_AI_OWNER_USER_ID narrows the gate: the owner email with another user id is refused', async () => {
  const { db, fetcher } = world();
  const response = await handleFeedback(new Request(`https://dua.test/api/messages/${REPLY}/feedback`, {
    method: 'POST', headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'thumbs_up' }),
  }), { env: { ...env, DUA_AI_OWNER_USER_ID: STRANGER }, fetcher, rateLimiter: new RequestRateLimiter() });
  assert.equal(response.status, 403);
  assert.deepEqual(db.feedback, []);
});

test('only assistant replies can be rated, and bad input is refused before any write', async () => {
  const { db, call } = world();
  const userTurn = await call('owner-token', 'POST', QUESTION, { kind: 'thumbs_up' });
  assert.equal(userTurn.status, 400);
  assert.deepEqual(await userTurn.json(), { error: 'Feedback is only for assistant replies.' });
  for (const data of [{ kind: 'love' }, { kind: 'THUMBS_UP' }, {}, { kind: ['thumbs_up'] }]) {
    assert.equal((await call('owner-token', 'POST', REPLY, data)).status, 400, JSON.stringify(data));
  }
  assert.equal((await call('owner-token', 'POST', 'not-a-uuid', { kind: 'thumbs_up' })).status, 404);
  assert.equal((await call('owner-token', 'DELETE', REPLY)).status, 405);
  const big = await handleService(new Request(`https://dua.test/api/messages/${REPLY}/feedback`, {
    method: 'POST', headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'thumbs_up', pad: 'x'.repeat(2000) }),
  }), { env, fetcher: world().fetcher });
  assert.equal(big.status, 413);
  assert.deepEqual(db.feedback, []);
});

test('a missing table says to apply the migration, and the minute limit applies per owner', async () => {
  const missing = async (url, init = {}) => String(url) === SUPA + '/auth/v1/user'
    ? Response.json(USERS['owner-token'])
    : String(url).includes('dua_messages') ? Response.json([{ id: REPLY, role: 'assistant' }]) : Response.json({ code: 'PGRST205' }, { status: 404 });
  const request = () => new Request(`https://dua.test/api/messages/${REPLY}/feedback`, { headers: { authorization: 'Bearer owner-token' } });
  const setup = await handleFeedback(request(), { env, fetcher: missing, rateLimiter: new RequestRateLimiter() });
  assert.equal(setup.status, 503);
  assert.match((await setup.json()).error, /202612220001_dua_feedback_events/);

  const limiter = new RequestRateLimiter();
  const { fetcher } = world();
  let last;
  for (let i = 0; i < 61; i += 1) last = await handleFeedback(request(), { env, fetcher, rateLimiter: limiter });
  assert.equal(last.status, 429);
  assert.ok(last.headers.get('retry-after'));
});
