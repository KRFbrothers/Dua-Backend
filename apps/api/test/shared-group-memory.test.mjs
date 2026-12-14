import test from 'node:test';
import assert from 'node:assert/strict';
import { loadPrivacySafeMemories, rankMemoryGraph, triggerMemoryAutoExtraction } from '../src/core/artifacts-memories.mjs';
import { conversationHasMembers } from '../src/core/conversations.mjs';
import { filesEnv, SUPA, UID } from './files-helpers.mjs';

// A shared group (a conversation with members) is read by friends, so the owner's global memories
// must never go into its AI replies, and nothing said there may become a global memory.
const env = filesEnv;
const CONV = '33333333-cccc-4ccc-8ccc-cccccccccccc';
const headers = { apikey: 'anon', Authorization: 'Bearer user-token', Accept: 'application/json' };

function recorder(answer) {
  const urls = [];
  const fetcher = async (url, init = {}) => {
    urls.push({ url: decodeURIComponent(String(url)), init });
    return answer(String(url), init);
  };
  return { urls, fetcher };
}

test('conversationHasMembers: true with a member row, false with none, read with the caller token', async () => {
  const withMember = recorder(() => Response.json([{ user_id: 'friend' }]));
  assert.equal(await conversationHasMembers({ base: SUPA, headers, conversationId: CONV, fetcher: withMember.fetcher }), true);
  assert.equal(withMember.urls[0].url, `${SUPA}/rest/v1/dua_conversation_members?select=user_id&conversation_id=eq.${CONV}&limit=1`);
  assert.equal(withMember.urls[0].init.headers.Authorization, 'Bearer user-token');

  const alone = recorder(() => Response.json([]));
  assert.equal(await conversationHasMembers({ base: SUPA, headers, conversationId: CONV, fetcher: alone.fetcher }), false);
});

test('conversationHasMembers fails closed: an error, a non-200 or a bad body counts as shared', async () => {
  const answers = [
    () => { throw new Error('network'); },
    () => new Response('nope', { status: 500 }),
    () => Response.json({ not: 'a list' }),
  ];
  for (const answer of answers) {
    const { fetcher } = recorder(answer);
    assert.equal(await conversationHasMembers({ base: SUPA, headers, conversationId: CONV, fetcher }), true);
  }
});

test('loadPrivacySafeMemories with groupOnly reads only this group, never global', async () => {
  const { urls, fetcher } = recorder(() => Response.json([{ title: 'Repo', scope: `group:${CONV}` }]));
  const rows = await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: CONV, fetcher, groupOnly: true });
  assert.equal(rows.length, 1);
  assert.match(urls[0].url, new RegExp(`&scope=eq\\.group:${CONV}&`));
  assert.equal(urls[0].url.includes('global'), false);
});

test('loadPrivacySafeMemories and formatMemories exclude forgotten rows', async () => {
  const { urls, fetcher } = recorder(() => Response.json([
    { memory_id: 'm1', title: 'Uses Kotlin', summary: 'Android UI', scope: 'global', forgotten: false },
    { memory_id: 'm2', title: 'Old secret', summary: 'Forgotten item', scope: 'global', forgotten: true },
  ]));
  const rows = await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: CONV, fetcher });
  assert.deepEqual(rows.map(r => r.memory_id), ['m1']);
  assert.match(urls[0].url, /forgotten=not\.is\.true/);
  const formatted = formatMemories([
    { title: 'Uses Kotlin', summary: 'Android UI', scope: 'global', forgotten: false },
    { title: 'Old secret', summary: 'Forgotten item', scope: 'global', forgotten: true },
  ]);
  assert.equal(formatted, '- [global] Uses Kotlin: Android UI');
});

test('loadPrivacySafeMemories with groupOnly and no valid id reads nothing', async () => {
  const { urls, fetcher } = recorder(() => Response.json([{ title: 'x', scope: 'global' }]));
  assert.deepEqual(await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: 'not-a-uuid', fetcher, groupOnly: true }), []);
  assert.equal(urls.length, 0);
});

test('loadPrivacySafeMemories in a private chat still reads global plus this thread', async () => {
  const { urls, fetcher } = recorder(() => Response.json([]));
  await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: CONV, fetcher });
  assert.match(urls[0].url, new RegExp(`&scope=in\\.\\(global,group:${CONV}\\)&`));
});

