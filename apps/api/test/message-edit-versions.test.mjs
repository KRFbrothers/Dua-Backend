import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleService } from '../src/server/service-handler.mjs';
import { validateChat } from '../src/core/providers.mjs';
import { MAX_MESSAGE_VERSIONS } from '../src/core/conversations.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';
import { readEvents, sseResponse, sse } from './helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

const env = { ...filesEnv, GEMINI_API_KEY: 'test-gemini-key', GEMINI_MODEL: 'gemini-3.8-flash' };
const C1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const C2 = 'aaaaaaaa-0000-4000-8000-000000000002';
const M1 = '10000000-0000-4000-8000-000000000001';
const M2 = '10000000-0000-4000-8000-000000000002';
const M3 = '10000000-0000-4000-8000-000000000003';
const M4 = '10000000-0000-4000-8000-000000000004';
const M_OTHER = '20000000-0000-4000-8000-000000000001';

function call(method, path, body, { token = 'user-token', headers = {} } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
}

function database() {
  const conversations = [];
  const messages = [];
  const versions = [];
  const feedback = [];
  let clock = Date.parse('2026-12-23T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString().replace('Z', '+00:00');
  const ownerOf = init => new Headers(init.headers).get('authorization') === 'Bearer user-token' ? UID : 'nobody';
  const eq = (query, name) => query.get(name)?.replace(/^eq\./, '');

  const syncPreview = (convId, ownerId) => {
    const conv = conversations.find(c => c.id === convId && c.owner_id === ownerId);
    if (!conv) return;
    const remaining = messages
      .filter(m => m.conversation_id === convId && m.owner_id === ownerId)
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
    if (remaining.length) {
      conv.last_message_at = remaining[0].created_at;
      conv.last_message_preview = (remaining[0].content || '').replace(/\s+/g, ' ').slice(0, 200);
    } else {
      conv.last_message_at = conv.created_at;
      conv.last_message_preview = '';
    }
  };

  const filter = (rows, query, owner) => rows.filter(row => {
    if (row.owner_id !== owner) return false;
    for (const name of ['id', 'owner_id', 'conversation_id', 'message_id', 'agent_id']) {
      const value = query.get(name);
      if (value?.startsWith('in.(')) {
        if (!value.slice(4, -1).split(',').includes(row[name])) return false;
      } else if (query.has(name) && row[name] !== eq(query, name)) return false;
    }
    if (query.has('or')) {
      const gtTie = /^\(created_at\.gt\."([^"]+)",and\(created_at\.eq\."\1",id\.gt\.([0-9a-f-]{36})\)\)$/.exec(query.get('or'));
      if (gtTie) {
        if (!(row.created_at > gtTie[1] || (row.created_at === gtTie[1] && row.id > gtTie[2]))) return false;
      } else {
        throw new Error('Unexpected or filter ' + query.get('or'));
      }
    }
    return true;
  });

  const sort = (rows, order) => {
    const keys = (order || '').split(',').filter(Boolean).map(part => part.split('.'));
    return [...rows].sort((a, b) => {
      for (const [key, direction] of keys) {
        const x = a[key];
        const y = b[key];
        if (x < y) return direction === 'desc' ? 1 : -1;
        if (x > y) return direction === 'desc' ? -1 : 1;
      }
      return 0;
    });
  };

  const tables = {
    dua_conversations: conversations,
    dua_messages: messages,
    dua_message_versions: versions,
    dua_feedback_events: feedback,
    dua_memories: [],
    dua_conversation_agents: [],
    dua_agents: [],
  };

  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/`), (url, init) => {
    const parsed = new URL(url);
    const table = parsed.pathname.split('/').pop();
    const rows = tables[table] || [];
    const query = parsed.searchParams;
    const owner = ownerOf(init);
    const method = init.method || 'GET';

    if (method === 'GET') {
      let result = sort(filter(rows, query, owner), query.get('order'));
      if (query.has('limit')) result = result.slice(0, Number(query.get('limit')));
      return Response.json(result);
    }
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.owner_id !== owner) return Response.json({ message: 'rls' }, { status: 403 });
      const row = { id: body.id || crypto.randomUUID(), created_at: stamp(), edited_at: null, pinned: false, pinned_at: null, ...body };
      rows.push(row);
      if (table === 'dua_messages') syncPreview(row.conversation_id, row.owner_id);
      return Response.json([row], { status: 201 });
    }
    if (method === 'PATCH') {
      const changed = filter(rows, query, owner);
      const patch = JSON.parse(init.body);
      for (const row of changed) {
        Object.assign(row, patch);
        if (table === 'dua_messages') syncPreview(row.conversation_id, row.owner_id);
      }
      return Response.json(changed);
    }
    if (method === 'DELETE') {
      const removed = filter(rows, query, owner);
      for (const row of removed) {
        rows.splice(rows.indexOf(row), 1);
        if (table === 'dua_messages') {
          for (let i = versions.length - 1; i >= 0; i--) if (versions[i].message_id === row.id) versions.splice(i, 1);
          for (let i = feedback.length - 1; i >= 0; i--) if (feedback[i].message_id === row.id) feedback.splice(i, 1);
          syncPreview(row.conversation_id, row.owner_id);
        }
      }
      return Response.json(removed);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];

  const addConversation = (fields = {}) => {
    const row = { id: crypto.randomUUID(), owner_id: UID, agent_id: 'dua-ai', title: 'Chat', pinned: false,
      last_message_preview: '', last_message_at: stamp(), created_at: stamp(), ...fields };
    conversations.push(row);
    return row;
  };
  const addMessage = (conv, fields = {}) => {
    const row = { id: crypto.randomUUID(), owner_id: conv.owner_id, conversation_id: conv.id, agent_id: null,
      role: 'user', content: 'hello', model: null, token_count: null, usage: null, trace_id: null,
      pinned: false, pinned_at: null, edited_at: null, created_at: stamp(), ...fields };
    messages.push(row);
    syncPreview(conv.id, conv.owner_id);
    return row;
  };
  const addVersion = (msg, fields = {}) => {
    const row = { id: crypto.randomUUID(), owner_id: msg.owner_id, message_id: msg.id, version_number: 1,
      content: msg.content, model: msg.model, token_count: msg.token_count, usage: msg.usage, trace_id: null,
      created_at: stamp(), ...fields };
    versions.push(row);
    return row;
  };
  return { conversations, messages, versions, feedback, routes, addConversation, addMessage, addVersion };
}

const geminiJsonRoute = text => [
  url => url.includes('generativelanguage.googleapis.com'),
  () => Response.json({
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
  }),
];

const geminiStreamRoute = text => [
  url => url.includes('generativelanguage.googleapis.com'),
  () => sseResponse([
    sse({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 42 } }),
  ]),
];

test('validateChat validates rerun_message_id and regenerate_message_id rules', () => {
  const base = { model: 'Dua', messages: [{ role: 'user', text: 'Hi' }] };
  assert.equal(validateChat({ ...base, conversation_id: C1, rerun_message_id: M1 }), null);
  assert.equal(validateChat({ ...base, conversation_id: C1, regenerate_message_id: M2 }), null);
  assert.deepEqual(validateChat({ ...base, rerun_message_id: M1 }), ['rerun_message_id and regenerate_message_id require conversation_id.', 400]);
  assert.deepEqual(validateChat({ ...base, regenerate_message_id: M2 }), ['rerun_message_id and regenerate_message_id require conversation_id.', 400]);
  assert.deepEqual(validateChat({ ...base, conversation_id: C1, rerun_message_id: M1, regenerate_message_id: M2 }),
    ['Choose rerun_message_id or regenerate_message_id, not both.', 400]);
  assert.deepEqual(validateChat({ ...base, conversation_id: C1, rerun_message_id: 'not-a-uuid' }), ['Invalid rerun_message_id.', 400]);
  assert.deepEqual(validateChat({ ...base, conversation_id: C1, regenerate_message_id: 'not-a-uuid' }), ['Invalid regenerate_message_id.', 400]);
  assert.deepEqual(validateChat({ ...base, conversation_id: C1, rerun_message_id: M1, persistence: { chatId: 'c1', expectedRevision: 1 } }),
    ['Choose conversation_id or persistence, not both.', 400]);
});

test('PATCH /api/conversations/:id/messages/:msgId edits user prompt, sets editedAt, and truncates newer messages', async () => {
  const db = database();
  const c1 = db.addConversation({ id: C1 });
  const c2 = db.addConversation({ id: C2, owner_id: OTHER });
  db.addMessage(c1, { id: M1, role: 'user', content: 'First prompt' });
  db.addMessage(c1, { id: M2, role: 'assistant', content: 'First reply' });
  db.addMessage(c1, { id: M3, role: 'user', content: 'Second prompt' });
  db.addMessage(c1, { id: M4, role: 'assistant', content: 'Second reply' });
  db.addMessage(c2, { id: M_OTHER, role: 'user', content: 'Other owner prompt' });
  const fetcher = router(db.routes);

  // Edit without truncation keeps newer messages.
  const editOnly = await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M1}`, { content: '  Edited prompt  ' }), { env, fetcher });
  assert.equal(editOnly.status, 200);
  const editBody = await editOnly.json();
  assert.equal(editBody.message.content, 'Edited prompt');
  assert.ok(editBody.message.editedAt);
  assert.equal(editBody.truncatedCount, 0);
  assert.equal(db.messages.filter(m => m.conversation_id === C1).length, 4);

  // Edit with truncateFollowing removes all newer messages and updates conversation preview.
  const truncated = await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M1}`, { content: 'Edited and truncated', truncateFollowing: true }), { env, fetcher });
  assert.equal(truncated.status, 200);
  const truncBody = await truncated.json();
  assert.equal(truncBody.message.content, 'Edited and truncated');
  assert.equal(truncBody.truncatedCount, 3);
  assert.deepEqual(db.messages.filter(m => m.conversation_id === C1).map(m => m.id), [M1]);
  assert.equal(db.conversations.find(c => c.id === C1).last_message_preview, 'Edited and truncated');

  // Reject assistant message edit with 400.
  const mAsst = db.addMessage(c1, { role: 'assistant', content: 'Answer' });
  const badRole = await handleService(call('PATCH', `/api/conversations/${C1}/messages/${mAsst.id}`, { content: 'Nope' }), { env, fetcher });
  assert.equal(badRole.status, 400);

  // Reject missing or unowned message with 404.
  const unowned = await handleService(call('PATCH', `/api/conversations/${C2}/messages/${M_OTHER}`, { content: 'Hijack' }), { env, fetcher });
  assert.equal(unowned.status, 404);
  const missing = await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M4}`, { content: 'Missing' }), { env, fetcher });
  assert.equal(missing.status, 404);

  // Reject invalid content/body with 400.
  assert.equal((await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M1}`, { content: '   ' }), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M1}`, { content: 'x'.repeat(4001) }), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('PATCH', `/api/conversations/${C1}/messages/${M1}`, { content: 'Ok', truncateFollowing: 'yes' }), { env, fetcher })).status, 400);
});

