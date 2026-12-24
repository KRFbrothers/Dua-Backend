import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { searchPattern, parseMentions, usageTokenCount, loadAvailableAgents, prepareConversationChat, exportFilename, EXPORT_PAGE_SIZE, EXPORT_MAX_PAGES } from '../src/core/conversations.mjs';
import { validateChat, handleChat } from '../src/core/providers.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';
import { readEvents, sseResponse, sse } from './helpers.mjs';

const env = filesEnv;
const C1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const C2 = 'aaaaaaaa-0000-4000-8000-000000000002';

function call(method, path, body, { token = 'user-token', headers = {} } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

/** PostgREST `ilike` pattern (`*` wildcard, LIKE escapes) as a case-insensitive RegExp. */
function ilike(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) source += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    else if (ch === '*' || ch === '%') source += '.*';
    else if (ch === '_') source += '.';
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + source + '$', 'is');
}

/**
 * In-memory stand-in for the two tables. It applies the filters, order, limit/offset, the
 * ignore-duplicates insert and the column defaults the handler relies on, plus RLS: a row is only
 * visible to the token's owner (the router's /auth/v1/user answers UID for 'user-token').
 */
function database() {
  const conversations = [];
  const messages = [];
  const conversationAgents = [];
  const customAgents = [];
  let clock = Date.parse('2026-11-19T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString().replace('Z', '+00:00');
  const ownerOf = init => new Headers(init.headers).get('authorization') === 'Bearer user-token' ? UID : 'nobody';
  const eq = (query, name) => query.get(name)?.replace(/^eq\./, '');
  const filter = (rows, query, owner) => rows.filter(row => {
    if (row.owner_id !== owner) return false;
    for (const name of ['id', 'owner_id', 'conversation_id', 'agent_id']) {
      const value = query.get(name);
      if (value?.startsWith('in.(')) {
        if (!value.slice(4, -1).split(',').includes(row[name])) return false;
      } else if (query.has(name) && row[name] !== eq(query, name)) return false;
    }
    if (query.has('pinned') && String(row.pinned === true) !== eq(query, 'pinned')) return false;
    if (query.has('archived_at')) {
      const archivedFilter = query.get('archived_at');
      if (archivedFilter === 'is.null' && row.archived_at !== null && row.archived_at !== undefined) return false;
      if (archivedFilter === 'not.is.null' && (row.archived_at === null || row.archived_at === undefined)) return false;
    }
    if (query.has('title') && !ilike(query.get('title').replace(/^ilike\./, '')).test(row.title)) return false;
    if (query.has('created_at') && !(row.created_at < query.get('created_at').replace(/^lt\./, ''))) return false;
    if (query.has('or')) {
      // Only the messages tie-breaker shape: (created_at.lt."T",and(created_at.eq."T",id.lt.ID))
      const tie = /^\(created_at\.lt\."([^"]+)",and\(created_at\.eq\."\1",id\.lt\.([0-9a-f-]{36})\)\)$/.exec(query.get('or'));
      if (!tie) throw new Error('Unexpected or filter ' + query.get('or'));
      if (!(row.created_at < tie[1] || (row.created_at === tie[1] && row.id < tie[2]))) return false;
    }
    return true;
  });
  const sort = (rows, order) => {
    const keys = (order || '').split(',').filter(Boolean).map(part => part.split('.'));
    return [...rows].sort((a, b) => {
      for (const [key, direction] of keys) {
        const x = a[key] === true ? 1 : a[key] === false ? 0 : a[key];
        const y = b[key] === true ? 1 : b[key] === false ? 0 : b[key];
        if (x < y) return direction === 'desc' ? 1 : -1;
        if (x > y) return direction === 'desc' ? -1 : 1;
      }
      return 0;
    });
  };
  const page = (rows, query) => {
    const offset = Number(query.get('offset') || 0);
    return query.has('limit') ? rows.slice(offset, offset + Number(query.get('limit'))) : rows.slice(offset);
  };
  const tables = {
    dua_conversations: conversations,
    dua_messages: messages,
    dua_conversation_agents: conversationAgents,
    dua_agents: customAgents,
  };
  const restControls = new Set(['select', 'order', 'limit', 'offset', 'on_conflict']);
  const conversationAgentColumns = new Set(['conversation_id', 'agent_id', 'owner_id', 'added_at']);
  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/`), (url, init) => {
    const parsed = new URL(url);
    const owner = ownerOf(init);
    const method = init.method || 'GET';
    if (parsed.pathname === '/rest/v1/rpc/dua_search_messages' && method === 'POST') {
      const body = JSON.parse(init.body);
      const q = String(body.p_query || '').trim().toLowerCase();
      const terms = q.split(/\s+/).filter(Boolean);
      const includeArchived = body.p_include_archived === true;
      const limit = Math.min(Math.max(Number(body.p_limit || 20), 1), 101);
      const offset = Math.min(Math.max(Number(body.p_offset || 0), 0), 10000);
      const matches = [];
      for (const m of messages) {
        if (m.owner_id !== owner) continue;
        const conv = conversations.find(c => c.id === m.conversation_id && c.owner_id === owner);
        if (!conv) continue;
        if (!includeArchived && conv.archived_at) continue;
        const text = String(m.content || '');
        const lower = text.toLowerCase();
        if (!terms.length || !terms.every(term => lower.includes(term))) continue;
        const count = terms.reduce((sum, term) => sum + (lower.split(term).length - 1), 0);
        const snippet = terms.reduce(
          (acc, term) => acc.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig'), hit => `<mark>${hit}</mark>`),
          text,
        );
        matches.push({
          message_id: m.id,
          conversation_id: conv.id,
          conversation_title: conv.title,
          conversation_agent_id: conv.agent_id,
          conversation_archived_at: conv.archived_at ?? null,
          role: m.role,
          agent_id: m.agent_id ?? null,
          snippet,
          rank: count / Math.max(text.length, 1),
          created_at: m.created_at,
        });
      }
      matches.sort((a, b) => (b.rank - a.rank) || (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
      return Response.json(matches.slice(offset, offset + limit));
    }
    const table = parsed.pathname.split('/').pop();
    const rows = tables[table] || [];
    const query = parsed.searchParams;
    if (table === 'dua_conversation_agents') {
      for (const name of query.keys()) {
        if (!conversationAgentColumns.has(name) && !restControls.has(name)) {
          return Response.json({ message: `column ${name} does not exist`, code: '42703' }, { status: 400 });
        }
      }
    }
    if (method === 'GET') return Response.json(page(sort(filter(rows, query, owner), query.get('order')), query));
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.owner_id !== owner) return Response.json({ message: 'row-level security' }, { status: 403 });
      if (table === 'dua_conversation_agents') {
        const existing = conversationAgents.find(r => r.conversation_id === body.conversation_id && r.agent_id === body.agent_id && r.owner_id === body.owner_id);
        if (existing) {
          if (/ignore-duplicates/.test(new Headers(init.headers).get('prefer'))) return Response.json([], { status: 201 });
          return Response.json({ message: 'duplicate' }, { status: 409 });
        }
        const row = { conversation_id: body.conversation_id, agent_id: body.agent_id, owner_id: body.owner_id, added_at: stamp() };
        conversationAgents.push(row);
        return Response.json([row], { status: 201 });
      }
      const row = { id: body.id || crypto.randomUUID(), agent_id: 'dua-ai', title: 'New chat', pinned: false,
        archived_at: null, last_message_preview: '', last_message_at: stamp(), created_at: stamp(), ...body };
      if (rows.some(existing => existing.id === row.id)) {
        if (query.get('on_conflict') === 'id' && /ignore-duplicates/.test(new Headers(init.headers).get('prefer'))) return Response.json([], { status: 201 });
        return Response.json({ message: 'duplicate' }, { status: 409 });
      }
      rows.push(row);
      if (table === 'dua_messages') {
        const conv = conversations.find(c => c.id === row.conversation_id && c.owner_id === row.owner_id);
        // Mirrors dua_messages_touch_conversation (202611260002): recency is the max, and the preview
        // only follows a row at least as new as last_message_at.
        if (conv) {
          if (row.created_at >= conv.last_message_at) conv.last_message_preview = (row.content || '').replace(/\s+/g, ' ').slice(0, 200);
          if (row.created_at > conv.last_message_at) conv.last_message_at = row.created_at;
        }
      }
      return Response.json([row], { status: 201 });
    }
    if (method === 'PATCH') {
      const changed = filter(rows, query, owner);
      for (const row of changed) Object.assign(row, JSON.parse(init.body));
      return Response.json(changed);
    }
    if (method === 'DELETE') {
      const removed = filter(rows, query, owner);
      for (const row of removed) {
        rows.splice(rows.indexOf(row), 1);
        if (table === 'dua_conversations') {
          for (let i = messages.length - 1; i >= 0; i--) if (messages[i].conversation_id === row.id) messages.splice(i, 1);
          for (let i = conversationAgents.length - 1; i >= 0; i--) if (conversationAgents[i].conversation_id === row.id) conversationAgents.splice(i, 1);
        }
      }
      return Response.json(removed);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];
  const addConversation = (fields = {}) => {
    const row = { id: crypto.randomUUID(), owner_id: UID, agent_id: 'dua-ai', title: 'New chat', pinned: false,
      archived_at: null, last_message_preview: '', last_message_at: stamp(), created_at: stamp(), ...fields };
    conversations.push(row);
    return row;
  };
  const addMessage = (conversation, fields = {}) => {
    const row = { id: crypto.randomUUID(), owner_id: conversation.owner_id, conversation_id: conversation.id, agent_id: null,
      role: 'user', content: 'hello', model: null, token_count: null, usage: null, created_at: stamp(), ...fields };
    messages.push(row);
    return row;
  };
  const addConversationAgent = (conversationId, agentId) => {
    const row = { conversation_id: conversationId, agent_id: agentId, owner_id: UID, added_at: stamp() };
    conversationAgents.push(row);
    return row;
  };
  return { conversations, messages, conversationAgents, customAgents, routes, addConversation, addMessage, addConversationAgent };
}

test('conversations: create, list, pin and delete round-trip with the documented shapes', async () => {
  const db = database();
  const fetcher = router(db.routes);

  const created = await handleService(call('POST', '/api/conversations', { title: '  Trip plan  ', agentId: 'dua-ai' }), { env, fetcher });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get('cache-control'), 'no-store');
  const { conversation } = await created.json();
  assert.deepEqual(Object.keys(conversation).sort(), ['agentId', 'archived', 'archivedAt', 'createdAt', 'id', 'kind', 'lastMessageAt', 'lastMessagePreview', 'mine', 'ownerId', 'peerId', 'pinned', 'title']);
  assert.equal(conversation.archived, false);
  assert.equal(conversation.archivedAt, null);
  assert.equal(conversation.mine, true);
  assert.equal(conversation.kind, 'chat');
  assert.equal(conversation.peerId, null);
  assert.equal(conversation.title, 'Trip plan');
  assert.equal(conversation.agentId, 'dua-ai');
  assert.equal(conversation.pinned, false);
  assert.equal(db.conversations[0].owner_id, UID);

  const defaults = await (await handleService(call('POST', '/api/conversations', {}), { env, fetcher })).json();
  assert.equal(defaults.conversation.title, 'New chat');
  assert.equal(defaults.conversation.agentId, 'dua-ai');

  const pinned = await handleService(call('PUT', `/api/conversations/${conversation.id}/pin`, { pinned: true }), { env, fetcher });
  assert.equal(pinned.status, 200);
  assert.equal((await pinned.json()).conversation.pinned, true);

  const listed = await (await handleService(call('GET', '/api/conversations'), { env, fetcher })).json();
  assert.deepEqual(listed.conversations.map(item => item.id), [conversation.id, defaults.conversation.id], 'pinned first, then most recent');
  assert.equal(listed.limit, 50);
  assert.equal(listed.offset, 0);
  assert.equal(listed.hasMore, false);

  const deleted = await handleService(call('DELETE', `/api/conversations/${conversation.id}`), { env, fetcher });
  assert.equal(deleted.status, 204);
  assert.equal(db.conversations.length, 1);
  const missing = await handleService(call('DELETE', `/api/conversations/${conversation.id}`), { env, fetcher });
  assert.equal(missing.status, 404);
});

test('the list query is owner-filtered, ordered pinned then recent, and pages with hasMore', async () => {
  const db = database();
  for (let i = 0; i < 5; i++) db.addConversation({ title: `Chat ${i}` });
  db.addConversation({ title: 'Other owner', owner_id: OTHER });
  const fetcher = router(db.routes);

  const first = await (await handleService(call('GET', '/api/conversations?limit=2'), { env, fetcher })).json();
  assert.deepEqual(first.conversations.map(item => item.title), ['Chat 4', 'Chat 3']);
  assert.equal(first.hasMore, true);
  const last = await (await handleService(call('GET', '/api/conversations?limit=2&offset=4'), { env, fetcher })).json();
  assert.deepEqual(last.conversations.map(item => item.title), ['Chat 0']);
  assert.equal(last.hasMore, false);

  const query = new URL(fetcher.find(SUPA + '/rest/v1/dua_conversations').at(-1).url).searchParams;
  assert.equal(query.get('owner_id'), 'eq.' + UID);
  assert.equal(query.get('order'), 'pinned.desc,last_message_at.desc,id.desc');
  assert.equal(query.get('limit'), '3', 'one extra row decides hasMore');
  assert.equal(query.get('offset'), '4');

  for (const bad of ['limit=0', 'limit=101', 'limit=abc', 'offset=-1', 'offset=10001', 'limit=1.5', 'kind=dm', 'kind=other']) {
    const response = await handleService(call('GET', '/api/conversations?' + bad), { env, fetcher });
    assert.equal(response.status, 400, bad);
    if (bad.startsWith('kind=')) assert.deepEqual(await response.json(), { error: 'Invalid kind.' }, bad);
  }

  const chatKind = await handleService(call('GET', '/api/conversations?kind=chat'), { env, fetcher });
  assert.equal(chatKind.status, 200);
  assert.equal((await chatKind.json()).conversations.length, 5);
});

test('q searches titles literally: %, _ and \\ are escaped and * is dropped', async () => {
  assert.equal(searchPattern(null), '');
  assert.equal(searchPattern('   '), '');
  assert.equal(searchPattern('***'), '');
  assert.equal(searchPattern(' Trip '), '*Trip*');
  assert.equal(searchPattern('100%_a\\b*'), '*100\\%\\_a\\\\b*');
  assert.equal(searchPattern('x'.repeat(101)), null);

  const db = database();
  db.addConversation({ title: 'Budget 100% done' });
  db.addConversation({ title: 'Budget 1000 items' });
  db.addConversation({ title: 'snake_case notes' });
  db.addConversation({ title: 'snakeXcase notes' });
  const fetcher = router(db.routes);
  const titles = async q => (await (await handleService(call('GET', '/api/conversations?q=' + encodeURIComponent(q)), { env, fetcher })).json())
    .conversations.map(item => item.title).sort();
  assert.deepEqual(await titles('100%'), ['Budget 100% done']);
  assert.deepEqual(await titles('snake_case'), ['snake_case notes']);
  assert.deepEqual(await titles('BUDGET'), ['Budget 100% done', 'Budget 1000 items']);
  assert.equal(new URL(fetcher.find(SUPA + '/rest/v1/dua_conversations').at(-1).url).searchParams.get('title'), 'ilike.*BUDGET*');
  assert.equal((await handleService(call('GET', '/api/conversations?q=' + 'x'.repeat(101)), { env, fetcher })).status, 400);
});

test('POST with a client id is idempotent and never returns another owner\'s row', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const first = await handleService(call('POST', '/api/conversations', { id: C1.toUpperCase(), title: 'First' }), { env, fetcher });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).conversation.id, C1);
  const retry = await handleService(call('POST', '/api/conversations', { id: C1, title: 'Retry' }), { env, fetcher });
  assert.equal(retry.status, 201);
  assert.equal((await retry.json()).conversation.title, 'First', 'the saved row is returned unchanged');
  assert.equal(db.conversations.length, 1);
  const insert = fetcher.find(SUPA + '/rest/v1/dua_conversations').find(c => c.method === 'POST');
  assert.equal(new URL(insert.url).searchParams.get('on_conflict'), 'id');
  assert.match(insert.headers.get('prefer'), /resolution=ignore-duplicates/);

  db.addConversation({ id: C2, owner_id: OTHER, title: 'Not yours' });
  const taken = await handleService(call('POST', '/api/conversations', { id: C2 }), { env, fetcher });
  assert.equal(taken.status, 409);
  assert.doesNotMatch(await taken.text(), /Not yours/);
});

test('the owner comes from the verified session, never from the request body', async () => {
  const db = database();
  const fetcher = router(db.routes);
  await handleService(call('POST', '/api/conversations', { owner_id: OTHER, ownerId: OTHER, title: 'Mine' }), { env, fetcher });
  assert.equal(db.conversations[0].owner_id, UID);
  assert.deepEqual(Object.keys(fetcher.find(SUPA + '/rest/v1/').at(-1).json).sort(), ['owner_id', 'title']);
});

test('invalid create and pin bodies are refused before any database call', async () => {
  const fetcher = router([]);
  const cases = [
    ['POST', '/api/conversations', { id: 'not-a-uuid' }, 'Invalid id.'],
    ['POST', '/api/conversations', { title: '   ' }, 'Invalid title.'],
    ['POST', '/api/conversations', { title: 'x'.repeat(201) }, 'Invalid title.'],
    ['POST', '/api/conversations', { title: 7 }, 'Invalid title.'],
    ['POST', '/api/conversations', { agentId: 'Dua AI' }, 'Invalid agentId.'],
    ['POST', '/api/conversations', [], 'Invalid request.'],
    ['POST', '/api/conversations', '{oops', 'Invalid request.'],
    ['PUT', `/api/conversations/${C1}/pin`, { pinned: 'yes' }, 'Invalid pinned.'],
    ['PUT', `/api/conversations/${C1}/pin`, {}, 'Invalid pinned.'],
    ['PUT', `/api/conversations/${C1}/pin`, null, 'Invalid pinned.'],
  ];
  for (const [method, path, body, message] of cases) {
    const response = await handleService(call(method, path, body), { env, fetcher });
    assert.equal(response.status, 400, `${method} ${path} ${JSON.stringify(body)}`);
    assert.equal((await response.json()).error, message);
  }
  const large = await handleService(call('POST', '/api/conversations', { title: 'x'.repeat(17 * 1024) }), { env, fetcher });
  assert.equal(large.status, 413);
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('pin and delete only touch the caller\'s own conversation', async () => {
  const db = database();
  db.addConversation({ id: C1, owner_id: OTHER, title: 'Other' });
  const fetcher = router(db.routes);
  assert.equal((await handleService(call('PUT', `/api/conversations/${C1}/pin`, { pinned: true }), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('DELETE', `/api/conversations/${C1}`), { env, fetcher })).status, 404);
  assert.equal(db.conversations[0].pinned, false);
  assert.equal(db.conversations.length, 1);
  for (const request of fetcher.find(SUPA + '/rest/v1/')) assert.equal(new URL(request.url).searchParams.get('owner_id'), 'eq.' + UID);
});

test('messages: owner-checked, oldest-first pages with a before cursor and hasMore', async () => {
  const db = database();
  const mine = db.addConversation({ id: C1 });
  const theirs = db.addConversation({ id: C2, owner_id: OTHER });
  const rows = [1, 2, 3, 4, 5].map(n => db.addMessage(mine, { content: 'm' + n, role: n % 2 ? 'user' : 'assistant' }));
  db.addMessage(theirs, { content: 'secret' });
  const fetcher = router(db.routes);

  const page = await handleService(call('GET', `/api/conversations/${C1}/messages?limit=2`), { env, fetcher });
  assert.equal(page.status, 200);
  const body = await page.json();
  assert.deepEqual(body.messages.map(m => m.content), ['m4', 'm5']);
  assert.equal(body.hasMore, true);
  assert.deepEqual(Object.keys(body.messages[0]).sort(), ['agentId', 'content', 'conversationId', 'createdAt', 'id', 'model', 'role', 'senderId', 'sources', 'status', 'tokenCount', 'usage']);
  assert.equal(body.messages[0].sources, null);
  assert.equal(body.messages[0].status, 'completed');
  assert.equal(body.messages[0].tokenCount, null);

  const older = await (await handleService(call('GET', `/api/conversations/${C1}/messages?limit=2&before=${encodeURIComponent(body.messages[0].createdAt)}`), { env, fetcher })).json();
  assert.deepEqual(older.messages.map(m => m.content), ['m2', 'm3']);
  const oldest = await (await handleService(call('GET', `/api/conversations/${C1}/messages?limit=2&before=${encodeURIComponent(rows[1].created_at)}`), { env, fetcher })).json();
  assert.deepEqual(oldest.messages.map(m => m.content), ['m1']);
  assert.equal(oldest.hasMore, false);

  const query = new URL(fetcher.find(SUPA + '/rest/v1/dua_messages').at(-1).url).searchParams;
  assert.equal(query.get('owner_id'), 'eq.' + UID);
  assert.equal(query.get('order'), 'created_at.desc,id.desc');
  // before-only requests are byte-identical to the pre-beforeId shape.
  assert.equal(fetcher.find(SUPA + '/rest/v1/dua_messages').at(-1).url,
    `${SUPA}/rest/v1/dua_messages?select=id,conversation_id,agent_id,role,content,model,token_count,usage,status,sources,created_at&conversation_id=eq.${C1}&owner_id=eq.${UID}&created_at=lt.${encodeURIComponent(rows[1].created_at)}&order=created_at.desc,id.desc&limit=3`);

  const other = await handleService(call('GET', `/api/conversations/${C2}/messages`), { env, fetcher });
  assert.equal(other.status, 404);
  assert.doesNotMatch(await other.text(), /secret/);

  for (const bad of ['limit=0', 'limit=501', 'before=yesterday', 'before=2026-11-19', 'before=2026-13-45T99:00:00Z']) {
    assert.equal((await handleService(call('GET', `/api/conversations/${C1}/messages?` + bad), { env, fetcher })).status, 400, bad);
  }
});

test('non-UUID ids and unknown paths are 404; wrong methods are 405', async () => {
  const fetcher = router([]);
  for (const path of ['/api/conversations/abc', '/api/conversations/%2e%2e', `/api/conversations/${C1}/title`, `/api/conversations/${C1}/pin/x`, '/api/conversations/x/messages']) {
    const method = path.endsWith('/messages') ? 'GET' : 'DELETE';
    assert.equal((await handleService(call(method, path), { env, fetcher })).status, 404, path);
  }
  const wrong = [['PUT', '/api/conversations'], ['DELETE', '/api/conversations'], ['GET', `/api/conversations/${C1}`],
    ['PUT', `/api/conversations/${C1}/messages`], ['GET', `/api/conversations/${C1}/pin`], ['POST', `/api/conversations/${C1}/pin`]];
  for (const [method, path] of wrong) {
    const response = await handleService(call(method, path, method === 'GET' ? undefined : {}), { env, fetcher });
    assert.equal(response.status, 405, `${method} ${path}`);
  }
  // The members and DM routes were removed with the friends part: they are unknown paths now.
  const removed = [['PUT', `/api/conversations/${C1}/members`], ['GET', `/api/conversations/${C1}/members/${C2}`]];
  for (const [method, path] of removed) {
    const response = await handleService(call(method, path, method === 'GET' ? undefined : {}), { env, fetcher });
    assert.equal(response.status, 404, `${method} ${path}`);
  }
  assert.equal(fetcher.calls.length, 0, 'routing errors never verify the session or reach the database');
});

test('every database call uses the anon key and the user token, never the service-role key', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const created = await (await handleService(call('POST', '/api/conversations', { id: C1 }), { env, fetcher })).json();
  await handleService(call('GET', '/api/conversations?q=a'), { env, fetcher });
  await handleService(call('GET', `/api/conversations/${created.conversation.id}/messages`), { env, fetcher });
  await handleService(call('PUT', `/api/conversations/${C1}/pin`, { pinned: true }), { env, fetcher });
  await handleService(call('DELETE', `/api/conversations/${C1}`), { env, fetcher });
  const rest = fetcher.find(SUPA + '/rest/v1/');
  assert.ok(rest.length >= 5);
  for (const request of rest) {
    assert.equal(request.headers.get('apikey'), env.SUPABASE_ANON_KEY);
    assert.equal(request.headers.get('authorization'), 'Bearer user-token');
    assert.doesNotMatch(JSON.stringify([...request.headers]), /sb_secret_/);
  }
  assert.equal(fetcher.find(SUPA + '/rest/v1/rpc').length, 0);

  const secretOnly = await handleService(call('GET', '/api/conversations'), { env: { ...env, SUPABASE_ANON_KEY: env.SUPABASE_SERVICE_ROLE_KEY }, fetcher: router([]) });
  assert.equal(secretOnly.status, 503);
});

test('Android Bearer + X-Dua-Native requests work; missing, foreign or expired sessions are refused', async () => {
  const db = database();
  db.addConversation({ title: 'Phone chat' });
  const fetcher = router(db.routes);
  const native = await handleService(call('GET', '/api/conversations', undefined, { headers: { 'x-dua-native': '1' } }), { env, fetcher });
  assert.equal(native.status, 200);
  assert.deepEqual((await native.json()).conversations.map(item => item.title), ['Phone chat']);

  assert.equal((await handleService(call('GET', '/api/conversations', undefined, { token: '' }), { env, fetcher })).status, 401);
  const foreign = router(db.routes, { email: 'someone@else.com' });
  assert.equal((await handleService(call('GET', '/api/conversations'), { env, fetcher: foreign })).status, 403);
  // No database call at all: the friend-circle lookup (dua_members) was removed with the friends part.
  assert.deepEqual(foreign.find(SUPA + '/rest/v1/').map(call => call.url.split('?')[0]), []);
  assert.equal((await handleService(call('GET', '/api/conversations'), { env: { ...env, DUA_ALLOWED_EMAIL: '' }, fetcher })).status, 503);
});

test('upstream failures map to safe messages without leaking upstream text', async () => {
  for (const [status, expected] of [[401, 401], [403, 403], [404, 503], [429, 429], [500, 502]]) {
    const fetcher = router([[SUPA + '/rest/v1/', () => Response.json({ message: 'internal detail xyz' }, { status })]]);
    const response = await handleService(call('GET', '/api/conversations'), { env, fetcher });
    assert.equal(response.status, expected, String(status));
    assert.doesNotMatch(await response.text(), /internal detail/);
  }
});

test('validateChat validates conversation_id, conversationId, agent_id and conflicts with persistence', () => {
  const base = { model: 'Dua', messages: [{ role: 'user', text: 'Hello' }] };
  assert.equal(validateChat({ ...base, conversation_id: C1 }), null);
  assert.equal(validateChat({ ...base, conversationId: C1.toUpperCase() }), null);
  assert.equal(validateChat({ ...base, conversation_id: 'bad-id' })?.[0], 'Invalid conversation_id.');
  assert.equal(validateChat({ ...base, conversationId: '123' })?.[0], 'Invalid conversation_id.');
  assert.equal(validateChat({ ...base, agent_id: 'dua-ai' }), null);
  assert.equal(validateChat({ ...base, agentId: 'dua-ai' }), null);
  assert.equal(validateChat({ ...base, agent_id: 'Invalid Agent!' })?.[0], 'Invalid agent_id.');
  assert.equal(validateChat({ ...base, conversation_id: C1, persistence: {} })?.[0], 'Choose conversation_id or persistence, not both.');
});

test('POST /api/chat with conversation_id persists user turn before stream and assistant turn on done', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Trip Planning', agent_id: 'dua-ai' });
  const geminiRoutes = [
    [url => url.includes(':streamGenerateContent'), () => sseResponse([
      sse({ candidates: [{ content: { parts: [{ text: 'Paris is ' }] } }] }),
      sse({ candidates: [{ content: { parts: [{ text: 'wonderful!' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 } }),
    ])],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  const reqBody = {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Where should we go?' }],
    conversation_id: conv.id,
    stream: true,
  };

  const response = await handleService(call('POST', '/api/chat', reqBody), { env, fetcher });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const events = await readEvents(response);
  assert.deepEqual(events, [
    { type: 'text', delta: 'Paris is ' },
    { type: 'text', delta: 'wonderful!' },
    { type: 'done', truncated: false, usage: { inputTokens: 12, outputTokens: 6 } },
  ]);

  // Verify both user message and assistant message are saved in dua_messages
  assert.equal(db.messages.length, 2);
  const [userMsg, assistantMsg] = db.messages;
  assert.equal(userMsg.conversation_id, conv.id);
  assert.equal(userMsg.owner_id, UID);
  assert.equal(userMsg.role, 'user');
  assert.equal(userMsg.content, 'Where should we go?');
  assert.equal(userMsg.agent_id, null);

  assert.equal(assistantMsg.conversation_id, conv.id);
  assert.equal(assistantMsg.owner_id, UID);
  assert.equal(assistantMsg.role, 'assistant');
  assert.equal(assistantMsg.content, 'Paris is wonderful!');
  assert.equal(assistantMsg.agent_id, 'dua-ai');
  assert.equal(assistantMsg.model, env.GEMINI_MODEL, 'the real provider model id is stored, not the picker label');
  assert.equal(assistantMsg.token_count, 18);
  assert.deepEqual(assistantMsg.usage, { inputTokens: 12, outputTokens: 6 });

  // Conversation preview and last_message_at were touched by trigger emulation
  assert.equal(conv.last_message_preview, 'Paris is wonderful!');

  // The user turn is written after every preflight check but before generation starts.
  const userSave = fetcher.calls.findIndex(c => c.method === 'POST' && c.url.includes('/rest/v1/dua_messages') && c.json?.role === 'user');
  const generation = fetcher.calls.findIndex(c => c.url.includes(':streamGenerateContent'));
  assert.ok(userSave >= 0 && generation > userSave, 'user turn saved before generation');

  // Verify GET /api/conversations/:id/messages returns both in order
  const listRes = await handleService(call('GET', `/api/conversations/${conv.id}/messages`), { env, fetcher });
  assert.equal(listRes.status, 200);
  const { messages } = await listRes.json();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[0].content, 'Where should we go?');
  assert.equal(messages[1].role, 'assistant');
  assert.equal(messages[1].content, 'Paris is wonderful!');
  assert.equal(messages[1].tokenCount, 18);
});

test('POST /api/chat with conversation_id persists both turns in non-streaming mode', async () => {
  const db = database();
  const conv = db.addConversation({ id: C2, title: 'Quick Q', agent_id: 'dua-ai' });
  const geminiRoutes = [
    [url => url.includes(':generateContent'), () => Response.json({
      candidates: [{ content: { parts: [{ text: 'Direct answer.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 }
    })],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  const reqBody = {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Quick question?' }],
    conversation_id: conv.id,
    stream: false,
  };

  const response = await handleService(call('POST', '/api/chat', reqBody), { env, fetcher });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.text, 'Direct answer.');

  assert.equal(db.messages.length, 2);
  assert.equal(db.messages[0].role, 'user');
  assert.equal(db.messages[0].content, 'Quick question?');
  assert.equal(db.messages[1].role, 'assistant');
  assert.equal(db.messages[1].content, 'Direct answer.');
  assert.equal(db.messages[1].agent_id, 'dua-ai');
  assert.equal(conv.last_message_preview, 'Direct answer.');
});

test('POST /api/chat fails fast with 404 when conversation_id does not exist or belongs to another owner', async () => {
  const db = database();
  db.addConversation({ id: C1, owner_id: OTHER });
  const fetcher = router(db.routes);

  const missing = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Hello' }],
    conversation_id: C2,
  }), { env, fetcher });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'That conversation was not found.');

  const foreign = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Hello' }],
    conversation_id: C1,
  }), { env, fetcher });
  assert.equal(foreign.status, 404);
  assert.equal(db.messages.length, 0, 'no messages written on 404');
});

test('POST /api/chat stream failure keeps user message but skips assistant message', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const geminiRoutes = [
    [url => url.includes(':streamGenerateContent'), () => new Response('invalid sse', { status: 500 })],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  const response = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Will this fail?' }],
    conversation_id: conv.id,
    stream: true,
  }), { env, fetcher });
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  assert.equal(events[0].type, 'error');

  // User message was saved before the stream failed, but no assistant message
  assert.equal(db.messages.length, 1);
  assert.equal(db.messages[0].role, 'user');
  assert.equal(db.messages[0].content, 'Will this fail?');
});

// ─── Phase 4A: Multi-Agent Group Chat & @mention Tests ───────────────────────

test('Phase 4A: parseMentions correctly extracts agent IDs and names', () => {
  const candidates = [
    { id: 'dua-ai', name: 'Dua AI' },
    { id: 'research-bot', name: 'Research Bot' },
    { id: 'code-assistant', name: 'Code Assistant' },
    { id: 'frontend-dev', name: 'Frontend Developer' },
  ];

  // Matches @slug and @Name case-insensitively
  const r1 = parseMentions('Hello @dua-ai and @CodeAssistant please review', candidates);
  assert.equal(r1.length, 2);
  assert.equal(r1[0].id, 'dua-ai');
  assert.equal(r1[1].id, 'code-assistant');

  // Matches @Name without hyphens/spaces
  const r2 = parseMentions('Can @FrontendDeveloper build this UI?', candidates);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].id, 'frontend-dev');

  // Ignores email addresses (preceded by alphanumeric chars)
  const r3 = parseMentions('Send feedback to test@example.com or ping @dua-ai', candidates);
  assert.equal(r3.length, 1);
  assert.equal(r3[0].id, 'dua-ai');

  // Deduplicates repeated mentions
  const r4 = parseMentions('@dua-ai hello @dua-ai are you there?', candidates);
  assert.equal(r4.length, 1);
  assert.equal(r4[0].id, 'dua-ai');

  // Unmatched mention returns empty
  const r5 = parseMentions('Hello @unknown-agent', candidates);
  assert.equal(r5.length, 0);

  // No @mention returns empty
  assert.deepEqual(parseMentions('Plain message without tags', candidates), []);
});

test('Phase 4A: /api/conversations/:id/agents CRUD round-trip', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const fetcher = router(db.routes);

  // 1. Initial list is empty
  const emptyRes = await handleService(call('GET', `/api/conversations/${conv.id}/agents`), { env, fetcher });
  assert.equal(emptyRes.status, 200);
  assert.deepEqual((await emptyRes.json()).agents, []);

  // 2. Add an official agent
  const addRes1 = await handleService(call('POST', `/api/conversations/${conv.id}/agents`, { agentId: 'dua-ai' }), { env, fetcher });
  assert.equal(addRes1.status, 201);
  const { agent: agent1 } = await addRes1.json();
  assert.equal(agent1.agentId, 'dua-ai');
  assert.equal(agent1.conversationId, conv.id);
  // 202612180001: the upsert names no on_conflict columns, so PostgREST uses the primary key, old or new.
  const addCall = fetcher.calls.find(c => c.method === 'POST' && c.url.includes('/rest/v1/dua_conversation_agents'));
  assert.ok(!new URL(addCall.url).searchParams.has('on_conflict'), 'add-agent must upsert on the primary key');
  assert.match(addCall.headers.get('prefer'), /resolution=ignore-duplicates/);

  // 3. Add a custom agent that exists in dua_agents
  db.customAgents.push({ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: '' });
  const addRes2 = await handleService(call('POST', `/api/conversations/${conv.id}/agents`, { agentId: 'code-helper' }), { env, fetcher });
  assert.equal(addRes2.status, 201);

  // 4. Reject nonexistent agent
  const badAgentRes = await handleService(call('POST', `/api/conversations/${conv.id}/agents`, { agentId: 'nonexistent-agent' }), { env, fetcher });
  assert.equal(badAgentRes.status, 404);

  // 5. List now has both agents
  const listRes = await handleService(call('GET', `/api/conversations/${conv.id}/agents`), { env, fetcher });
  assert.equal(listRes.status, 200);
  const { agents } = await listRes.json();
  assert.equal(agents.length, 2);
  assert.deepEqual(agents.map(a => a.agentId), ['dua-ai', 'code-helper']);

  // 6. Delete agent from conversation
  const delRes = await handleService(call('DELETE', `/api/conversations/${conv.id}/agents/code-helper`), { env, fetcher });
  assert.equal(delRes.status, 204);

  // 7. Verify deletion
  const listResAfter = await handleService(call('GET', `/api/conversations/${conv.id}/agents`), { env, fetcher });
  assert.equal((await listResAfter.json()).agents.length, 1);

  // 8. Delete nonexistent agent returns 404
  const delMissingRes = await handleService(call('DELETE', `/api/conversations/${conv.id}/agents/code-helper`), { env, fetcher });
  assert.equal(delMissingRes.status, 404);
});

test('Phase 4A: Multi-Agent streaming chat tags events with agentId and saves turns', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, agent_id: 'dua-ai' });
  db.customAgents.push({ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: '' });
  db.addConversationAgent(conv.id, 'dua-ai');
  db.addConversationAgent(conv.id, 'code-helper');

  const geminiRoutes = [
    [url => url.includes(':streamGenerateContent'), () => sseResponse([
      sse({ candidates: [{ content: { parts: [{ text: 'Answer chunk' }] } }] }),
      sse({ usageMetadata: { totalTokenCount: 15 } }),
    ])],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  // User mentions both agents in the prompt
  const response = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: '@DuaAI and @CodeHelper please give your views' }],
    conversation_id: conv.id,
    stream: true,
  }), { env, fetcher });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');

  const events = await readEvents(response);
  // Verify tagged events
  const textEvents = events.filter(e => e.type === 'text');
  assert.ok(textEvents.length >= 2, 'Expected text events from multiple agents');
  assert.ok(textEvents.some(e => e.agentId === 'dua-ai'));
  assert.ok(textEvents.some(e => e.agentId === 'code-helper'));

  const agentDoneEvents = events.filter(e => e.type === 'agent_done');
  assert.equal(agentDoneEvents.length, 2);
  assert.ok(agentDoneEvents.some(e => e.agentId === 'dua-ai'));
  assert.ok(agentDoneEvents.some(e => e.agentId === 'code-helper'));

  // Final stream done
  assert.ok(events.some(e => e.type === 'done'));

  // Verify that dua_messages contains 1 user turn + 2 separate assistant turns (one for each agent)
  assert.equal(db.messages.length, 3);
  assert.equal(db.messages[0].role, 'user');
  assert.equal(db.messages[1].role, 'assistant');
  assert.equal(db.messages[2].role, 'assistant');
  const agentIds = [db.messages[1].agent_id, db.messages[2].agent_id].sort();
  assert.deepEqual(agentIds, ['code-helper', 'dua-ai']);
});

test('Phase 4A: group chat without a mention dispatches every assigned agent', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, agent_id: 'dua-ai' });
  db.customAgents.push({ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: '' });
  db.addConversationAgent(conv.id, 'dua-ai');
  db.addConversationAgent(conv.id, 'code-helper');

  let callCount = 0;
  const geminiRoutes = [
    [url => url.includes(':generateContent'), () => {
      callCount++;
      return Response.json({
        candidates: [{ content: { parts: [{ text: `Answer from agent ${callCount}` }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 }
      });
    }],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  const response = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Please both weigh in on this plan' }],
    conversation_id: conv.id,
    stream: false,
  }), { env, fetcher });

  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.replies.length, 2);
  assert.deepEqual(data.replies.map(reply => reply.agentId), ['dua-ai', 'code-helper']);
  assert.equal(db.messages.length, 3);
  assert.deepEqual([db.messages[1].agent_id, db.messages[2].agent_id], ['dua-ai', 'code-helper']);

  const membershipRead = fetcher.calls.find(call => call.method === 'GET' && call.url.includes('/rest/v1/dua_conversation_agents'));
  assert.ok(membershipRead, 'group chat must read dua_conversation_agents');
  assert.ok(membershipRead.url.includes(`conversation_id=eq.${conv.id}`));
  assert.equal(/[?&]id=/.test(membershipRead.url), false);

  const rejected = await fetcher(`${SUPA}/rest/v1/dua_conversation_agents?select=agent_id&id=eq.${conv.id}&owner_id=eq.${UID}`, {
    method: 'GET',
    headers: { authorization: 'Bearer user-token' },
  });
  assert.equal(rejected.status, 400);
});

test('Phase 4A: Multi-Agent non-streaming chat returns replies and saves turns', async () => {
  const db = database();
  const conv = db.addConversation({ id: C2, title: 'Group Chat', agent_id: 'dua-ai' });
  db.customAgents.push({ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: '' });
  db.addConversationAgent(conv.id, 'dua-ai');
  db.addConversationAgent(conv.id, 'code-helper');

  let callCount = 0;
  const geminiRoutes = [
    [url => url.includes(':generateContent'), () => {
      callCount++;
      return Response.json({
        candidates: [{ content: { parts: [{ text: `Answer from agent ${callCount}` }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 }
      });
    }],
  ];
  const fetcher = router([...db.routes, ...geminiRoutes]);

  const reqBody = {
    model: 'Dua',
    messages: [{ role: 'user', text: '@DuaAI and @CodeHelper answer together' }],
    conversation_id: conv.id,
    stream: false,
  };

  const response = await handleService(call('POST', '/api/chat', reqBody), { env, fetcher });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(Array.isArray(data.replies));
  assert.equal(data.replies.length, 2);
  assert.equal(data.replies[0].agentId, 'dua-ai');
  assert.equal(data.replies[1].agentId, 'code-helper');

  // Verify that dua_messages saved both assistant turns
  assert.equal(db.messages.length, 3);
  assert.equal(db.messages[0].role, 'user');
  assert.equal(db.messages[1].role, 'assistant');
  assert.equal(db.messages[2].role, 'assistant');
  assert.deepEqual([db.messages[1].agent_id, db.messages[2].agent_id].sort(), ['code-helper', 'dua-ai']);
  assert.equal(db.messages[1].model, env.GEMINI_MODEL);
  assert.equal(data.notice, undefined);
});

// ─── PR D fixes: orphans, save failures, model id, agent_id, token usage ─────

/** Fails POSTs of assistant rows to dua_messages; everything else goes to the in-memory database. */
const failAssistantSaves = [(url, init) => init.method === 'POST' && url.startsWith(`${SUPA}/rest/v1/dua_messages`) && JSON.parse(init.body).role === 'assistant',
  () => Response.json({ message: 'boom' }, { status: 500 })];
const SAVE_NOTICE = 'This reply could not be saved to the conversation. Copy it if you need it, then retry.';

test('PR D: a chat refused by a preflight check writes no orphan user message', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const fetcher = router(db.routes);
  const body = { model: 'Dua', messages: [{ role: 'user', text: 'Hello?' }], conversation_id: conv.id };

  const unconfigured = await handleService(call('POST', '/api/chat', body), { env: { ...env, GEMINI_API_KEY: '' }, fetcher });
  assert.equal(unconfigured.status, 503);
  assert.equal(db.messages.length, 0, 'no user row when the provider is not configured');

  const streamed = await handleService(call('POST', '/api/chat', { ...body, stream: true }), { env: { ...env, GEMINI_MODEL: '' }, fetcher });
  assert.equal(streamed.status, 503);
  assert.equal(db.messages.length, 0, 'no user row before a stream that never starts');
});

test('PR D: unknown agent_id is refused with 400; official and owner agents are accepted', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, agent_id: 'dua-ai' });
  db.customAgents.push({ id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: '' });
  const gemini = [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: 'Hi.' }] }, finishReason: 'STOP' }] })];
  const fetcher = router([...db.routes, gemini]);
  const body = { model: 'Dua', messages: [{ role: 'user', text: 'Hello' }], conversation_id: conv.id };

  const unknown = await handleService(call('POST', '/api/chat', { ...body, agent_id: 'ghost-agent' }), { env, fetcher });
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).error, 'Unknown agent_id.');
  assert.equal(db.messages.length, 0);

  const custom = await handleService(call('POST', '/api/chat', { ...body, agentId: 'code-helper' }), { env, fetcher });
  assert.equal(custom.status, 200);
  assert.equal(db.messages.at(-1).agent_id, 'code-helper');

  const official = await handleService(call('POST', '/api/chat', { ...body, agent_id: 'dua-ai' }), { env, fetcher });
  assert.equal(official.status, 200);
  assert.equal(db.messages.at(-1).agent_id, 'dua-ai');

  // The retired ids dua-work and dua-agent are unknown now, on old and new conversations alike.
  const fresh = db.addConversation({ id: C2, agent_id: 'dua-ai' });
  // Two calls only: the per-minute chat limit is shared with the tests that follow.
  for (const [retired, conversationId] of [['dua-work', conv.id], ['dua-agent', fresh.id]]) {
    const before = db.messages.length;
    const refused = await handleService(call('POST', '/api/chat', { ...body, conversation_id: conversationId, agent_id: retired }), { env, fetcher });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error, 'Unknown agent_id.');
    assert.equal(db.messages.length, before);
  }
});

test('PR D: a custom agent_id is not called unknown while dua_agents is unreadable (503, nothing written)', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const fetcher = router([[url => url.startsWith(`${SUPA}/rest/v1/dua_agents`), () => new Response(null, { status: 500 })], ...db.routes]);
  const res = await handleService(call('POST', '/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hello' }], conversation_id: conv.id, agent_id: 'code-helper' }), { env, fetcher });
  assert.equal(res.status, 503);
  assert.equal(db.messages.length, 0);
});

test('PR D: a streamed reply whose save fails still ends with notice then done', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const gemini = [url => url.includes(':streamGenerateContent'), () => sseResponse([
    sse({ candidates: [{ content: { parts: [{ text: 'Kept reply.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 } }),
  ])];
  const fetcher = router([failAssistantSaves, ...db.routes, gemini]);
  const response = await handleService(call('POST', '/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }], conversation_id: conv.id, stream: true }), { env, fetcher });
  assert.equal(response.status, 200);
  const events = await readEvents(response);
  assert.deepEqual(events, [
    { type: 'text', delta: 'Kept reply.' },
    { type: 'notice', message: SAVE_NOTICE },
    { type: 'done', truncated: false, usage: { inputTokens: 2, outputTokens: 2 } },
  ]);
  assert.equal(events.some(e => e.type === 'error'), false);
  assert.deepEqual(db.messages.map(m => m.role), ['user']);
});

test('PR D: a JSON reply whose save fails returns 200 with the text and a notice', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const gemini = [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: 'Still here.' }] }, finishReason: 'STOP' }] })];
  const fetcher = router([failAssistantSaves, ...db.routes, gemini]);
  const response = await handleService(call('POST', '/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }], conversation_id: conv.id }), { env, fetcher });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.text, 'Still here.');
  assert.equal(body.notice, SAVE_NOTICE);
  assert.deepEqual(db.messages.map(m => m.role), ['user']);
});

test('PR D: multi-agent JSON keeps every reply when the first agent save fails', async () => {
  const db = database();
  const conv = db.addConversation({ id: C2 });
  db.addConversationAgent(conv.id, 'dua-ai');
  db.addConversationAgent(conv.id, 'code-helper');
  let n = 0;
  const gemini = [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: `Reply ${++n}` }] }, finishReason: 'STOP' }] })];
  const fetcher = router([failAssistantSaves, ...db.routes, gemini]);
  const response = await handleService(call('POST', '/api/chat', { model: 'Dua', messages: [{ role: 'user', text: 'Both of you?' }], conversation_id: conv.id }), { env, fetcher });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.replies.length, 2);
  assert.ok(body.replies.every(reply => reply.text && reply.notice === SAVE_NOTICE));
  assert.equal(body.notice, SAVE_NOTICE);
});

test('PR D: usageTokenCount is the single token_count rule', () => {
  assert.equal(usageTokenCount({ totalTokens: 30, inputTokens: 1, outputTokens: 1 }), 30);
  assert.equal(usageTokenCount({ inputTokens: 12, outputTokens: 6 }), 18);
  assert.equal(usageTokenCount({ outputTokens: 4 }), 4);
  assert.equal(usageTokenCount({ inputTokens: 0, outputTokens: 0 }), null);
  assert.equal(usageTokenCount({ totalTokens: -1, inputTokens: 'x' }), null);
  assert.equal(usageTokenCount(null), null);
  assert.equal(usageTokenCount(undefined), null);
});

// ─── PR D-fix-2: beforeId tie-breaker and the preview guard migration ────────

test('PR D-fix-2: before + beforeId pages through messages that share one created_at', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const same = '2026-11-20T10:00:00.123456+00:00';
  const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000004'];
  ids.forEach((id, n) => db.addMessage(conv, { id, content: 't' + (n + 1), created_at: same }));
  const fetcher = router(db.routes);
  const get = path => handleService(call('GET', `/api/conversations/${C1}/messages?` + path), { env, fetcher }).then(r => r.json());

  const first = await get('limit=2');
  assert.deepEqual(first.messages.map(m => m.content), ['t3', 't4']);
  const cursor = first.messages[0];
  const tieOnly = await get(`limit=2&before=${encodeURIComponent(cursor.createdAt)}`);
  assert.deepEqual(tieOnly.messages, [], 'before alone skips same-time rows (the old caveat)');
  const next = await get(`limit=2&before=${encodeURIComponent(cursor.createdAt)}&beforeId=${cursor.id.toUpperCase()}`);
  assert.deepEqual(next.messages.map(m => m.content), ['t1', 't2']);
  assert.equal(next.hasMore, false);

  const query = new URL(fetcher.find(SUPA + '/rest/v1/dua_messages').at(-1).url).searchParams;
  assert.equal(query.get('or'), `(created_at.lt."${same}",and(created_at.eq."${same}",id.lt.${ids[2]}))`);
  assert.equal(query.has('created_at'), false);
  assert.equal(query.get('order'), 'created_at.desc,id.desc');
});

test('PR D-fix-2: beforeId needs before and must be a UUID, refused before any database call', async () => {
  const fetcher = router([]);
  const cases = [
    ['beforeId=10000000-0000-4000-8000-000000000001', 'beforeId needs before.'],
    [`before=${encodeURIComponent('2026-11-20T10:00:00Z')}&beforeId=nope`, 'Invalid beforeId.'],
    [`before=${encodeURIComponent('2026-11-20T10:00:00Z')}&beforeId=`, 'Invalid beforeId.'],
  ];
  for (const [path, error] of cases) {
    const res = await handleService(call('GET', `/api/conversations/${C1}/messages?` + path), { env, fetcher });
    assert.equal(res.status, 400, path);
    assert.equal((await res.json()).error, error);
  }
  assert.equal(fetcher.find(SUPA + '/rest/v1/').length, 0);
});

test('PR D-fix-2: an older message does not replace the newer preview', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const fetcher = router(db.routes);
  const post = row => fetcher(`${SUPA}/rest/v1/dua_messages`, { method: 'POST', headers: { authorization: 'Bearer user-token' },
    body: JSON.stringify({ conversation_id: C1, owner_id: UID, ...row }) });
  assert.equal((await post({ role: 'user', content: 'newest' })).status, 201);
  assert.equal(conv.last_message_preview, 'newest');
  // Simulates an out-of-order commit: the row is older than last_message_at.
  const at = conv.last_message_at;
  const res = await post({ role: 'assistant', content: 'older', created_at: '2026-01-01T00:00:00+00:00' });
  assert.equal(res.status, 201);
  assert.equal(conv.last_message_preview, 'newest');
  assert.equal(conv.last_message_at, at);
});

test('PR D-fix-2: preview guard migration is additive, guarded and narrows the insert grant', async () => {
  const { readFile } = await import('node:fs/promises');
  const sql = await readFile(new URL('../../../supabase/migrations/202611260002_dua_messages_preview_guard.sql', import.meta.url), 'utf8');
  const code = sql.replace(/--.*$/gm, '');
  assert.match(code, /create or replace function public\.dua_messages_touch_conversation\(\)/);
  assert.match(code, /security definer set search_path = ''/);
  assert.match(code, /last_message_at = greatest\(c\.last_message_at, new\.created_at\)/);
  assert.match(code, /when new\.created_at >= c\.last_message_at/);
  assert.match(code, /else c\.last_message_preview/);
  assert.match(code, /revoke all on function public\.dua_messages_touch_conversation\(\) from public, anon, authenticated;/);
  assert.match(code, /revoke insert on public\.dua_messages from authenticated;/);
  const grant = /grant insert \(([^)]*)\)\s+on public\.dua_messages to authenticated;/.exec(code);
  assert.ok(grant, 'column-level insert grant');
  assert.deepEqual(grant[1].split(',').map(c => c.trim()).sort(), ['agent_id', 'content', 'conversation_id', 'model', 'owner_id', 'role', 'token_count', 'usage']);
  for (const forbidden of [/create\s+table/i, /alter\s+table/i, /\bdrop\s+(table|trigger|function)\b/i, /\bupdate\s+public\.dua_conversations\s+set[\s\S]*\bwhere\b[\s\S]*;\s*$/i, /\bdelete\s+from\b/i, /service_role/i]) {
    assert.doesNotMatch(code.replace(/\$\$[\s\S]*?\$\$/g, ''), forbidden, String(forbidden));
  }
});

test('Phase 2B: owner can pin, list pins, unpin, and delete messages; strangers/non-owners get 404', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  const m1 = db.addMessage(conv, { id: '20000000-0000-4000-8000-000000000001', role: 'assistant', content: 'Key architectural takeaway' });
  const m2 = db.addMessage(conv, { id: '20000000-0000-4000-8000-000000000002', role: 'user', content: 'Temporary note' });
  const fetcher = router(db.routes);

  const pinRes = await handleService(call('PUT', `/api/conversations/${C1}/messages/${m1.id}/pin`, { pinned: true }), { env, fetcher });
  assert.equal(pinRes.status, 200);
  const pinnedBody = await pinRes.json();
  assert.equal(pinnedBody.message.pinned, true);
  assert.ok(pinnedBody.message.pinnedAt);

  const pinsList = await (await handleService(call('GET', `/api/conversations/${C1}/pins`), { env, fetcher })).json();
  assert.equal(pinsList.messages.length, 1);
  assert.equal(pinsList.messages[0].id, m1.id);

  // Another account cannot pin or delete the owner's message. A DUA_FRIEND_EMAILS address can no
  // longer sign in (friends part removed), so it is refused (403) before any read.
  const strangerConvRes = await handleService(
    new Request(`https://dua.example/api/conversations/${C1}/messages/${m1.id}/pin`, {
      method: 'PUT',
      headers: { authorization: 'Bearer other-token', 'x-dua-native': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ pinned: false }),
    }),
    { env: { ...env, DUA_FRIEND_EMAILS: 'friend@example.com' }, fetcher: router(db.routes, { id: '99999999-0000-4000-8000-000000000099', email: 'friend@example.com' }) },
  );
  assert.equal(strangerConvRes.status, 403);
  assert.equal(db.messages.find(m => m.id === m1.id).pinned, true, 'the refused request changed nothing');

  const delRes = await handleService(call('DELETE', `/api/conversations/${C1}/messages/${m2.id}`), { env, fetcher });
  assert.equal(delRes.status, 204);
  assert.equal(db.messages.some(m => m.id === m2.id), false);

  const unpinRes = await handleService(call('PUT', `/api/conversations/${C1}/messages/${m1.id}/pin`, { pinned: false }), { env, fetcher });
  assert.equal(unpinRes.status, 200);
  assert.equal((await unpinRes.json()).message.pinned, false);
});

