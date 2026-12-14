// Step 5 memory reorganize: duplicate merge, topic regroup, the Profile and Next actions pages, the
// group-scope privacy rule, the button route and the nightly worker run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import {
  maybeNightlyReorganize, normalizedTitle, parseReorganizeReply, planDuplicateMerge, planTopicRegroup,
  profileBody, reorganizeMemories, resetNightlyReorganize, NEXT_ACTIONS_MEMORY_ID, PROFILE_MEMORY_ID,
} from '../src/core/memory-reorganize.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';

const env = filesEnv;
const TABLE = `${SUPA}/rest/v1/dua_memories`;
const GEMINI = 'https://generativelanguage.googleapis.com/';
const GROUP = 'group:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const owner = { user: { id: UID }, token: 'user-token' };

const row = (id, extra = {}) => ({
  owner_id: UID, memory_id: id, title: id, summary: '', timestamp: '', category: '', url: null,
  scope: 'global', source_conversation_id: null, body: '', tags: [], topic: '', created_at_ms: 1, updated_at_ms: 2, ...extra,
});

const reply = (payload) => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] });

/** dua_memories filtered by owner (standing in for RLS), with PATCH by id or topic and the upsert POST. */
function store(seed, model = () => reply({ summary: 'Builds Dua.', profile: [{ heading: 'Projects', points: ['Builds the Dua app'] }], nextActions: ['Ship step 5'], topics: {} })) {
  const rows = seed.map(r => ({ ...r }));
  const prompts = [];
  const fetcher = router([
    [GEMINI, (url, init) => { prompts.push(JSON.parse(init.body).contents[0].parts[0].text); return model(); }],
    [url => url.startsWith(TABLE), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const ownerId = query.get('owner_id')?.replace(/^eq\./, '');
      const id = query.get('memory_id')?.replace(/^eq\./, '');
      const topic = query.get('topic')?.replace(/^eq\./, '');
      const body = init.body ? JSON.parse(init.body) : null;
      const match = r => (!ownerId || r.owner_id === ownerId) && (id === undefined || r.memory_id === id) && (topic === undefined || r.topic === topic);
      if (method === 'GET') return Response.json(rows.filter(match));
      if (method === 'PATCH') { rows.filter(match).forEach(r => Object.assign(r, body)); return new Response(null, { status: 204 }); }
      if (method === 'DELETE') { for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i])) rows.splice(i, 1); return new Response(null, { status: 204 }); }
      if (method === 'POST') {
        assert.equal(query.get('on_conflict'), 'owner_id,memory_id');
        const at = rows.findIndex(r => r.owner_id === body.owner_id && r.memory_id === body.memory_id);
        if (at >= 0) rows[at] = { ...rows[at], ...body }; else rows.push(body);
        return new Response(null, { status: 201 });
      }
      return Response.json({ error: 'unexpected' }, { status: 500 });
    }],
  ]);
  return { rows, prompts, fetcher };
}

const post = () => new Request('https://dua.test/api/memories/reorganize', { method: 'POST', headers: { authorization: 'Bearer user-token' } });

test('normalizedTitle ignores case, punctuation and spacing', () => {
  assert.equal(normalizedTitle('  Uses  Kotlin! '), 'uses kotlin');
  assert.equal(normalizedTitle('uses-kotlin'), 'uses kotlin');
  assert.equal(normalizedTitle(null), '');
});

test('duplicate merge keeps the longest body, unions tags and never merges across scopes', () => {
  const plans = planDuplicateMerge([
    row('a', { title: 'Uses Kotlin', tags: ['android'], updated_at_ms: 5 }),
    row('b', { title: 'uses kotlin!', summary: 'Prefers Kotlin', tags: ['Android', 'lang'], updated_at_ms: 9 }),
    row('c', { title: 'Uses Kotlin', body: '# Notes', updated_at_ms: 1 }),
    row('d', { title: 'Uses Kotlin', scope: GROUP }),
    row('e', { title: 'Other' }),
  ]);
  assert.equal(plans.length, 1);
  const [plan] = plans;
  assert.equal(plan.keeper.memory_id, 'c');
  assert.deepEqual(plan.deletes.map(r => r.memory_id).sort(), ['a', 'b']);
  // Tags come from the newest duplicate first.
  assert.deepEqual(plan.patch, { summary: 'Prefers Kotlin', tags: ['Android', 'lang'], topic: '' });
});

test('duplicate merge never deletes a duplicate with its own written body', () => {
  const plans = planDuplicateMerge([
    row('a', { title: 'Plan', body: 'long body here' }),
    row('b', { title: 'Plan', body: 'other body' }),
  ]);
  assert.deepEqual(plans, []);
});

test('the generated pages are never merged', () => {
  assert.deepEqual(planDuplicateMerge([row(PROFILE_MEMORY_ID, { title: 'X' }), row('a', { title: 'X' })]), []);
});