test('POST /api/chat with rerun_message_id skips duplicate user row in both JSON and streaming modes', async () => {
  const db = database();
  const c1 = db.addConversation({ id: C1 });
  db.addMessage(c1, { id: M1, role: 'user', content: 'Edited prompt' });
  db.addMessage(c1, { id: M2, role: 'assistant', content: 'Old answer' });

  // JSON mode
  const jsonFetcher = router([...db.routes, geminiJsonRoute('Fresh JSON reply')]);
  const jsonRes = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    conversation_id: C1,
    rerun_message_id: M1,
    messages: [{ role: 'user', text: 'Edited prompt' }],
  }), { env, fetcher: jsonFetcher });
  assert.equal(jsonRes.status, 200);
  assert.equal((await jsonRes.json()).text, 'Fresh JSON reply');
  assert.equal(db.messages.filter(m => m.role === 'user').length, 1, 'no duplicate user row inserted');
  assert.equal(db.messages.at(-1).role, 'assistant');
  assert.equal(db.messages.at(-1).content, 'Fresh JSON reply');

  // Streaming mode
  const streamFetcher = router([...db.routes, geminiStreamRoute('Fresh streamed reply')]);
  const streamRes = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    stream: true,
    conversation_id: C1,
    rerun_message_id: M1,
    messages: [{ role: 'user', text: 'Edited prompt' }],
  }), { env, fetcher: streamFetcher });
  assert.equal(streamRes.status, 200);
  const events = await readEvents(streamRes);
  assert.equal(events.filter(e => e.type === 'text').map(e => e.delta).join(''), 'Fresh streamed reply');
  assert.equal(db.messages.filter(m => m.role === 'user').length, 1, 'still no duplicate user row');
  assert.equal(db.messages.at(-1).content, 'Fresh streamed reply');

  // Rejects assistant message as rerun_message_id with 400.
  const wrongRole = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    conversation_id: C1,
    rerun_message_id: M2,
    messages: [{ role: 'user', text: 'Edited prompt' }],
  }), { env, fetcher: jsonFetcher });
  assert.equal(wrongRole.status, 400);
});