test('Phase 2C: owner can rename a conversation and persistently clear all messages; strangers get 404', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Old Group' });
  db.addMessage(conv, { id: '20000000-0000-4000-8000-000000000010', role: 'user', content: 'First msg' });
  db.addMessage(conv, { id: '20000000-0000-4000-8000-000000000011', role: 'assistant', content: 'Second msg' });
  const fetcher = router(db.routes);

  const renameRes = await handleService(call('PUT', `/api/conversations/${C1}`, { title: 'Renamed Squad' }), { env, fetcher });
  assert.equal(renameRes.status, 200);
  assert.equal((await renameRes.json()).conversation.title, 'Renamed Squad');

  const badRename = await handleService(call('PUT', `/api/conversations/${C1}`, { title: '   ' }), { env, fetcher });
  assert.equal(badRename.status, 400);

  // Stranger cannot rename or clear. A DUA_FRIEND_EMAILS address can no longer sign in (403).
  const friendFetcher = router(db.routes, { id: '99999999-0000-4000-8000-000000000099', email: 'friend@example.com' });
  const strangerRename = await handleService(
    new Request(`https://dua.example/api/conversations/${C1}`, {
      method: 'PUT',
      headers: { authorization: 'Bearer other-token', 'x-dua-native': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Hijack' }),
    }),
    { env: { ...env, DUA_FRIEND_EMAILS: 'friend@example.com' }, fetcher: friendFetcher },
  );
  assert.equal(strangerRename.status, 403);
  assert.equal(db.conversations.find(c => c.id === C1).title, 'Renamed Squad', 'the refused rename changed nothing');

  const clearRes = await handleService(call('DELETE', `/api/conversations/${C1}/messages`), { env, fetcher });
  assert.equal(clearRes.status, 204);
  assert.equal(db.messages.filter(m => m.conversation_id === C1).length, 0);
  // Conversation row itself stays intact
  assert.equal(db.conversations.some(c => c.id === C1), true);
});