function extraction(groupOnly, conversationId = CONV) {
  let done;
  const saved = new Promise(resolve => { done = resolve; });
  const rows = [];
  let generated = false;
  const fetcher = async (url, init = {}) => {
    const text = String(url);
    if (text.includes(':generateContent')) {
      generated = true;
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ memories: [
        { title: 'Prefers Kotlin', summary: 'Uses Kotlin for Android.', category: 'preference', scope: 'global', topic: 'Coding' },
      ] }) }] } }] });
    }
    if (text.startsWith(`${SUPA}/rest/v1/dua_memories`) && init.method === 'POST') {
      rows.push(JSON.parse(init.body));
      done();
      return new Response(null, { status: 201 });
    }
    return Response.json([]);
  };
  triggerMemoryAutoExtraction({
    userText: 'I always write Android code in Kotlin', assistantText: 'Noted.', conversationId, groupOnly,
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  return { saved, rows, generatedRef: () => generated };
}

test('auto-capture in a shared group saves a "global" fact as this group only', async () => {
  const run = extraction(true);
  await run.saved;
  assert.equal(run.rows.length, 1);
  assert.equal(run.rows[0].scope, `group:${CONV}`);
  assert.equal(run.rows[0].source_conversation_id, CONV);
});

test('auto-capture in a private chat keeps a "global" fact global', async () => {
  const run = extraction(false);
  await run.saved;
  assert.equal(run.rows[0].scope, 'global');
  assert.equal(run.rows[0].source_conversation_id, null);
});

test('auto-capture with groupOnly and no valid conversation id saves nothing', async () => {
  const run = extraction(true, null);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(run.generatedRef(), false);
  assert.equal(run.rows.length, 0);
});

test('rankMemoryGraph promotes query-matched memories and 1-hop topic/tag neighbors while falling back to recency', () => {
  const rows = [
    { memory_id: 'm1', title: 'Groceries list', summary: 'Milk and bread', topic: 'Home', tags: ['shopping'] },
    { memory_id: 'm2', title: 'Kotlin style guide', summary: 'Use immutable state', topic: 'Android UI', tags: ['kotlin'] },
    { memory_id: 'm3', title: 'Compose navigation rule', summary: 'Single-activity backstack', topic: 'Android UI', tags: ['compose'] },
    { memory_id: 'm4', title: 'Gradle wrapper hint', summary: 'Use Java 17 toolchain', topic: 'Build', tags: ['kotlin'] },
    { memory_id: 'm5', title: 'Weather check', summary: 'Rainy weekend', topic: 'Misc', tags: ['weather'] },
  ];
  const ranked = rankMemoryGraph(rows, 'How should we organize Kotlin code?', { limit: 3 });
  assert.deepEqual(ranked.map(r => r.memory_id), ['m2', 'm4', 'm3']);
  const unmatched = rankMemoryGraph(rows, 'completely unrelated gibberish xyz', { limit: 2 });
  assert.deepEqual(unmatched.map(r => r.memory_id), ['m1', 'm2']);
});

test('loadPrivacySafeMemories with query selects tags/topic, expands candidate limit, and preserves groupOnly isolation', async () => {
  const { urls, fetcher } = recorder(() => Response.json([
    { memory_id: 'g1', title: 'Group deploy note', summary: 'Ship beta APK', topic: 'Release', tags: ['apk'], scope: `group:${CONV}` },
    { memory_id: 'g2', title: 'Signing checklist', summary: 'Verify keystore alias', topic: 'Release', tags: ['android'], scope: `group:${CONV}` },
  ]));
  const rows = await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: CONV, fetcher, groupOnly: true, query: 'APK release checklist' });
  assert.equal(rows.length, 2);
  assert.match(urls[0].url, /tags,topic/);
  assert.match(urls[0].url, new RegExp(`&scope=eq\\.group:${CONV}&`));
  assert.equal(urls[0].url.includes('global'), false);
});

test('loadPrivacySafeMemories and formatMemories exclude forgotten rows', async () => {
  const { urls, fetcher } = recorder(() => Response.json([
    { memory_id: 'm1', title: 'Uses Kotlin', summary: 'Android UI', scope: 'global', forgotten: false },
    { memory_id: 'm2', title: 'Old secret', summary: 'Forgotten item', scope: 'global', forgotten: true },
  ]));
  const rows = await loadPrivacySafeMemories({ base: SUPA, headers, ownerId: UID, conversationId: CONV, fetcher });
  assert.deepEqual(rows.map(r => r.memory_id), ['m1']);
  assert.match(urls[0].url, /forgotten=not\.is\.true/);
  const formatted = formatMemories([
    { title: 'Uses Kotlin', summary: 'Android UI', scope: 'global', forgotten: false },
    { title: 'Old secret', summary: 'Forgotten item', scope: 'global', forgotten: true },
  ]);
  assert.equal(formatted, '- [global] Uses Kotlin: Android UI');
});