test('POST /api/chat with regenerate_message_id archives versions, updates row in place, preserves pin/feedback, and caps at 20', async () => {
  const db = database();
  const c1 = db.addConversation({ id: C1 });
  const c2 = db.addConversation({ id: C2, owner_id: OTHER });
  db.addMessage(c1, { id: M1, role: 'user', content: 'Tell me a joke' });
  const asst = db.addMessage(c1, {
    id: M2, role: 'assistant', agent_id: 'dua-ai', content: 'Version 1 reply',
    model: 'gemini-3.8-flash', pinned: true, pinned_at: '2026-12-23T00:00:05Z',
  });
  db.feedback.push({ id: crypto.randomUUID(), owner_id: UID, message_id: M2, kind: 'thumbs_up', created_at: '2026-12-23T00:00:06Z' });
  db.addMessage(c2, { id: M_OTHER, role: 'assistant', content: 'Other reply' });

  // Regenerate #1: archives v1 and saves v2, updates M2 in place.
  const fetcher1 = router([...db.routes, geminiJsonRoute('Version 2 reply')]);
  const res1 = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    conversation_id: C1,
    regenerate_message_id: M2,
    messages: [{ role: 'user', text: 'Tell me a joke' }],
  }), { env, fetcher: fetcher1 });
  assert.equal(res1.status, 200);
  assert.equal(db.messages.filter(m => m.conversation_id === C1).length, 2, 'no extra user or assistant rows created');
  assert.equal(asst.id, M2);
  assert.equal(asst.content, 'Version 2 reply');
  assert.equal(asst.pinned, true, 'pin state preserved');
  assert.equal(db.feedback.length, 1, 'feedback event preserved');
  assert.equal(db.versions.length, 2);
  assert.deepEqual(db.versions.map(v => [v.version_number, v.content]), [[1, 'Version 1 reply'], [2, 'Version 2 reply']]);

  // List versions in ascending order.
  const listRes = await handleService(call('GET', `/api/conversations/${C1}/messages/${M2}/versions`), { env, fetcher: fetcher1 });
  assert.equal(listRes.status, 200);
  const { versions } = await listRes.json();
  assert.deepEqual(versions.map(v => [v.versionNumber, v.content]), [[1, 'Version 1 reply'], [2, 'Version 2 reply']]);

  // Select version 1 and verify active message and last_message_preview update.
  const selectRes = await handleService(call('PUT', `/api/conversations/${C1}/messages/${M2}/versions/${versions[0].id}/select`), { env, fetcher: fetcher1 });
  assert.equal(selectRes.status, 200);
  const selectedBody = await selectRes.json();
  assert.equal(selectedBody.message.content, 'Version 1 reply');
  assert.equal(selectedBody.version.versionNumber, 1);
  assert.equal(asst.content, 'Version 1 reply');
  assert.equal(db.conversations.find(c => c.id === C1).last_message_preview, 'Version 1 reply');

  // Version cap: seed up to MAX_MESSAGE_VERSIONS and regenerate once more -> oldest pruned, max 20 kept.
  for (let v = 3; v <= MAX_MESSAGE_VERSIONS; v++) {
    db.addVersion(asst, { version_number: v, content: `Version ${v} reply` });
  }
  const fetcherCap = router([...db.routes, geminiJsonRoute('Version 21 reply')]);
  const resCap = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    conversation_id: C1,
    regenerate_message_id: M2,
    messages: [{ role: 'user', text: 'Tell me a joke' }],
  }), { env, fetcher: fetcherCap });
  assert.equal(resCap.status, 200);
  assert.equal(db.versions.length, MAX_MESSAGE_VERSIONS);
  assert.equal(db.versions.at(-1).version_number, MAX_MESSAGE_VERSIONS + 1);
  assert.equal(db.versions[0].version_number, 2, 'oldest version was pruned');

  // Reject user message as regenerate_message_id with 400 and unowned with 404.
  assert.equal((await handleService(call('POST', '/api/chat', {
    model: 'Dua', conversation_id: C1, regenerate_message_id: M1, messages: [{ role: 'user', text: 'Hi' }],
  }), { env, fetcher: fetcher1 })).status, 400);
  assert.equal((await handleService(call('GET', `/api/conversations/${C2}/messages/${M_OTHER}/versions`), { env, fetcher: fetcher1 })).status, 404);
  assert.equal((await handleService(call('PUT', `/api/conversations/${C1}/messages/${M1}/versions/${versions[0].id}/select`), { env, fetcher: fetcher1 })).status, 400);
});