test('topic regroup picks the most used spelling', () => {
  assert.deepEqual(planTopicRegroup([
    row('a', { topic: 'Dua App' }), row('b', { topic: 'Dua App' }), row('c', { topic: 'dua  app' }), row('d', { topic: 'Health' }),
  ]), { 'dua  app': 'Dua App' });
  // A tie goes to the spelling with capitals.
  assert.deepEqual(planTopicRegroup([row('a', { topic: 'travel' }), row('b', { topic: 'Travel' })]), { travel: 'Travel' });
});

test('the model reply is validated and secrets or unknown ids are dropped', () => {
  const parsed = parseReorganizeReply('```json\n' + JSON.stringify({
    summary: 'A builder.',
    profile: [{ heading: 'Work', points: ['Builds apps', 'token sk-abcdefghijklmnopqrstuvwxyz123456'] }, { heading: 'Empty', points: [] }],
    nextActions: ['Ship', 7, 'word '.repeat(60)],
    topics: { mem_a: 'Health', mem_unknown: 'Nope', mem_b: 42 },
  }) + '\n```', { allowedIds: new Set(['mem_a', 'mem_b']) });
  assert.deepEqual(parsed.sections, [{ heading: 'Work', points: ['Builds apps'] }]);
  assert.equal(parsed.nextActions.length, 2);
  assert.equal(parsed.nextActions[1].length, 200);
  assert.deepEqual(parsed.topics, { mem_a: 'Health' });
  assert.equal(parseReorganizeReply('not json'), null);
});

test('profileBody writes sections and the source count', () => {
  assert.equal(profileBody([{ heading: 'Work', points: ['A', 'B'] }], 1), '## Work\n\n- A\n- B\n\n_Built from 1 memory._');
});

test('a pass merges, regroups, labels topics and writes both pages from global memories only', async () => {
  const { rows, prompts, fetcher } = store([
    row('mem_a', { title: 'Uses Kotlin', topic: 'Dua App', updated_at_ms: 5 }),
    row('mem_b', { title: 'uses kotlin', tags: ['android'], topic: 'dua app', updated_at_ms: 4 }),
    row('mem_c', { title: 'Morning runs', summary: 'Runs at 6' }),
    row('mem_g', { title: 'Secret group plan', summary: 'Only for the group', scope: GROUP, topic: 'dua app' }),
  ], () => reply({ summary: 'Builds Dua.', profile: [{ heading: 'Projects', points: ['Builds the Dua app'] }], nextActions: ['Ship step 5', 'Plan a run'], topics: { mem_c: 'Health', mem_g: 'Leak' } }));
  const result = await reorganizeMemories({ owner, env, fetcher, now: 1000 });
  assert.equal(result.merged, 1);
  assert.equal(result.deleted, 1);
  assert.equal(result.topicsRenamed, 1);
  assert.equal(result.topicsAssigned, 1);
  assert.equal(result.aiSkipped, false);
  assert.equal(result.sourceCount, 2);
  assert.equal(rows.find(r => r.memory_id === 'mem_b'), undefined);
  assert.deepEqual(rows.find(r => r.memory_id === 'mem_a').tags, ['android']);
  assert.equal(rows.find(r => r.memory_id === 'mem_g').topic, 'Dua App');
  assert.equal(rows.find(r => r.memory_id === 'mem_c').topic, 'Health');
  // The group memory never reaches the model, so the model cannot label or leak it.
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0].includes('Secret group plan'));
  assert.ok(!prompts[0].includes('mem_g'));
  const profile = rows.find(r => r.memory_id === PROFILE_MEMORY_ID);
  assert.equal(profile.scope, 'global');
  assert.equal(profile.category, 'profile');
  assert.match(profile.body, /## Projects\n\n- Builds the Dua app/);
  assert.match(profile.body, /Built from 2 memories/);
  assert.equal(rows.find(r => r.memory_id === NEXT_ACTIONS_MEMORY_ID).body, '- Ship step 5\n- Plan a run');
  assert.equal(result.profile.id, PROFILE_MEMORY_ID);
  assert.equal(result.nextActions.title, 'Next actions');
});

test('without a Gemini key the pass still merges and regroups and skips the pages', async () => {
  const { rows, prompts, fetcher } = store([
    row('mem_a', { title: 'Same', topic: 'Work' }), row('mem_b', { title: 'same', topic: 'work', updated_at_ms: 1 }), row('mem_c', { topic: 'work' }),
  ]);
  const result = await reorganizeMemories({ owner, env: { ...env, GEMINI_API_KEY: '' }, fetcher });
  assert.equal(result.aiSkipped, true);
  assert.equal(result.deleted, 1);
  assert.equal(result.profile, null);
  assert.equal(prompts.length, 0);
  assert.equal(rows.find(r => r.memory_id === PROFILE_MEMORY_ID), undefined);
});

test('the button refuses a second run within a minute and an unreadable model answer', async () => {
  const recent = store([row(PROFILE_MEMORY_ID, { updated_at_ms: 1_000_000 }), row('mem_a')]);
  await assert.rejects(reorganizeMemories({ owner, env, fetcher: recent.fetcher, now: 1_030_000 }), e => e.status === 429);
  const bad = store([row('mem_a')], () => Response.json({ candidates: [{ content: { parts: [{ text: 'oops' }] } }] }));
  await assert.rejects(reorganizeMemories({ owner, env, fetcher: bad.fetcher }), e => e.status === 502);
  assert.equal(bad.rows.find(r => r.memory_id === PROFILE_MEMORY_ID), undefined);
});