test('GET /api/conversations/:id/pins sends limit=100 and loadAvailableAgents bounds rows with optional prompt projection', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Pins test' });
  db.addMessage(conv, { id: '20000000-0000-4000-8000-000000000021', role: 'assistant', content: 'Pinned reply', pinned: true, pinned_at: '2026-12-20T00:00:00Z' });
  const fetcher = router(db.routes);

  const pinsRes = await handleService(call('GET', `/api/conversations/${C1}/pins`), { env, fetcher });
  assert.equal(pinsRes.status, 200);
  const pinsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_messages`).at(-1).url).searchParams;
  assert.equal(pinsQuery.get('limit'), '100');

  const urls = [];
  const agentFetcher = async url => {
    urls.push(String(url));
    return Response.json([{ id: 'coder', name: 'Coder', mode: 'build', system_prompt: 'Be concise.' }]);
  };
  const withPrompt = await loadAvailableAgents({ base: SUPA, headers: { apikey: 'k' }, ownerId: UID, fetcher: agentFetcher });
  const withPromptQuery = new URL(urls[0]).searchParams;
  assert.equal(withPromptQuery.get('select'), 'id,name,mode,system_prompt');
  assert.equal(withPromptQuery.get('order'), 'pinned.desc,updated_at.desc,id.asc');
  assert.equal(withPromptQuery.get('limit'), '200');
  assert.equal(withPrompt.find(a => a.id === 'coder').systemPrompt, 'Be concise.');

  const withoutPrompt = await loadAvailableAgents({ base: SUPA, headers: { apikey: 'k' }, ownerId: UID, includePrompt: false, fetcher: agentFetcher });
  const withoutPromptQuery = new URL(urls[1]).searchParams;
  assert.equal(withoutPromptQuery.get('select'), 'id,name,mode');
  assert.equal(withoutPromptQuery.get('order'), 'pinned.desc,updated_at.desc,id.asc');
  assert.equal(withoutPromptQuery.get('limit'), '200');
  assert.equal(withoutPrompt.find(a => a.id === 'coder').systemPrompt, '');
});

test('prepareConversationChat fetches metadata without prompts first, then lazy-loads system_prompt only for targetAgents', async () => {
  const db = database();
  db.addConversation({ id: C1, title: 'Team chat', agent_id: 'dua-ai' });
  db.customAgents.push(
    { id: 'frontend-pro', owner_id: UID, name: 'Frontend Pro', mode: 'build', system_prompt: 'You write clean React.' },
    { id: 'unused-agent', owner_id: UID, name: 'Unused Agent', mode: 'auto', system_prompt: 'Huge unused prompt '.repeat(500) },
  );
  const fetcher = router(db.routes);

  const prepared = await prepareConversationChat(
    call('POST', '/api/chat', { conversation_id: C1, messages: [{ role: 'user', text: '@frontend-pro review this' }] }),
    { conversation_id: C1, messages: [{ role: 'user', text: '@frontend-pro review this' }] },
    { env, fetcher },
  );

  const agentCalls = fetcher.find(`${SUPA}/rest/v1/dua_agents`);
  assert.equal(agentCalls.length, 2, 'first call lists metadata, second call lazy-loads target prompt');

  const metaQuery = new URL(agentCalls[0].url).searchParams;
  assert.equal(metaQuery.get('select'), 'id,name,mode');
  assert.equal(metaQuery.get('limit'), '200');

  const promptQuery = new URL(agentCalls[1].url).searchParams;
  assert.equal(promptQuery.get('select'), 'id,system_prompt');
  assert.equal(promptQuery.get('id'), 'in.(frontend-pro)');
  assert.equal(promptQuery.get('limit'), '3');

  assert.equal(prepared.targetAgents.length, 1);
  assert.equal(prepared.targetAgents[0].id, 'frontend-pro');
  assert.equal(prepared.targetAgents[0].systemPrompt, 'You write clean React.');

  // When only default dua-ai is targeted (and caller is not DUA_AI_OWNER_USER_ID), no second dua_agents fetch runs.
  const fetcher2 = router(db.routes);
  const defaultPrepared = await prepareConversationChat(
    call('POST', '/api/chat', { conversation_id: C1, messages: [{ role: 'user', text: 'hello' }] }),
    { conversation_id: C1, messages: [{ role: 'user', text: 'hello' }] },
    { env, fetcher: fetcher2 },
  );
  assert.equal(fetcher2.find(`${SUPA}/rest/v1/dua_agents`).length, 1);
  assert.equal(defaultPrepared.targetAgents[0].id, 'dua-ai');
});


test('a failed lazy system_prompt load returns a retryable 503 instead of replying without the custom agent instructions', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Prompt failure', agent_id: 'dua-ai' });
  db.customAgents.push({ id: 'frontend-pro', owner_id: UID, name: 'Frontend Pro', mode: 'build', system_prompt: 'You write clean React.' });
  const gemini = [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: 'Hi.' }] }, finishReason: 'STOP' }] })];
  const isPromptRead = url => url.startsWith(`${SUPA}/rest/v1/dua_agents`) && new URL(url).searchParams.get('select') === 'id,system_prompt';
  const body = { model: 'Dua', conversation_id: conv.id, messages: [{ role: 'user', text: '@frontend-pro review this' }] };

  const failures = [
    ['HTTP 500', () => new Response(null, { status: 500 })],
    ['HTTP 503', () => Response.json({ message: 'upstream detail' }, { status: 503 })],
    ['network error', () => { throw new TypeError('fetch failed'); }],
    ['timeout', () => { throw new DOMException('The operation timed out.', 'TimeoutError'); }],
    ['malformed JSON', () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } })],
    ['non-array JSON', () => Response.json({ id: 'frontend-pro', system_prompt: 'You write clean React.' })],
  ];
  for (const [label, fail] of failures) {
    let promptReads = 0;
    const fetcher = router([[isPromptRead, () => { promptReads++; return fail(); }], ...db.routes, gemini]);
    const logged = [];
    const originalError = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    let failure = null;
    try {
      await prepareConversationChat(call('POST', '/api/chat', body), body, { env, fetcher });
    } catch (error) {
      failure = error;
    } finally {
      console.error = originalError;
    }
    assert.equal(promptReads, 1, `${label}: the lazy system_prompt read ran`);
    assert.ok(failure, `${label}: preparation fails instead of continuing without the prompt`);
    assert.equal(failure.status, 503, `${label}: retryable 503`);
    assert.equal(failure.message, 'Conversations are temporarily unavailable. Retry.', label);
    assert.equal(db.messages.length, 0, `${label}: nothing written`);
    assert.equal(logged.some(line => line.includes('agent system_prompt load failed')), true, `${label}: failure logged`);
    assert.equal(logged.some(line => line.includes(SUPA) || line.includes('user-token')), false, `${label}: log has no URL or token`);
  }

  // Over HTTP the chat endpoint answers 503 (not a reply) when the lazy prompt read fails.
  const httpFetcher = router([[isPromptRead, () => new Response(null, { status: 500 })], ...db.routes, gemini]);
  const res = await handleService(call('POST', '/api/chat', body), { env, fetcher: httpFetcher });
  assert.equal(res.status, 503);
  assert.equal((await res.json()).error, 'Conversations are temporarily unavailable. Retry.');
  assert.equal(db.messages.length, 0);

  // The same request succeeds once the prompt read is healthy, and the custom instructions are kept.
  const healthy = router([...db.routes, gemini]);
  const prepared = await prepareConversationChat(call('POST', '/api/chat', body), body, { env, fetcher: healthy });
  assert.equal(prepared.targetAgents[0].id, 'frontend-pro');
  assert.equal(prepared.targetAgents[0].systemPrompt, 'You write clean React.');
});

test('PUT /api/conversations/:id/archive toggles archived_at and GET /api/conversations filters by archived', async () => {
  const db = database();
  const active = db.addConversation({ id: C1, title: 'Active thread' });
  const finished = db.addConversation({ id: C2, title: 'Finished thread' });
  const foreign = db.addConversation({ title: 'Foreign thread', owner_id: OTHER });
  const fetcher = router(db.routes);

  // Archive finished thread.
  const archivedRes = await handleService(call('PUT', `/api/conversations/${finished.id}/archive`, { archived: true }), { env, fetcher });
  assert.equal(archivedRes.status, 200);
  assert.equal(archivedRes.headers.get('cache-control'), 'no-store');
  const archivedBody = await archivedRes.json();
  assert.equal(archivedBody.conversation.archived, true);
  assert.ok(typeof archivedBody.conversation.archivedAt === 'string' && archivedBody.conversation.archivedAt.length > 0);

  // Default list hides archived threads.
  const defaultList = await (await handleService(call('GET', '/api/conversations'), { env, fetcher })).json();
  assert.deepEqual(defaultList.conversations.map(c => c.id), [active.id]);

  // archived=true returns only archived threads.
  const onlyArchived = await (await handleService(call('GET', '/api/conversations?archived=true'), { env, fetcher })).json();
  assert.deepEqual(onlyArchived.conversations.map(c => c.id), [finished.id]);
  assert.equal(onlyArchived.conversations[0].archived, true);

  // archived=all returns both active and archived threads.
  const allList = await (await handleService(call('GET', '/api/conversations?archived=all'), { env, fetcher })).json();
  assert.deepEqual(allList.conversations.map(c => c.id).sort(), [active.id, finished.id].sort());

  // Unarchive restores thread to active list.
  const unarchivedRes = await handleService(call('PUT', `/api/conversations/${finished.id}/archive`, { archived: false }), { env, fetcher });
  assert.equal(unarchivedRes.status, 200);
  const unarchivedBody = await unarchivedRes.json();
  assert.equal(unarchivedBody.conversation.archived, false);
  assert.equal(unarchivedBody.conversation.archivedAt, null);

  const restoredList = await (await handleService(call('GET', '/api/conversations'), { env, fetcher })).json();
  assert.equal(restoredList.conversations.length, 2);

  // Validation and owner isolation.
  for (const badBody of [{}, { archived: 'true' }, { archived: true, extra: 1 }]) {
    const bad = await handleService(call('PUT', `/api/conversations/${active.id}/archive`, badBody), { env, fetcher });
    assert.equal(bad.status, 400);
  }
  assert.equal((await handleService(call('GET', '/api/conversations?archived=maybe'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', `/api/conversations/${active.id}/archive`, { archived: true }), { env, fetcher })).status, 405);
  assert.equal((await handleService(call('PUT', `/api/conversations/${foreign.id}/archive`, { archived: true }), { env, fetcher })).status, 404);
});

test('GET /api/conversations/search returns ranked snippets via RPC, respects includeArchived, and isolates owners', async () => {
  const db = database();
  const cActive = db.addConversation({ id: C1, title: 'Deployment notes' });
  const cArchived = db.addConversation({ id: C2, title: 'Old archive', archived_at: '2026-12-01T00:00:00Z' });
  const cForeign = db.addConversation({ title: 'Foreign chat', owner_id: OTHER });

  db.addMessage(cActive, { role: 'user', content: 'How do we configure Postgres failover?' });
  db.addMessage(cActive, { role: 'assistant', agent_id: 'dua-ai', content: 'Postgres failover uses streaming replication and postgres health checks.' });
  db.addMessage(cArchived, { role: 'user', content: 'Legacy postgres migration checklist' });
  db.addMessage(cForeign, { role: 'user', content: 'Secret foreign postgres credentials' });

  const fetcher = router(db.routes);

  // Default search excludes archived and foreign messages, ranks higher density first.
  const res = await handleService(call('GET', '/api/conversations/search?q=postgres'), { env, fetcher });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.query, 'postgres');
  assert.equal(body.includeArchived, false);
  assert.equal(body.limit, 20);
  assert.equal(body.offset, 0);
  assert.equal(body.hasMore, false);
  assert.equal(body.results.length, 2);
  assert.ok(body.results[0].snippet.includes('<mark>'), 'snippet highlights matches');
  assert.equal(body.results[0].conversationId, cActive.id);
  assert.equal(body.results[0].conversationTitle, 'Deployment notes');
  assert.equal(body.results[0].archived, false);

  // Verify RPC uses caller token and anon key, never service role key.
  const rpcCall = fetcher.find(SUPA + '/rest/v1/rpc/dua_search_messages').at(-1);
  assert.ok(rpcCall);
  assert.equal(rpcCall.headers.get('apikey'), env.SUPABASE_ANON_KEY);
  assert.equal(rpcCall.headers.get('authorization'), 'Bearer user-token');

  // includeArchived=true includes archived conversation matches, still excludes foreign owner.
  const withArchived = await (await handleService(call('GET', '/api/conversations/search?q=postgres&includeArchived=true'), { env, fetcher })).json();
  assert.equal(withArchived.includeArchived, true);
  assert.equal(withArchived.results.length, 3);
  assert.ok(withArchived.results.some(r => r.conversationId === cArchived.id && r.archived === true && r.archivedAt === '2026-12-01T00:00:00Z'));
  assert.equal(withArchived.results.some(r => r.conversationId === cForeign.id), false);

  // Pagination with limit & hasMore.
  const paged = await (await handleService(call('GET', '/api/conversations/search?q=postgres&includeArchived=true&limit=2&offset=0'), { env, fetcher })).json();
  assert.equal(paged.results.length, 2);
  assert.equal(paged.hasMore, true);

  // Validation and method checks.
  for (const bad of ['', '?q=', '?q=+++', `?q=${'x'.repeat(101)}`, '?q=ok&includeArchived=yes', '?q=ok&limit=0', '?q=ok&limit=101', '?q=ok&offset=10001']) {
    const r = await handleService(call('GET', '/api/conversations/search' + bad), { env, fetcher });
    assert.equal(r.status, 400, bad);
  }
  assert.equal((await handleService(call('POST', '/api/conversations/search', {}), { env, fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/conversations/search/extra'), { env, fetcher })).status, 404);
});

test('search and archive endpoints return 503 naming migration 202701080002 when schema is not yet applied', async () => {
  const missingSchema = router([
    [SUPA + '/rest/v1/rpc/dua_search_messages', () => Response.json({ code: 'PGRST202', message: 'not found' }, { status: 404 })],
    [SUPA + '/rest/v1/dua_conversations', () => Response.json({ code: '42703', message: 'column archived_at does not exist' }, { status: 400 })],
  ]);

  const searchRes = await handleService(call('GET', '/api/conversations/search?q=hello'), { env, fetcher: missingSchema });
  assert.equal(searchRes.status, 503);
  assert.match((await searchRes.json()).error, /202701080002_dua_conversation_search_archive/);

  const archiveRes = await handleService(call('PUT', `/api/conversations/${C1}/archive`, { archived: true }), { env, fetcher: missingSchema });
  assert.equal(archiveRes.status, 503);
  assert.match((await archiveRes.json()).error, /202701080002_dua_conversation_search_archive/);

  const listRes = await handleService(call('GET', '/api/conversations'), { env, fetcher: missingSchema });
  assert.equal(listRes.status, 503);
  assert.match((await listRes.json()).error, /202701080002_dua_conversation_search_archive/);
});

test('GET /api/conversations/:id/export returns chronological Markdown or JSON attachments with safe filenames and caps', async () => {
  assert.equal(exportFilename('Q4 Budget / Plan "2026"\r\n', C1, 'md'), 'q4-budget-plan-2026.md');
  assert.equal(exportFilename('!!!', C1, 'json'), `conversation-${C1.slice(0, 8)}.json`);

  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Architecture Review: v2!' });
  const foreign = db.addConversation({ id: C2, title: 'Private', owner_id: OTHER });
  db.addMessage(conv, { role: 'user', content: 'First question', created_at: '2026-12-01T10:00:00Z' });
  db.addMessage(conv, { role: 'assistant', agent_id: 'dua-ai', model: 'gemini-2.5-flash', content: 'Detailed answer', token_count: 42, created_at: '2026-12-01T10:00:05Z' });
  db.addMessage(foreign, { role: 'user', content: 'Foreign secret' });

  const fetcher = router(db.routes);

  // Default format is markdown.
  const mdRes = await handleService(call('GET', `/api/conversations/${conv.id}/export`), { env, fetcher });
  assert.equal(mdRes.status, 200);
  assert.equal(mdRes.headers.get('cache-control'), 'no-store');
  assert.match(mdRes.headers.get('content-type'), /^text\/markdown/);
  assert.equal(mdRes.headers.get('content-disposition'), 'attachment; filename="architecture-review-v2.md"');
  const md = await mdRes.text();
  assert.ok(md.includes('# Architecture Review: v2!'));
  assert.ok(md.indexOf('First question') < md.indexOf('Detailed answer'), 'chronological order');
  assert.ok(md.includes('dua-ai, gemini-2.5-flash'));

  // JSON format preserves full conversation and message metadata.
  const jsonRes = await handleService(call('GET', `/api/conversations/${conv.id}/export?format=json`), { env, fetcher });
  assert.equal(jsonRes.status, 200);
  assert.equal(jsonRes.headers.get('cache-control'), 'no-store');
  assert.match(jsonRes.headers.get('content-type'), /^application\/json/);
  assert.equal(jsonRes.headers.get('content-disposition'), 'attachment; filename="architecture-review-v2.json"');
  const exported = await jsonRes.json();
  assert.equal(exported.conversation.id, conv.id);
  assert.equal(exported.conversation.title, 'Architecture Review: v2!');
  assert.equal(exported.messages.length, 2);
  assert.deepEqual(exported.messages.map(m => m.content), ['First question', 'Detailed answer']);
  assert.equal(exported.messages[1].tokenCount, 42);
  assert.equal(exported.messages[1].model, 'gemini-2.5-flash');

  // Foreign owner gets 404; invalid format gets 400; wrong method gets 405.
  assert.equal((await handleService(call('GET', `/api/conversations/${foreign.id}/export`), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', `/api/conversations/${conv.id}/export?format=pdf`), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', `/api/conversations/${conv.id}/export`, {}), { env, fetcher })).status, 405);

  // Oversized conversation export is capped with 413.
  const hugeFetcher = router([
    [`${SUPA}/rest/v1/dua_conversations`, () => Response.json([conv])],
    [`${SUPA}/rest/v1/dua_messages`, url => {
      const limit = Number(new URL(url).searchParams.get('limit'));
      const rows = Array.from({ length: limit }, (_, i) => ({
        id: `30000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        conversation_id: conv.id,
        agent_id: null,
        role: 'user',
        content: 'short',
        model: null,
        token_count: null,
        usage: null,
        created_at: '2026-12-01T10:00:00Z',
      }));
      return Response.json(rows);
    }],
  ]);
  const tooMany = await handleService(call('GET', `/api/conversations/${conv.id}/export?format=json`), { env, fetcher: hugeFetcher });
  assert.equal(tooMany.status, 413);
  assert.equal(tooMany.headers.get('cache-control'), 'no-store');
  assert.equal(hugeFetcher.find(`${SUPA}/rest/v1/dua_messages`).length, EXPORT_MAX_PAGES);
  assert.equal(EXPORT_PAGE_SIZE, 500);
});

