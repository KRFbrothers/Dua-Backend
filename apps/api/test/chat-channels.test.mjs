import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { channelFields, sortChannels, CHANNEL_COLORS, CHANNELS_MAX } from '../src/core/chat-channels.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = filesEnv;

function call(method, path, body, { token = 'user-token' } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

/**
 * In-memory stand-in for dua_conversations, dua_chat_channels and dua_chat_channel_rules with the parts of
 * 202701020001 the handler relies on: RLS (a row is only visible to its owner), the one-Everything unique
 * index (409), the conversation foreign key, and the cascade from a conversation to its channel and rules.
 */
function database({ failChannelInsert = false } = {}) {
  const conversations = [];
  const channels = [];
  const rules = [];
  const calls = [];
  let clock = Date.parse('2026-12-19T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString().replace('Z', '+00:00');
  const ownerOf = init => new Headers(init.headers).get('authorization') === 'Bearer user-token' ? UID : 'nobody';
  const tables = { dua_conversations: conversations, dua_chat_channels: channels, dua_chat_channel_rules: rules };
  const matches = (row, query, owner) => {
    if (row.owner_id !== owner) return false;
    for (const [name, raw] of query) {
      if (['select', 'order', 'limit', 'offset'].includes(name)) continue;
      if (raw.startsWith('eq.')) { if (String(row[name]) !== raw.slice(3)) return false; continue; }
      if (raw.startsWith('in.(')) { if (!raw.slice(4, -1).split(',').includes(row[name])) return false; continue; }
      throw new Error(`unexpected filter ${name}=${raw}`);
    }
    return true;
  };
  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/`), (url, init) => {
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').pop();
    const rows = tables[table];
    if (!rows) return Response.json({ message: 'relation does not exist' }, { status: 404 });
    const owner = ownerOf(init);
    const method = init.method || 'GET';
    calls.push(`${method} ${table}`);
    const query = parsed.searchParams;
    if (method === 'GET') {
      let found = rows.filter(row => matches(row, query, owner));
      if (query.get('order') === 'created_at.asc') found = [...found].sort((a, b) => a.created_at.localeCompare(b.created_at));
      if (query.has('limit')) found = found.slice(0, Number(query.get('limit')));
      return Response.json(found);
    }
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.owner_id !== owner) return Response.json({ message: 'row-level security' }, { status: 403 });
      if (table === 'dua_conversations') {
        const row = { id: crypto.randomUUID(), agent_id: 'dua-agent', title: 'New chat', pinned: false, last_message_preview: '', last_message_at: stamp(), created_at: stamp(), ...body };
        conversations.push(row);
        return Response.json([row], { status: 201 });
      }
      if (table === 'dua_chat_channels') {
        if (failChannelInsert) return Response.json({ message: 'boom' }, { status: 500 });
        if (!conversations.some(c => c.id === body.conversation_id && c.owner_id === body.owner_id)) return Response.json({ message: 'fk' }, { status: 409 });
        if (body.is_everything && channels.some(c => c.owner_id === body.owner_id && c.is_everything)) return Response.json({ message: 'duplicate' }, { status: 409 });
        const row = { group_name: null, icon: 'chat', color: 'clay', subtitle: '', is_everything: false, created_at: stamp(), ...body };
        channels.push(row);
        return Response.json([row], { status: 201 });
      }
      const row = { id: crypto.randomUUID(), created_at: stamp(), ...body };
      rules.push(row);
      return Response.json([row], { status: 201 });
    }
    if (method === 'PATCH') {
      const changed = rows.filter(row => matches(row, query, owner));
      for (const row of changed) Object.assign(row, JSON.parse(init.body));
      return Response.json(changed);
    }
    if (method === 'DELETE') {
      const removed = rows.filter(row => matches(row, query, owner));
      for (const row of removed) {
        rows.splice(rows.indexOf(row), 1);
        if (table === 'dua_conversations') {
          for (let i = channels.length - 1; i >= 0; i--) if (channels[i].conversation_id === row.id) channels.splice(i, 1);
          for (let i = rules.length - 1; i >= 0; i--) if (rules[i].conversation_id === row.id) rules.splice(i, 1);
        }
      }
      return Response.json(removed);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];
  const addRule = (conversationId, rule, ownerId = UID) => {
    const row = { id: crypto.randomUUID(), owner_id: ownerId, conversation_id: conversationId, rule, created_at: stamp() };
    rules.push(row);
    return row;
  };
  return { conversations, channels, rules, calls, routes, addRule };
}

const json = async response => ({ status: response.status, cache: response.headers.get('cache-control'), body: response.status === 204 ? null : await response.json() });

test('chat channels: the first list creates the Everything channel once, on the official agent', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const first = await json(await handleService(call('GET', '/api/chat-channels'), { env, fetcher }));
  assert.equal(first.status, 200);
  assert.equal(first.cache, 'no-store');
  assert.equal(first.body.channels.length, 1);
  const [everything] = first.body.channels;
  assert.deepEqual(Object.keys(everything).sort(), ['color', 'createdAt', 'everything', 'group', 'icon', 'id', 'lastMessageAt', 'lastMessagePreview', 'pinned', 'subtitle', 'title']);
  assert.equal(everything.everything, true);
  assert.equal(everything.title, 'Everything');
  assert.equal(everything.icon, 'everything');
  assert.equal(everything.group, null);
  assert.equal(db.conversations[0].agent_id, 'dua-ai');
  assert.equal(db.conversations[0].owner_id, UID);

  const second = await json(await handleService(call('GET', '/api/chat-channels'), { env, fetcher }));
  assert.equal(second.body.channels.length, 1, 'a second list makes no second Everything');
  assert.equal(db.conversations.length, 1);
});

test('chat channels: create, rename and regroup; Everything stays first and keeps its name', async () => {
  const db = database();
  const fetcher = router(db.routes);
  await handleService(call('GET', '/api/chat-channels'), { env, fetcher });

  const design = await json(await handleService(call('POST', '/api/chat-channels', { title: '  Design  ', group: 'Work', icon: 'brush', color: 'violet', subtitle: 'Brand and UI' }), { env, fetcher }));
  assert.equal(design.status, 201);
  assert.equal(design.cache, 'no-store');
  assert.equal(design.body.channel.title, 'Design');
  assert.equal(design.body.channel.group, 'Work');
  assert.equal(design.body.channel.icon, 'brush');
  assert.equal(design.body.channel.color, 'violet');
  assert.equal(design.body.channel.subtitle, 'Brand and UI');
  assert.equal(design.body.channel.everything, false);

  const mail = await json(await handleService(call('POST', '/api/chat-channels', { title: 'Email Checker' }), { env, fetcher }));
  assert.equal(mail.body.channel.group, null);
  assert.equal(mail.body.channel.icon, 'chat');
  assert.equal(mail.body.channel.color, 'clay');

  const listed = await json(await handleService(call('GET', '/api/chat-channels'), { env, fetcher }));
  assert.deepEqual(listed.body.channels.map(c => c.title), ['Everything', 'Email Checker', 'Design'], 'Everything, then ungrouped, then by group');

  const renamed = await json(await handleService(call('PATCH', `/api/chat-channels/${design.body.channel.id}`, { title: 'UI Design', group: null, color: 'blue' }), { env, fetcher }));
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.channel.title, 'UI Design');
  assert.equal(renamed.body.channel.group, null);
  assert.equal(renamed.body.channel.color, 'blue');
  assert.equal(db.conversations.find(c => c.id === design.body.channel.id).title, 'UI Design');

  const everythingId = listed.body.channels[0].id;
  const keepName = await json(await handleService(call('PATCH', `/api/chat-channels/${everythingId}`, { title: 'All' }), { env, fetcher }));
  assert.equal(keepName.status, 400);
  assert.equal(keepName.body.error, 'The Everything channel keeps its name.');
  const noGroup = await json(await handleService(call('PATCH', `/api/chat-channels/${everythingId}`, { group: 'Work' }), { env, fetcher }));
  assert.equal(noGroup.status, 400);
  const subtitle = await json(await handleService(call('PATCH', `/api/chat-channels/${everythingId}`, { subtitle: 'Ask anything' }), { env, fetcher }));
  assert.equal(subtitle.status, 200);
  assert.equal(subtitle.body.channel.subtitle, 'Ask anything');
});

test('chat channels: rules list in order and delete one by one; deleting the conversation removes the channel', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const made = await json(await handleService(call('POST', '/api/chat-channels', { title: 'Email Checker' }), { env, fetcher }));
  const id = made.body.channel.id;
  const first = db.addRule(id, 'Only important mails.');
  db.addRule(id, 'Skip ads.');

  const listed = await json(await handleService(call('GET', `/api/chat-channels/${id}/rules`), { env, fetcher }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.rules.map(r => r.rule), ['Only important mails.', 'Skip ads.']);
  assert.deepEqual(Object.keys(listed.body.rules[0]).sort(), ['channelId', 'createdAt', 'id', 'rule']);

  const removed = await handleService(call('DELETE', `/api/chat-channels/${id}/rules/${first.id}`), { env, fetcher });
  assert.equal(removed.status, 204);
  assert.equal(removed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(db.rules.map(r => r.rule), ['Skip ads.']);
  const again = await handleService(call('DELETE', `/api/chat-channels/${id}/rules/${first.id}`), { env, fetcher });
  assert.equal(again.status, 404);

  const gone = await handleService(call('DELETE', `/api/conversations/${id}`), { env, fetcher });
  assert.equal(gone.status, 204);
  assert.equal(db.channels.length, 0);
  assert.equal(db.rules.length, 0);
  assert.equal((await handleService(call('GET', `/api/chat-channels/${id}/rules`), { env, fetcher })).status, 404);
});

test('chat channels: another account never sees or changes the owner channel', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const made = await json(await handleService(call('POST', '/api/chat-channels', { title: 'Coding' }), { env, fetcher }));
  const id = made.body.channel.id;
  const rule = db.addRule(id, 'Use Kotlin.');
  // A row of the same shape owned by someone else is invisible to the owner's token too.
  db.channels.push({ conversation_id: crypto.randomUUID(), owner_id: OTHER, group_name: null, icon: 'chat', color: 'clay', subtitle: '', is_everything: false, created_at: '2026-12-19T00:00:00+00:00' });

  const listed = await json(await handleService(call('GET', '/api/chat-channels'), { env, fetcher }));
  assert.deepEqual(listed.body.channels.map(c => c.title).sort(), ['Coding', 'Everything']);

  const stranger = router(db.routes, { email: 'stranger@example.com' });
  for (const [method, path, body] of [
    ['GET', '/api/chat-channels'],
    ['PATCH', `/api/chat-channels/${id}`, { title: 'Mine now' }],
    ['GET', `/api/chat-channels/${id}/rules`],
    ['DELETE', `/api/chat-channels/${id}/rules/${rule.id}`],
  ]) {
    const response = await handleService(call(method, path, body), { env, fetcher: stranger });
    assert.equal(response.status, 403, `${method} ${path} is owner-only`);
  }
  assert.equal(db.conversations.find(c => c.id === id).title, 'Coding');
  assert.equal(db.rules.length, 1);
});

test('chat channels: validation, unknown paths, methods and the channel limit', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const send = async (method, path, body) => json(await handleService(call(method, path, body), { env, fetcher }));

  assert.equal((await send('POST', '/api/chat-channels', {})).body.error, 'Invalid title.');
  assert.equal((await send('POST', '/api/chat-channels', { title: 'x'.repeat(81) })).body.error, 'Invalid title.');
  assert.equal((await send('POST', '/api/chat-channels', { title: 'A', color: '#ff0000' })).body.error, 'Invalid color.');
  assert.equal((await send('POST', '/api/chat-channels', { title: 'A', icon: 'Bad Icon' })).body.error, 'Invalid icon.');
  assert.equal((await send('POST', '/api/chat-channels', { title: 'A', group: 'g'.repeat(41) })).body.error, 'Invalid group.');
  assert.equal((await send('POST', '/api/chat-channels', { title: 'A', subtitle: 5 })).body.error, 'Invalid subtitle.');
  assert.equal((await send('POST', '/api/chat-channels', '[')).status, 400);
  assert.equal(db.conversations.length, 0, 'a refused create saves nothing');

  assert.equal((await send('GET', '/api/chat-channels/not-a-uuid')).status, 404);
  assert.equal((await send('GET', `/api/chat-channels/${crypto.randomUUID()}/other`)).status, 404);
  assert.equal((await send('DELETE', '/api/chat-channels')).status, 405);
  assert.equal((await send('GET', `/api/chat-channels/${crypto.randomUUID()}`)).status, 405);
  assert.equal((await send('PATCH', `/api/chat-channels/${crypto.randomUUID()}`, { title: 'x' })).status, 404);
  assert.equal((await json(await handleService(call('GET', '/api/chat-channels', undefined, { token: null }), { env, fetcher }))).status, 401);

  for (let i = 0; i < CHANNELS_MAX; i++) db.channels.push({ conversation_id: crypto.randomUUID(), owner_id: UID, group_name: null, icon: 'chat', color: 'clay', subtitle: '', is_everything: false, created_at: `2026-12-19T00:00:${String(i % 60).padStart(2, '0')}+00:00` });
  const full = await send('POST', '/api/chat-channels', { title: 'One more' });
  assert.equal(full.status, 409);
  assert.equal(db.conversations.length, 0);
});

test('chat channels: a failed channel save deletes the half-made conversation', async () => {
  const db = database({ failChannelInsert: true });
  const fetcher = router(db.routes);
  const made = await handleService(call('POST', '/api/chat-channels', { title: 'Design' }), { env, fetcher });
  assert.equal(made.status, 502);
  assert.equal(db.conversations.length, 0);
  assert.deepEqual(db.calls, ['GET dua_chat_channels', 'POST dua_conversations', 'POST dua_chat_channels', 'DELETE dua_conversations']);
});

test('chat channels: a missing table reads as "apply the migration", never as raw upstream text', async () => {
  const fetcher = router([[url => url.startsWith(`${SUPA}/rest/v1/`), () => Response.json({ message: 'relation "dua_chat_channels" does not exist' }, { status: 404 })]]);
  const response = await json(await handleService(call('GET', '/api/chat-channels'), { env, fetcher }));
  assert.equal(response.status, 503);
  assert.match(response.body.error, /202701020001_dua_chat_channels/);
  assert.doesNotMatch(response.body.error, /relation/);
});

test('channelFields and sortChannels', () => {
  assert.deepEqual(channelFields({ group: '  ' }), { channel: { group_name: null }, title: undefined });
  assert.deepEqual(channelFields({ title: ' A ', color: 'green' }, { requireTitle: true }), { channel: { color: 'green' }, title: 'A' });
  assert.equal(channelFields(null).error, 'Invalid request.');
  assert.deepEqual(CHANNEL_COLORS, ['clay', 'ember', 'blue', 'green', 'violet', 'pink', 'gray']);
  const sorted = sortChannels([
    { title: 'b', group: 'Work', everything: false, createdAt: '2' },
    { title: 'a', group: 'Home', everything: false, createdAt: '3' },
    { title: 'e', group: null, everything: true, createdAt: '9' },
    { title: 'c', group: null, everything: false, createdAt: '5' },
    { title: 'd', group: 'Work', everything: false, createdAt: '1' },
  ]);
  assert.deepEqual(sorted.map(c => c.title), ['e', 'c', 'a', 'd', 'b']);
});
