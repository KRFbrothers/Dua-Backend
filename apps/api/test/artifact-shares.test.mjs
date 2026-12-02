// Step 6: artifact shares and comments. The fake PostgREST applies the same read rule as the
// migration's dua_can_read_artifact (owner, or in a group the artifact is shared into while the sharer
// is still in it), so the privacy cases below are checked end to end through the routes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { commentBody, shareRoute } from '../src/core/artifact-shares.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = filesEnv;
const REST = `${SUPA}/rest/v1/`;
const GROUP = 'aaaaaaaa-0000-4000-8000-000000000001';
const SOLO = 'aaaaaaaa-0000-4000-8000-000000000002';
const STRANGER = 'cccccccc-2222-4333-8444-555555555555';
const EMAILS = { [UID]: 'owner@example.com', [OTHER]: 'friend@example.com', [STRANGER]: 'stranger@example.com' };

/** A tiny Supabase: auth by token, RLS-like rules per table, and the service-role notification insert. */
function world({ caller = UID } = {}) {
  const db = {
    conversations: [{ id: GROUP, owner_id: UID }, { id: SOLO, owner_id: STRANGER }],
    members: [{ conversation_id: GROUP, user_id: OTHER }],
    artifacts: [
      { owner_id: UID, artifact_id: 'art1', title: 'Plan', type: 'Markdown', timestamp: '', size_bytes: 0, url: null },
      { owner_id: OTHER, artifact_id: 'artB', title: 'B doc', type: 'Markdown', timestamp: '', size_bytes: 0, url: null },
    ],
    versions: [{ owner_id: UID, artifact_id: 'art1', version_num: 2, content: 'v2 text' }],
    shares: [],
    comments: [],
    notifications: [],
  };
  let who = caller;
  const inGroup = (user, conversation) => db.conversations.some(c => c.id === conversation && c.owner_id === user)
    || db.members.some(m => m.conversation_id === conversation && m.user_id === user);
  const canRead = (user, owner, artifact) => owner === user || db.shares.some(s => s.owner_id === owner && s.artifact_id === artifact
    && inGroup(s.owner_id, s.conversation_id) && inGroup(user, s.conversation_id));
  const eq = (q, name) => q.get(name)?.replace(/^eq\./, '');
  const json = (data, status = 200) => Response.json(data, { status });
  const fetcher = router([
    [url => url.startsWith(REST), (url, init) => {
      const u = new URL(url);
      const table = u.pathname.split('/').pop();
      const q = u.searchParams;
      const method = init.method || 'GET';
      const service = new Headers(init.headers).get('authorization') === 'Bearer sb_secret_test';
      const body = init.body ? JSON.parse(init.body) : null;
      if (table === 'dua_notifications') {
        if (!service) return json({ message: 'rls' }, 403);
        db.notifications.push(...body);
        return new Response(null, { status: 201 });
      }
      if (table === 'dua_conversations') return json(db.conversations.filter(c => c.id === eq(q, 'id') && inGroup(who, c.id)).map(c => ({ owner_id: c.owner_id })));
      if (table === 'dua_conversation_members') return json(inGroup(who, eq(q, 'conversation_id')) ? db.members.filter(m => m.conversation_id === eq(q, 'conversation_id')) : []);
      if (table === 'dua_artifacts') {
        return json(db.artifacts.filter(a => (!q.get('owner_id') || a.owner_id === eq(q, 'owner_id')) && (!q.get('artifact_id') || a.artifact_id === eq(q, 'artifact_id')) && canRead(who, a.owner_id, a.artifact_id)));
      }
      if (table === 'dua_artifact_versions') return json(db.versions.filter(v => v.owner_id === eq(q, 'owner_id') && v.artifact_id === eq(q, 'artifact_id') && canRead(who, v.owner_id, v.artifact_id)));
      if (table === 'dua_artifact_shares') {
        if (method === 'POST') {
          if (body.owner_id !== who || !inGroup(who, body.conversation_id)) return json({ code: '42501' }, 403);
          if (!db.shares.some(s => s.owner_id === body.owner_id && s.artifact_id === body.artifact_id && s.conversation_id === body.conversation_id)) db.shares.push({ ...body, shared_at: '2026-12-02T00:00:00Z' });
          return new Response(null, { status: 201 });
        }
        if (method === 'DELETE') {
          const gone = db.shares.filter(s => s.owner_id === who && s.owner_id === eq(q, 'owner_id') && s.artifact_id === eq(q, 'artifact_id') && s.conversation_id === eq(q, 'conversation_id'));
          db.shares = db.shares.filter(s => !gone.includes(s));
          return json(gone);
        }
        const conversation = eq(q, 'conversation_id');
        const visible = db.shares.filter(s => s.owner_id === who || inGroup(who, s.conversation_id))
          .filter(s => (!conversation || s.conversation_id === conversation) && (!q.get('artifact_id') || s.artifact_id === eq(q, 'artifact_id')));
        if (q.get('select').includes('dua_artifacts')) {
          return json(visible.map(s => ({ ...s, dua_artifacts: canRead(who, s.owner_id, s.artifact_id) ? db.artifacts.find(a => a.owner_id === s.owner_id && a.artifact_id === s.artifact_id) : null })));
        }
        return json(visible);
      }
      if (table === 'dua_artifact_comments') {
        if (method === 'POST') {
          if (body.author_id !== who || !canRead(who, body.owner_id, body.artifact_id)) return json({ code: '42501' }, 403);
          const row = { id: `bbbbbbbb-0000-4000-8000-00000000000${db.comments.length + 1}`, created_at: '2026-12-02T00:00:00Z', ...body };
          db.comments.push(row);
          return json([row], 201);
        }
        if (method === 'DELETE') {
          const gone = db.comments.filter(c => c.id === eq(q, 'id') && (c.author_id === who || c.owner_id === who));
          db.comments = db.comments.filter(c => !gone.includes(c));
          return json(gone);
        }
        return json(db.comments.filter(c => c.owner_id === eq(q, 'owner_id') && c.artifact_id === eq(q, 'artifact_id') && canRead(who, c.owner_id, c.artifact_id)));
      }
      return json({ error: 'unexpected ' + table }, 500);
    }],
  ]);
  // The router answers /auth/v1/user with UID; swap the signed-in user per request.
  const call = (as, method, path, data) => {
    who = as;
    return handleService(new Request('https://dua.test' + path, {
      method,
      headers: { authorization: 'Bearer user-token', ...(data ? { 'content-type': 'application/json' } : {}) },
      ...(data ? { body: JSON.stringify(data) } : {}),
    }), { env: { ...env, DUA_FRIEND_EMAILS: 'friend@example.com,stranger@example.com' }, fetcher: authAs(fetcher, () => who) });
  };
  return { db, call, fetcher };
}

