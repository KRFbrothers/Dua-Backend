// Friend circle invites (migration 202612010001): the owner creates a one-time code, a friend signs
// up or signs in with it and becomes a member. A fake Supabase (auth + dua_invites + dua_members +
// dua_redeem_invite) stands in for the network, so nothing leaves the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { inviteHash, normalizeInviteCode, newInviteCode, MAX_MEMBERS } from '../src/core/members.mjs';
import { filesEnv, SUPA } from './files-helpers.mjs';

const OWNER = 'owner@example.com';
const SERVICE = filesEnv.SUPABASE_SERVICE_ROLE_KEY;
const OWNER_ID = '11111111-2222-4333-8444-555555555555';
const FRIEND_ID = '22222222-2222-4333-8444-555555555555';
const env = { ...filesEnv, DUA_FRIEND_EMAILS: '' };

/** tokens: bearer -> { id, email }. Records every call. */
function supabase(tokens = {}, extraUsers = []) {
  const invites = [];
  const members = [];
  const conversations = [];
  const conversationMembers = [];
  const artifactShares = [];
  const calls = [];
  const byToken = Object.fromEntries(Object.entries({ 'owner-token': { id: OWNER_ID, email: OWNER }, ...tokens }));
  const json = (value, status = 200) => Response.json(value, { status });
  const fetcher = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = init.method || 'GET';
    const headers = new Headers(init.headers);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: url.href, method, auth: headers.get('authorization'), body });
    const bearer = headers.get('authorization')?.slice(7);
    const q = name => url.searchParams.get(name);
    const user = account => ({ id: account.id, email: account.email, email_confirmed_at: '2026-12-01T00:00:00Z', user_metadata: account.metadata || {} });
    const session = account => json({ access_token: 'tok-' + account.id.slice(0, 8), refresh_token: 'refresh-x', expires_in: 3600, user: user(account) });
    if (url.pathname === '/auth/v1/user') {
      const account = byToken[bearer];
      if (!account) return json({ msg: 'bad jwt' }, 401);
      if (method === 'PUT') account.metadata = { ...(account.metadata || {}), ...body.data };
      return json(user(account));
    }
    if (url.pathname === '/auth/v1/admin/users') {
      assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'the user directory uses the service key');
      const all = [...new Map(Object.values(byToken).concat(extraUsers).map(account => [account.id, account])).values()];
      return json({ users: q('page') === '1' ? all.map(user) : [] });
    }
    if (url.pathname === '/auth/v1/settings') return json({ external: { email: true }, mailer_autoconfirm: false });
    if (url.pathname === '/auth/v1/signup') return json({ id: body.email === 'friend@example.com' ? FRIEND_ID : '33333333-2222-4333-8444-555555555555', email: body.email, email_confirmed_at: null });
    if (url.pathname === '/auth/v1/token' && q('grant_type') === 'id_token') return session({ id: FRIEND_ID, email: 'friend@example.com' });
    if (url.pathname === '/auth/v1/token' && q('grant_type') === 'password') return session({ id: FRIEND_ID, email: body.email });
    if (url.pathname === '/auth/v1/logout') return new Response(null, { status: 204 });
    if (!url.pathname.startsWith('/rest/v1/')) throw Error('Unexpected fetch ' + url.href);
    assert.equal(headers.get('authorization'), 'Bearer ' + SERVICE, 'invites and members use the service key only');
    const table = url.pathname.slice('/rest/v1/'.length);
    const now = Date.now();
    const active = row => !row.used_at && !row.revoked_at && Date.parse(row.expires_at) > now;
    if (table === 'dua_members') {
      if (method === 'DELETE') { const id = q('user_id').slice(3); const at = members.findIndex(m => m.user_id === id); return json(at < 0 ? [] : members.splice(at, 1)); }
      let rows = members;
      if (q('user_id')) rows = rows.filter(m => m.user_id === q('user_id').slice(3));
      if (q('email')) rows = rows.filter(m => m.email === q('email').slice(3));
      return json(rows);
    }
    if (table === 'dua_conversations') {
      let rows = conversations;
      if (q('owner_id')) rows = rows.filter(c => c.owner_id === q('owner_id').slice(3));
      if (q('id')?.startsWith('gt.')) rows = rows.filter(c => c.id > q('id').slice(3));
      return json(rows.sort((a, b) => a.id.localeCompare(b.id)).slice(0, 100));
    }
    if (table === 'dua_conversation_members') {
      if (method === 'DELETE') {
        const removed = [];
        const userFilter = q('user_id')?.startsWith('eq.') ? q('user_id').slice(3) : null;
        const inMatch = /^in\.\(([^)]+)\)$/.exec(q('conversation_id') || '');
        const convSet = inMatch ? new Set(inMatch[1].split(',')) : null;
        for (let i = conversationMembers.length - 1; i >= 0; i--) {
          const row = conversationMembers[i];
          if ((userFilter && row.user_id === userFilter) || (convSet && convSet.has(row.conversation_id))) {
            removed.push(...conversationMembers.splice(i, 1));
          }
        }
        return json(removed);
      }
      return json(conversationMembers);
    }
    if (table === 'dua_artifact_shares') {
      if (method === 'DELETE') {
        const inMatch = /^in\.\(([^)]+)\)$/.exec(q('conversation_id') || '');
        const convSet = inMatch ? new Set(inMatch[1].split(',')) : null;
        const removed = [];
        for (let i = artifactShares.length - 1; i >= 0; i--) {
          if (convSet && convSet.has(artifactShares[i].conversation_id)) removed.push(...artifactShares.splice(i, 1));
        }
        return json(removed);
      }
      return json(artifactShares);
    }
    if (table === 'dua_invites') {
      if (method === 'POST') { const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), used_at: null, revoked_at: null, ...body }; invites.push(row); return json([row], 201); }
      if (method === 'PATCH') { const row = invites.find(i => i.id === q('id').slice(3) && !i.used_at && !i.revoked_at); if (row) Object.assign(row, body); return json(row ? [row] : []); }
      let rows = invites;
      if (q('code_hash')) rows = rows.filter(i => i.code_hash === q('code_hash').slice(3));
      if (q('used_at')) rows = rows.filter(active);
      return json(rows);
    }
    if (table === 'rpc/dua_redeem_invite') {
      if (members.some(m => m.user_id === body.p_user)) return json({ ok: true, reason: 'already_member' });
      const row = invites.find(i => i.code_hash === body.p_code_hash && active(i));
      if (!row) return json({ ok: false, reason: 'invalid' });
      if (members.length >= body.p_limit) return json({ ok: false, reason: 'full' });
      members.push({ user_id: body.p_user, email: body.p_email, invite_id: row.id, joined_at: new Date().toISOString() });
      row.used_by = body.p_user; row.used_at = new Date().toISOString();
      return json({ ok: true, reason: 'joined' });
    }
    throw Error('Unexpected table ' + table);
  };
  return { fetcher, invites, members, conversations, conversationMembers, artifactShares, calls };
}