test('partial reply persistence: single-agent stream abort persists partial reply with fresh signal and skips memory/artifact hooks', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Partial abort', agent_id: 'dua-ai' });
  const abortController = new AbortController();
  let assistantPostSignalAborted = null;
  let memoryPosts = 0;
  let artifactPosts = 0;
  const encoder = new TextEncoder();

  const partialStream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(sse({
        candidates: [{ content: { parts: [{ text: 'First paragraph of partial answer.' }] } }],
      })));
      // Abort the client request after the first text delta is enqueued.
      setTimeout(() => {
        abortController.abort(new DOMException('Client stopped', 'AbortError'));
        controller.error(new DOMException('Client stopped', 'AbortError'));
      }, 15);
    },
  });

  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), () => new Response(partialStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_memories`) && (init.method || 'GET') === 'POST', () => { memoryPosts++; return Response.json([], { status: 201 }); }],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`) && (init.method || 'GET') === 'POST', () => { artifactPosts++; return Response.json([], { status: 201 }); }],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_messages`) && (init.method || 'GET') === 'POST', (url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.role === 'assistant') assistantPostSignalAborted = init.signal?.aborted ?? false;
      return db.routes[0][1](url, init);
    }],
    ...db.routes,
  ]);

  const req = new Request('https://dua.test/api/chat', {
    method: 'POST',
    signal: abortController.signal,
    headers: { authorization: 'Bearer user-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'Dua', stream: true, conversation_id: conv.id, messages: [{ role: 'user', text: 'Write a long guide' }] }),
  });

  const res = await handleChat(req, { env, fetcher });
  assert.equal(res.status, 200);
  const events = await readEvents(res);
  assert.equal(events.some(e => e.type === 'text' && e.delta.includes('First paragraph')), true);
  assert.equal(events.some(e => e.type === 'done'), false);

  // Wait briefly for any async background hooks if they had been triggered.
  await new Promise(resolve => setTimeout(resolve, 25));

  assert.equal(db.messages.length, 2);
  assert.equal(db.messages[0].role, 'user');
  assert.equal(db.messages[1].role, 'assistant');
  assert.equal(db.messages[1].content, 'First paragraph of partial answer.');
  assert.equal(db.messages[1].status, 'partial');
  assert.equal(assistantPostSignalAborted, false, 'partial commit must use a fresh non-aborted timeout signal');
  assert.equal(memoryPosts, 0, 'partial replies must skip memory auto-extraction');
  assert.equal(artifactPosts, 0, 'partial replies must skip artifact auto-save');

  // GET /api/conversations/:id/messages exposes status ('completed' and 'partial').
  const listRes = await handleService(call('GET', `/api/conversations/${conv.id}/messages`), { env, fetcher });
  assert.equal(listRes.status, 200);
  const listed = await listRes.json();
  assert.deepEqual(listed.messages.map(m => [m.role, m.status]), [['user', 'completed'], ['assistant', 'partial']]);
});

test('partial reply persistence: stream error before any text skips assistant insert and omits Partial reply kept', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Early fail', agent_id: 'dua-ai' });
  const brokenStream = new ReadableStream({
    start(controller) {
      controller.error(new Error('socket reset'));
    },
  });
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), () => new Response(brokenStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })],
    ...db.routes,
  ]);
  const res = await handleChat(call('POST', '/api/chat', {
    model: 'Dua', stream: true, conversation_id: conv.id, messages: [{ role: 'user', text: 'Hello' }],
  }), { env, fetcher });
  assert.equal(res.status, 200);
  const events = await readEvents(res);
  const errEvent = events.find(e => e.type === 'error');
  assert.ok(errEvent);
  assert.doesNotMatch(errEvent.message, /Partial reply kept/);
  assert.equal(db.messages.length, 1, 'only user turn saved; no empty assistant row');
  assert.equal(db.messages[0].role, 'user');
});

test('partial reply persistence: multi-agent stream saves partial replies for agents that emitted text', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1, title: 'Group partial', agent_id: 'dua-ai' });
  db.customAgents.push(
    { id: 'writer', owner_id: UID, name: 'Writer', mode: 'chat', system_prompt: 'You are Writer.' },
    { id: 'critic', owner_id: UID, name: 'Critic', mode: 'chat', system_prompt: 'You are Critic.' },
  );
  db.conversationAgents.push(
    { conversation_id: conv.id, agent_id: 'writer', owner_id: UID, added_at: '2026-11-19T00:00:01+00:00' },
    { conversation_id: conv.id, agent_id: 'critic', owner_id: UID, added_at: '2026-11-19T00:00:02+00:00' },
  );
  const encoder = new TextEncoder();
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), (_url, init) => {
      const prompt = String(init.body || '');
      if (prompt.includes('You are Writer.')) {
        return sseResponse([
          sse({ candidates: [{ content: { parts: [{ text: 'Writer full answer.' }] }, finishReason: 'STOP' }] }),
        ]);
      }
      // Critic emits partial text then connection drops mid-reply.
      const broken = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(sse({
            candidates: [{ content: { parts: [{ text: 'Critic partial note' }] } }],
          })));
          setTimeout(() => controller.error(new Error('upstream reset')), 10);
        },
      });
      return new Response(broken, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }],
    ...db.routes,
  ]);
  const res = await handleChat(call('POST', '/api/chat', {
    model: 'Dua', stream: true, conversation_id: conv.id, messages: [{ role: 'user', text: 'Review this' }],
  }), { env, fetcher });
  assert.equal(res.status, 200);
  const events = await readEvents(res);
  const criticErr = events.find(e => e.type === 'error' && e.agentId === 'critic');
  assert.ok(criticErr);
  assert.match(criticErr.message, /Partial reply kept/);

  const assistants = db.messages.filter(m => m.role === 'assistant');
  assert.equal(assistants.length, 2);
  const writerRow = assistants.find(m => m.agent_id === 'writer');
  const criticRow = assistants.find(m => m.agent_id === 'critic');
  assert.equal(writerRow.status, 'completed');
  assert.equal(writerRow.content, 'Writer full answer.');
  assert.equal(criticRow.status, 'partial');
  assert.equal(criticRow.content, 'Critic partial note');
});

test('commitAssistantMessage falls back to inserting without status on 400 or 403 before migration', async () => {
  for (const rejectStatus of [400, 403]) {
    const db = database();
    const conv = db.addConversation({ id: C1, title: 'Pre-migration', agent_id: 'dua-ai' });
    const postedBodies = [];
    const fetcher = router([
      [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_messages`) && (init.method || 'GET') === 'POST', (url, init) => {
        const body = JSON.parse(init.body);
        if (body.role === 'assistant') {
          postedBodies.push(body);
          if ('status' in body) {
            return Response.json({ message: 'column status missing or forbidden' }, { status: rejectStatus });
          }
        }
        return db.routes[0][1](url, init);
      }],
      ...db.routes,
    ]);
    const body = { model: 'Dua', conversation_id: conv.id, messages: [{ role: 'user', text: 'hi' }] };
    const chat = await prepareConversationChat(call('POST', '/api/chat', body), body, { env, fetcher });
    const saved = await chat.commitAssistantMessage({ text: 'Partial text', model: 'gemini', status: 'partial' });
    assert.ok(saved, `fallback succeeds on ${rejectStatus}`);
    assert.equal(postedBodies.length, 2);
    assert.equal(postedBodies[0].status, 'partial');
    assert.equal('status' in postedBodies[1], false);
  }
});