/** Wraps the fetcher so /auth/v1/user answers with the current caller. */
function authAs(fetcher, who) {
  const wrapped = async (url, init = {}) => String(url) === SUPA + '/auth/v1/user'
    ? Response.json({ id: who(), email: EMAILS[who()] })
    : fetcher(url, init);
  wrapped.calls = fetcher.calls;
  wrapped.find = fetcher.find;
  return wrapped;
}

test('shareRoute and commentBody accept only the documented shapes', () => {
  assert.deepEqual(shareRoute('/api/artifacts/art1/shares'), { kind: 'shares', artifactId: 'art1' });
  assert.deepEqual(shareRoute(`/api/artifacts/art1/shares/${GROUP}`), { kind: 'shares', artifactId: 'art1', conversationId: GROUP });
  assert.deepEqual(shareRoute(`/api/conversations/${GROUP}/artifacts`), { kind: 'group', conversationId: GROUP });
  assert.equal(shareRoute('/api/artifacts/art1/versions'), null);
  assert.equal(shareRoute('/api/artifacts/art1'), null);
  assert.equal(shareRoute('/api/conversations/x/messages'), null);
  assert.deepEqual(shareRoute('/api/artifacts/art1/view/x'), { kind: 'bad' });
  assert.deepEqual(shareRoute('/api/artifacts/bad%20id/comments'), { kind: 'bad' });
  assert.equal(commentBody('  hi  '), 'hi');
  assert.equal(commentBody('   '), null);
  assert.equal(commentBody('x'.repeat(2001)), null);
  assert.equal(commentBody(7), null);
});

test('the owner shares into a group: members see it and get a notification, outsiders do not', async () => {
  const { db, call } = world();
  const shared = await call(UID, 'POST', '/api/artifacts/art1/shares', { conversationId: GROUP });
  assert.equal(shared.status, 201);
  assert.equal((await shared.json()).notified, 1);
  assert.deepEqual(db.notifications.map(n => [n.owner_id, n.data.type, n.body]), [[OTHER, 'artifact_share', 'Plan']]);

  const list = await call(OTHER, 'GET', `/api/conversations/${GROUP}/artifacts`);
  assert.equal(list.status, 200);
  const { artifacts } = await list.json();
  assert.deepEqual(artifacts.map(a => [a.id, a.ownerId, a.mine]), [['art1', UID, false]]);

  const view = await call(OTHER, 'GET', `/api/artifacts/art1/view?owner=${UID}`);
  assert.equal(view.status, 200);
  const viewed = await view.json();
  assert.equal(viewed.content, 'v2 text');
  assert.equal(viewed.versionNum, 2);

  const outsider = await call(STRANGER, 'GET', `/api/artifacts/art1/view?owner=${UID}`);
  assert.equal(outsider.status, 404);
  const outsiderList = await call(STRANGER, 'GET', `/api/conversations/${GROUP}/artifacts`);
  assert.deepEqual((await outsiderList.json()).artifacts, []);
});