test('POST /api/memories/reorganize runs a pass for the signed-in owner', async () => {
  const { rows, fetcher } = store([row('mem_a', { title: 'Likes tea' })]);
  const res = await handleService(post(), { env, fetcher });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.profile.id, PROFILE_MEMORY_ID);
  assert.ok(rows.some(r => r.memory_id === PROFILE_MEMORY_ID));
  const get = await handleService(new Request('https://dua.test/api/memories/reorganize', { headers: { authorization: 'Bearer user-token' } }), { env, fetcher });
  assert.notEqual(get.status, 200);
});

test('POST /api/memories/reorganize without a session is refused before any read', async () => {
  const { fetcher } = store([row('mem_a')]);
  const res = await handleService(new Request('https://dua.test/api/memories/reorganize', { method: 'POST' }), { env, fetcher });
  assert.equal(res.status, 401);
  assert.equal(fetcher.find(TABLE).length, 0);
});

test('the nightly run is opt-in, runs once at 03:00 IST and skips a fresh profile', async () => {
  const at3Ist = Date.parse('2026-12-02T21:40:00Z');
  resetNightlyReorganize();
  const off = store([row('mem_a')]);
  assert.equal(await maybeNightlyReorganize({ owner, env, fetcher: off.fetcher, now: at3Ist }), false);
  assert.equal(off.fetcher.calls.length, 0);

  const on = { ...env, DUA_MEMORY_REORGANIZE_NIGHTLY: '1' };
  const noon = store([row('mem_a')]);
  assert.equal(await maybeNightlyReorganize({ owner, env: on, fetcher: noon.fetcher, now: Date.parse('2026-12-02T06:30:00Z') }), false);
  assert.equal(noon.fetcher.calls.length, 0);

  const night = store([row('mem_a')]);
  assert.equal(await maybeNightlyReorganize({ owner, env: on, fetcher: night.fetcher, now: at3Ist }), true);
  assert.ok(night.rows.some(r => r.memory_id === PROFILE_MEMORY_ID));
  // Same night again: nothing.
  assert.equal(await maybeNightlyReorganize({ owner, env: on, fetcher: night.fetcher, now: at3Ist + 60_000 }), false);

  resetNightlyReorganize();
  const fresh = store([row(PROFILE_MEMORY_ID, { updated_at_ms: at3Ist - 3600_000 }), row('mem_a')]);
  assert.equal(await maybeNightlyReorganize({ owner, env: on, fetcher: fresh.fetcher, now: at3Ist }), false);
  assert.equal(fresh.fetcher.find(GEMINI).length, 0);
  resetNightlyReorganize();
});

test('POST /api/memories/enhance-prompt rewrites a draft with global memories and leaves out group memories', async () => {
  const { prompts, fetcher } = store(
    [
      row('mem_global', { title: 'Prefers Kotlin', summary: 'Use Jetpack Compose without XML.' }),
      row('mem_group', { title: 'Secret group note', summary: 'Weekend plan', scope: GROUP }),
      row(PROFILE_MEMORY_ID, { title: 'My profile', summary: 'Generated page' }),
    ],
    () => Response.json({ candidates: [{ content: { parts: [{ text: 'Write an Android UI card using Kotlin and Jetpack Compose.' }] } }] }),
  );
  const enhanceReq = (body, headers = { authorization: 'Bearer user-token' }) =>
    new Request('https://dua.test/api/memories/enhance-prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  const unauth = await handleService(enhanceReq({ prompt: 'make ui' }, {}), { env, fetcher });
  assert.equal(unauth.status, 401);

  const invalid = await handleService(enhanceReq({ prompt: '   ' }), { env, fetcher });
  assert.equal(invalid.status, 400);

  const res = await handleService(enhanceReq({ prompt: 'make an Android UI card', memoryIds: ['mem_global'] }), { env, fetcher });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.enhancedPrompt, 'Write an Android UI card using Kotlin and Jetpack Compose.');
  assert.equal(json.usedMemoryCount, 1);
  assert.match(prompts[0], /Prefers Kotlin/);
  assert.doesNotMatch(prompts[0], /Secret group note/);
  assert.doesNotMatch(prompts[0], /Generated page/);
});

test('POST /api/memories/enhance-prompt returns original prompt when no safe global memories exist', async () => {
  const { prompts, fetcher } = store([row('mem_group', { title: 'Group only', scope: GROUP })]);
  const res = await handleService(
    new Request('https://dua.test/api/memories/enhance-prompt', {
      method: 'POST',
      headers: { authorization: 'Bearer user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'plan tomorrow' }),
    }),
    { env, fetcher },
  );
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.enhancedPrompt, 'plan tomorrow');
  assert.equal(json.usedMemoryCount, 0);
  assert.equal(prompts.length, 0);
});