const RUN = 'cccccccc-0000-4000-8000-000000000001';

test('POST /api/conversations/:id/stop names the run to end, for the owner only', async () => {
  const db = database();
  const mine = db.addConversation({ id: C1 });
  const foreign = db.addConversation({ id: C2, owner_id: OTHER });
  const fetcher = router(db.routes);
  const stop = (id, body, options) => handleService(call('POST', `/api/conversations/${id}/stop`, body, options), { env, fetcher });

  const res = await stop(mine.id, { runId: RUN.toUpperCase() });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { stopped: true });
  assert.equal(mine.stopped_run_id, RUN);

  assert.equal((await stop(foreign.id, { runId: RUN })).status, 404);
  assert.equal(foreign.stopped_run_id, undefined);
  assert.equal((await stop(mine.id, { runId: RUN }, { token: null })).status, 401);
  for (const body of [{}, { runId: 'nope' }, { runId: 7 }, { runId: RUN, extra: 1 }]) {
    assert.equal((await stop(mine.id, body)).status, 400);
  }
  assert.equal((await handleService(call('GET', `/api/conversations/${mine.id}/stop`), { env, fetcher })).status, 405);
});

test('stop answers 503 before its migration is applied', async () => {
  const db = database();
  db.addConversation({ id: C1 });
  const fetcher = router([
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_conversations`) && init.method === 'PATCH',
      () => Response.json({ code: 'PGRST204' }, { status: 400 })],
    ...db.routes,
  ]);
  const res = await handleService(call('POST', `/api/conversations/${C1}/stop`, { runId: RUN }), { env, fetcher });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /202701090003_dua_conversation_stopped_run/);
});

test('the owner stop ends a streamed reply whose connection is still open and keeps the partial text', async () => {
  const db = database();
  const conv = db.addConversation({ id: C1 });
  let providerAborted = false;
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), (url, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(sse({ candidates: [{ content: { parts: [{ text: 'Halfway answer.' }] } }] })));
        init.signal.addEventListener('abort', () => { providerAborted = true; controller.error(init.signal.reason); }, { once: true });
        // An older stopped run must not end this one; the right id does, on a later check.
        conv.stopped_run_id = C2;
        setTimeout(() => { conv.stopped_run_id = RUN; }, 2500);
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })],
    ...db.routes,
  ]);
  const started = Date.now();
  const res = await handleChat(call('POST', '/api/chat', {
    model: 'Dua', stream: true, conversation_id: conv.id, runId: RUN.toUpperCase(), messages: [{ role: 'user', text: 'Write a long guide' }],
  }), { env, fetcher });
  assert.equal(res.status, 200);
  const events = await readEvents(res);
  assert.ok(Date.now() - started >= 2500, 'an older stopped run ended the reply');
  assert.equal(providerAborted, true);
  assert.equal(events.some(e => e.type === 'done'), false);
  assert.deepEqual(db.messages.map(m => [m.role, m.status]), [['user', undefined], ['assistant', 'partial']]);
  assert.equal(db.messages[1].content, 'Halfway answer.');
});

test('validateChat accepts a UUID runId only', () => {
  const body = { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] };
  assert.equal(validateChat({ ...body, runId: RUN }), null);
  assert.deepEqual(validateChat({ ...body, runId: 'nope' }), ['Invalid runId.', 400]);
});