test('sharing into a group the caller is not in is refused, and only the owner manages shares', async () => {
  const { db, call } = world();
  const refused = await call(UID, 'POST', '/api/artifacts/art1/shares', { conversationId: SOLO });
  assert.equal(refused.status, 403);
  // A member cannot share or unshare someone else's artifact.
  const notOwner = await call(OTHER, 'POST', `/api/artifacts/art1/shares?owner=${UID}`, { conversationId: GROUP });
  assert.equal(notOwner.status, 403);
  const missing = await call(OTHER, 'POST', '/api/artifacts/art1/shares', { conversationId: GROUP });
  assert.equal(missing.status, 404);
  const bad = await call(UID, 'POST', '/api/artifacts/art1/shares', { conversationId: 'nope' });
  assert.equal(bad.status, 400);
  assert.equal(db.shares.length, 0);
  assert.equal(db.notifications.length, 0);
});

test('comments: a member comments and the owner is notified; an outsider cannot read or comment', async () => {
  const { db, call } = world();
  await call(UID, 'POST', '/api/artifacts/art1/shares', { conversationId: GROUP });
  db.notifications.length = 0;

  const posted = await call(OTHER, 'POST', '/api/artifacts/art1/comments', { owner: UID, body: '  Nice plan  ' });
  assert.equal(posted.status, 201);
  const { comment } = await posted.json();
  assert.equal(comment.body, 'Nice plan');
  assert.equal(comment.mine, true);
  assert.deepEqual(db.notifications.map(n => [n.owner_id, n.data.type]), [[UID, 'artifact_comment']]);

  const ownList = await call(UID, 'GET', '/api/artifacts/art1/comments');
  const { comments } = await ownList.json();
  assert.deepEqual(comments.map(c => [c.authorId, c.body, c.mine]), [[OTHER, 'Nice plan', false]]);

  // The owner commenting on their own artifact notifies nobody.
  db.notifications.length = 0;
  await call(UID, 'POST', '/api/artifacts/art1/comments', { body: 'Thanks' });
  assert.equal(db.notifications.length, 0);

  const outsiderRead = await call(STRANGER, 'GET', `/api/artifacts/art1/comments?owner=${UID}`);
  assert.deepEqual((await outsiderRead.json()).comments, []);
  const outsiderPost = await call(STRANGER, 'POST', '/api/artifacts/art1/comments', { owner: UID, body: 'spam' });
  assert.equal(outsiderPost.status, 403);
  const blank = await call(OTHER, 'POST', '/api/artifacts/art1/comments', { owner: UID, body: '   ' });
  assert.equal(blank.status, 400);

  // The owner may delete any comment on their artifact.
  const del = await call(UID, 'DELETE', `/api/artifacts/art1/comments/${comment.id}`);
  assert.equal(del.status, 204);
  assert.equal(db.comments.some(c => c.id === comment.id), false);
});

test('unsharing, or the sharer leaving the group, ends access', async () => {
  const { db, call } = world();
  await call(OTHER, 'POST', '/api/artifacts/artB/shares', { conversationId: GROUP });
  let seen = await (await call(UID, 'GET', `/api/conversations/${GROUP}/artifacts`)).json();
  assert.deepEqual(seen.artifacts.map(a => a.id), ['artB']);
  db.members = [];
  seen = await (await call(UID, 'GET', `/api/conversations/${GROUP}/artifacts`)).json();
  assert.deepEqual(seen.artifacts, []);

  await call(UID, 'POST', '/api/artifacts/art1/shares', { conversationId: GROUP });
  const shares = await (await call(UID, 'GET', '/api/artifacts/art1/shares')).json();
  assert.deepEqual(shares.shares.map(s => s.conversationId), [GROUP]);
  const removed = await call(UID, 'DELETE', `/api/artifacts/art1/shares/${GROUP}`);
  assert.equal(removed.status, 204);
  const again = await call(UID, 'DELETE', `/api/artifacts/art1/shares/${GROUP}`);
  assert.equal(again.status, 404);
});

test('without a service key a share still works and no notification is written', async () => {
  const { db, fetcher } = world();
  // The signed-in user is the owner (the router's default), and the server has no service role key.
  const res = await handleService(new Request('https://dua.test/api/artifacts/art1/shares', {
    method: 'POST', headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' }, body: JSON.stringify({ conversationId: GROUP }),
  }), { env: { ...env, SUPABASE_SERVICE_ROLE_KEY: '' }, fetcher });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).notified, 0);
  assert.equal(db.shares.length, 1);
  assert.equal(db.notifications.length, 0);
});

test('wrong methods and malformed ids are refused before any database call', async () => {
  const { call, fetcher } = world();
  assert.equal((await call(UID, 'PUT', '/api/artifacts/art1/comments', { body: 'x' })).status, 405);
  assert.equal((await call(UID, 'GET', '/api/artifacts/art1/view?owner=not-a-uuid')).status, 400);
  assert.equal((await call(UID, 'DELETE', '/api/artifacts/art1/comments/not-a-uuid')).status, 404);
  assert.equal(fetcher.calls.filter(c => c.url.startsWith(REST)).length, 0);
});