test('202701060001 migration and rollback SQL satisfy schema, RLS, trigger, and idempotency requirements', async () => {
  const strip = sql => sql.replace(/^\s*--.*$/gm, '');
  const mig = strip(await readFile(MIGRATIONS + '202701060001_dua_message_versions_edit.sql', 'utf8'));
  const rollback = strip(await readFile(MIGRATIONS + '../rollbacks/202701060001_dua_message_versions_edit.rollback.sql', 'utf8'));

  assert.match(mig, /add column if not exists edited_at timestamptz;/);
  assert.match(mig, /grant update \(content, edited_at, model, token_count, usage\) on public\.dua_messages to authenticated;/);
  assert.match(mig, /create table if not exists public\.dua_message_versions/);
  assert.match(mig, /foreign key \(message_id, owner_id\) references public\.dua_messages \(id, owner_id\) on delete cascade/);
  assert.match(mig, /alter table public\.dua_message_versions enable row level security;/);
  assert.match(mig, /create trigger dua_messages_sync_preview_update/);
  assert.match(mig, /create trigger dua_messages_sync_preview_delete/);
  assert.match(mig, /notify pgrst, 'reload schema';/);

  assert.match(rollback, /drop trigger if exists dua_messages_sync_preview_delete on public\.dua_messages;/);
  assert.match(rollback, /drop trigger if exists dua_messages_sync_preview_update on public\.dua_messages;/);
  assert.match(rollback, /drop function if exists public\.dua_messages_sync_conversation_preview\(\);/);
  assert.match(rollback, /drop table if exists public\.dua_message_versions;/);
  assert.match(rollback, /revoke update \(content, model, token_count, usage\) on public\.dua_messages from authenticated;/);
  assert.match(rollback, /drop column if exists edited_at;/);
  assert.doesNotMatch(rollback, /delete from|drop table if exists public\.dua_messages\b/i);
});