const api = (method, path, { token = 'owner-token', body } = {}) => new Request('https://dua.test' + path, {
  method, headers: { 'content-type': 'application/json', 'x-dua-native': '1', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) })
});
const createInvite = async db => (await (await handleService(api('POST', '/api/invites'), { env, fetcher: db.fetcher })).json()).code;

test('invite codes are readable, normalised and stored only as a hash', () => {
  const code = newInviteCode();
  assert.match(code, /^DUA-[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  assert.equal(normalizeInviteCode(code.toLowerCase().replace(/-/g, ' ')), code.slice(4).replace('-', ''));
  for (const bad of ['', 'DUA-1111-2222', 'DUA-ABCD-EFG', 42, 'DUA-ABCD-EFGH-JKMN']) assert.equal(normalizeInviteCode(bad), null);
  assert.match(inviteHash('ABCDEFGH'), /^[0-9a-f]{64}$/);
});

test('the owner creates an invite; the plain code is returned once and never stored', async () => {
  const db = supabase();
  const response = await handleService(api('POST', '/api/invites'), { env, fetcher: db.fetcher });
  assert.equal(response.status, 201);
  const { code, invite } = await response.json();
  assert.match(code, /^DUA-/);
  assert.equal(invite.status, 'active');
  assert.equal(db.invites.length, 1);
  assert.equal(db.invites[0].code_hash, inviteHash(normalizeInviteCode(code)));
  assert.equal(JSON.stringify(db.invites).includes(code.slice(4, 8)), false, 'no part of the code is stored');
  const days = (Date.parse(db.invites[0].expires_at) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7, 'expires in 7 days');
  const list = await (await handleService(api('GET', '/api/invites'), { env, fetcher: db.fetcher })).json();
  assert.equal(list.limit, MAX_MEMBERS);
  assert.deepEqual(list.invites.map(item => item.status), ['active']);
});

test('only the owner manages invites, and they need the service key', async () => {
  const db = supabase({ 'friend-token': { id: FRIEND_ID, email: 'friend@example.com' } });
  for (const [method, path] of [['GET', '/api/invites'], ['POST', '/api/invites'], ['DELETE', `/api/members/${OWNER_ID}`]]) {
    const response = await handleService(api(method, path, { token: 'friend-token' }), { env, fetcher: db.fetcher });
    assert.equal(response.status, 403, `${method} ${path}`);
  }
  assert.equal((await handleService(api('GET', '/api/invites', { token: '' }), { env, fetcher: db.fetcher })).status, 401);
  const noKey = await handleService(api('POST', '/api/invites'), { env: { ...env, SUPABASE_SERVICE_ROLE_KEY: '' }, fetcher: db.fetcher });
  assert.equal(noKey.status, 503);
  assert.match((await noKey.json()).error, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.equal(db.invites.length, 0);
});

test('a friend signs up with a code, joins once, and the code cannot be reused', async () => {
  const db = supabase({ 'tok-22222222': { id: FRIEND_ID, email: 'friend@example.com' } });
  const code = await createInvite(db);
  const signup = await handleService(api('POST', '/api/account/email-signup', { token: '', body: { email: 'friend@example.com', password: 'friend-password', inviteCode: code.toLowerCase() } }), { env, fetcher: db.fetcher });
  assert.equal(signup.status, 200);
  assert.equal((await signup.json()).confirmationRequired, true);
  assert.deepEqual(db.members.map(m => [m.user_id, m.email]), [[FRIEND_ID, 'friend@example.com']]);
  assert.ok(db.invites[0].used_at);

  // The same code is refused before any account is created for someone else.
  const before = db.calls.length;
  const reused = await handleService(api('POST', '/api/account/email-signup', { token: '', body: { email: 'other@example.com', password: 'other-password', inviteCode: code } }), { env, fetcher: db.fetcher });
  assert.equal(reused.status, 403);
  assert.match((await reused.json()).error, /used or expired/);
  assert.equal(db.calls.slice(before).some(call => call.url.includes('/auth/v1/signup')), false);

  // The joined friend signs in later without a code and reaches their own conversations.
  const login = await handleService(api('POST', '/api/account/email-login', { token: '', body: { email: 'friend@example.com', password: 'friend-password' } }), { env, fetcher: db.fetcher });
  assert.equal(login.status, 200);
});

test('a stranger without a code is refused before Supabase creates anything', async () => {
  const db = supabase();
  for (const path of ['/api/account/email-signup', '/api/account/email-login']) {
    const response = await handleService(api('POST', path, { token: '', body: { email: 'stranger@example.com', password: 'stranger-pass' } }), { env, fetcher: db.fetcher });
    assert.equal(response.status, 403, path);
  }
  assert.equal(db.calls.some(call => call.url.includes('/auth/v1/')), false);
});

test('Google sign-in with a code joins the circle; removing the member ends access', async () => {
  const db = supabase({ 'tok-22222222': { id: FRIEND_ID, email: 'friend@example.com' } });
  const code = await createInvite(db);
  const idToken = 'aaa.bbb.ccc';
  const noCode = await handleService(api('POST', '/api/account/google-token', { token: '', body: { idToken } }), { env, fetcher: db.fetcher });
  assert.equal(noCode.status, 403);
  const joined = await handleService(api('POST', '/api/account/google-token', { token: '', body: { idToken, inviteCode: code } }), { env, fetcher: db.fetcher });
  assert.equal(joined.status, 200);
  assert.equal((await joined.json()).session.accessToken, 'tok-22222222');
  assert.equal(db.members.length, 1);

  const session = await handleService(api('POST', '/api/account/password', { token: 'tok-22222222', body: {} }), { env, fetcher: db.fetcher });
  assert.notEqual(session.status, 403, 'a member passes the account check');

  const removed = await handleService(api('DELETE', `/api/members/${FRIEND_ID}`), { env, fetcher: db.fetcher });
  assert.equal(removed.status, 200);
  assert.equal(db.members.length, 0);
  const after = await handleService(api('PUT', '/api/account/phone', { token: 'tok-22222222', body: { phoneNumber: '', expectedAccountId: FRIEND_ID } }), { env, fetcher: db.fetcher });
  assert.equal(after.status, 403);
});

test('a revoked invite cannot be used, and the circle stops at the member limit', async () => {
  const db = supabase();
  const create = await (await handleService(api('POST', '/api/invites'), { env, fetcher: db.fetcher })).json();
  assert.equal((await handleService(api('DELETE', `/api/invites/${create.invite.id}`), { env, fetcher: db.fetcher })).status, 200);
  assert.equal((await handleService(api('DELETE', `/api/invites/${create.invite.id}`), { env, fetcher: db.fetcher })).status, 404);
  const revoked = await handleService(api('POST', '/api/account/email-signup', { token: '', body: { email: 'friend@example.com', password: 'friend-password', inviteCode: create.code } }), { env, fetcher: db.fetcher });
  assert.equal(revoked.status, 403);

  for (let i = 0; i < MAX_MEMBERS; i++) db.members.push({ user_id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, email: `f${i}@example.com` });
  const full = await handleService(api('POST', '/api/invites'), { env, fetcher: db.fetcher });
  assert.equal(full.status, 409);
});

test('everyone in the circle can set a name and read the circle directory; strangers are not listed', async () => {
  const friend = { id: FRIEND_ID, email: 'friend@example.com', metadata: { picture: 'https://example.com/friend.png' } };
  const stranger = { id: '99999999-2222-4333-8444-555555555555', email: 'stranger@example.com', metadata: { full_name: 'Stranger' } };
  const db = supabase({ 'friend-token': friend }, [stranger]);
  db.members.push({ user_id: FRIEND_ID, email: 'friend@example.com' });

  const put = (token, body) => handleService(api('PUT', '/api/account/profile', { token, body }), { env, fetcher: db.fetcher });
  assert.equal((await put('friend-token', { displayName: '  Ali   Khan ', expectedAccountId: FRIEND_ID })).status, 200);
  assert.equal(friend.metadata.full_name, 'Ali Khan');
  assert.equal((await put('owner-token', { displayName: 'Fareed', expectedAccountId: OWNER_ID })).status, 200);
  for (const body of [{ displayName: '', expectedAccountId: FRIEND_ID }, { displayName: 'x'.repeat(61), expectedAccountId: FRIEND_ID },
    { displayName: 'a\u0007b', expectedAccountId: FRIEND_ID }, { displayName: 'Ali', expectedAccountId: OWNER_ID }, { displayName: 'Ali', email: 'x', expectedAccountId: FRIEND_ID }]) {
    assert.ok([400, 409].includes((await put('friend-token', body)).status), JSON.stringify(body));
  }

  const read = await handleService(api('GET', '/api/profiles', { token: 'friend-token' }), { env, fetcher: db.fetcher });
  assert.equal(read.status, 200);
  const { profiles } = await read.json();
  assert.deepEqual(profiles, [
    { userId: OWNER_ID, displayName: 'Fareed', avatarUrl: '', role: 'owner' },
    { userId: FRIEND_ID, displayName: 'Ali Khan', avatarUrl: 'https://example.com/friend.png', role: 'friend' },
  ]);
  assert.equal(JSON.stringify(profiles).includes('@'), false, 'emails are never returned');

  // A removed member and a stranger cannot read it.
  db.members.length = 0;
  assert.equal((await handleService(api('GET', '/api/profiles', { token: 'friend-token' }), { env, fetcher: db.fetcher })).status, 403);
  assert.equal((await handleService(api('GET', '/api/profiles', { token: '' }), { env, fetcher: db.fetcher })).status, 401);
});

test('removing a member detaches other members and shared artifacts from conversations the friend owned without deleting their own data', async () => {
  const db = supabase({ 'friend-token': { id: FRIEND_ID, email: 'friend@example.com' } });
  const OTHER_ID = '33333333-2222-4333-8444-555555555555';
  const OWNER_GROUP = 'aaaaaaaa-1111-4333-8444-555555555555';
  const FRIEND_GROUP = 'bbbbbbbb-1111-4333-8444-555555555555';
  const FRIEND_DM = 'cccccccc-1111-4333-8444-555555555555';
  db.members.push({ user_id: FRIEND_ID, email: 'friend@example.com' }, { user_id: OTHER_ID, email: 'other@example.com' });
  db.conversations.push(
    { id: OWNER_GROUP, owner_id: OWNER_ID, kind: 'chat' },
    { id: FRIEND_GROUP, owner_id: FRIEND_ID, kind: 'chat' },
    { id: FRIEND_DM, owner_id: FRIEND_ID, kind: 'dm' },
  );
  db.conversationMembers.push(
    { conversation_id: OWNER_GROUP, user_id: FRIEND_ID },
    { conversation_id: OWNER_GROUP, user_id: OTHER_ID },
    { conversation_id: FRIEND_GROUP, user_id: OWNER_ID },
    { conversation_id: FRIEND_GROUP, user_id: OTHER_ID },
    { conversation_id: FRIEND_DM, user_id: OWNER_ID },
  );
  db.artifactShares.push(
    { conversation_id: OWNER_GROUP, owner_id: OWNER_ID, artifact_id: 'art-1' },
    { conversation_id: FRIEND_GROUP, owner_id: OWNER_ID, artifact_id: 'art-2' },
  );

  // Deleting a non-member (including OWNER_ID) returns 404 and leaves owner groups untouched.
  const ownerNotMember = await handleService(api('DELETE', `/api/members/${OWNER_ID}`), { env, fetcher: db.fetcher });
  assert.equal(ownerNotMember.status, 404);
  assert.equal(db.conversationMembers.filter(m => m.conversation_id === OWNER_GROUP).length, 2);

  const removed = await handleService(api('DELETE', `/api/members/${FRIEND_ID}`), { env, fetcher: db.fetcher });
  assert.equal(removed.status, 200);
  assert.deepEqual(db.members.map(m => m.user_id), [OTHER_ID]);
  assert.deepEqual(db.conversationMembers, [{ conversation_id: OWNER_GROUP, user_id: OTHER_ID }]);
  assert.deepEqual(db.artifactShares, [{ conversation_id: OWNER_GROUP, owner_id: OWNER_ID, artifact_id: 'art-1' }]);
  assert.equal(db.conversations.filter(c => c.owner_id === FRIEND_ID).length, 2, 'personal conversations stay intact');
  assert.equal((await handleService(api('GET', '/api/profiles', { token: 'friend-token' }), { env, fetcher: db.fetcher })).status, 403);
});
