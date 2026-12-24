// Step 5 memory reorganize: duplicate merge, topic regroup, the Profile and Next actions pages, the
// group-scope privacy rule, the button route and the nightly worker run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import {
  maybeNightlyReorganize, normalizedTitle, parseReorganizeReply, planDuplicateMerge, planTopicRegroup,
  postgrestInFilter, profileBody, reorganizeMemories, resetNightlyReorganize, NEXT_ACTIONS_MEMORY_ID, PROFILE_MEMORY_ID,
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

function parsePostgrestFilter(raw) {
  if (raw === null) return null;
  if (raw.startsWith('eq.')) return new Set([raw.slice(3)]);
  if (raw.startsWith('in.(') && raw.endsWith(')')) {
    const inner = raw.slice(4, -1);
    const values = [];
    let i = 0;
    while (i < inner.length) {
      if (inner[i] === '"') {
        i += 1;
        let value = '';
        while (i < inner.length) {
          if (inner[i] === '\\' && i + 1 < inner.length) {
            value += inner[i + 1];
            i += 2;
          } else if (inner[i] === '"') {
            i += 1;
            break;
          } else {
            value += inner[i];
            i += 1;
          }
        }
        values.push(value);
        if (inner[i] === ',') i += 1;
      } else {
        const comma = inner.indexOf(',', i);
        if (comma === -1) { values.push(inner.slice(i)); break; }
        values.push(inner.slice(i, comma));
        i = comma + 1;
      }
    }
    return new Set(values);
  }
  throw new Error(`Unsupported filter: ${raw}`);
}

/** dua_memories filtered by owner (standing in for RLS), with eq/in PATCH/DELETE and single or array upsert POST. */
function store(seed, model = () => reply({ summary: 'Builds Dua.', profile: [{ heading: 'Projects', points: ['Builds the Dua app'] }], nextActions: ['Ship step 5'], topics: {} }), { onTableRequest } = {}) {
  const rows = seed.map(r => ({ ...r }));
  const prompts = [];
  const fetcher = router([
    [GEMINI, (url, init) => { prompts.push(JSON.parse(init.body).contents[0].parts[0].text); return model(); }],
    [url => url.startsWith(TABLE), async (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const body = init.body ? JSON.parse(init.body) : null;
      if (onTableRequest) {
        const override = await onTableRequest({ url, method, query, body, rows });
        if (override) return override;
      }
      const ownerFilter = parsePostgrestFilter(query.get('owner_id'));
      const idFilter = parsePostgrestFilter(query.get('memory_id'));
      const topicFilter = parsePostgrestFilter(query.get('topic'));
      const match = r => (!ownerFilter || ownerFilter.has(r.owner_id))
        && (!idFilter || idFilter.has(r.memory_id))
        && (!topicFilter || topicFilter.has(r.topic));
      if (method === 'GET') return Response.json(rows.filter(match));
      if (method === 'PATCH') { rows.filter(match).forEach(r => Object.assign(r, body)); return new Response(null, { status: 204 }); }
      if (method === 'DELETE') { for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i])) rows.splice(i, 1); return new Response(null, { status: 204 }); }
      if (method === 'POST') {
        assert.equal(query.get('on_conflict'), 'owner_id,memory_id');
        const items = Array.isArray(body) ? body : [body];
        for (const item of items) {
          const at = rows.findIndex(r => r.owner_id === item.owner_id && r.memory_id === item.memory_id);
          if (at >= 0) rows[at] = { ...rows[at], ...item }; else rows.push(item);
        }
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

test('postgrestInFilter quotes and escapes commas, quotes, backslashes and parentheses', () => {
  const values = ['plain', 'a,b', 'say "hi"', 'c\\d', 'work (2026)'];
  const filter = postgrestInFilter(values);
  assert.ok(filter.startsWith('in.(') && filter.endsWith(')'));
  assert.ok(!filter.includes('work (2026)'));
  const decoded = new URL(`https://example.test/?v=${filter}`).searchParams.get('v');
  assert.deepEqual([...parsePostgrestFilter(decoded)], values);
});

test('reorganizeMemories batches deletes, topic renames, chunked topic assignments and summary upserts', async () => {
  const seed = [
    // 2 duplicate merge groups with 4 total deletes
    row('dup_keep_1', { title: 'Uses Kotlin', body: 'keeper body', updated_at_ms: 100 }),
    row('dup_del_1a', { title: 'uses kotlin', tags: ['kotlin'], updated_at_ms: 99 }),
    row('dup_del_1b', { title: 'uses kotlin!', tags: ['android'], updated_at_ms: 98 }),
    row('dup_keep_2', { title: 'Drinks Coffee', body: 'long', updated_at_ms: 100 }),
    row('dup_del_2a', { title: 'drinks coffee', summary: 'Morning espresso', updated_at_ms: 97 }),
    row('dup_del_2b', { title: 'Drinks coffee!', updated_at_ms: 96 }),
    // Topic spelling variants (including special chars) collapsing into one canonical spelling
    row('ren_1', { title: 'App note 1', topic: 'Dua, App (v1)', updated_at_ms: 90 }),
    row('ren_2', { title: 'App note 2', topic: 'Dua, App (v1)', updated_at_ms: 89 }),
    row('ren_3', { title: 'App note 3', topic: 'dua, app (v1)', updated_at_ms: 88 }),
    row('ren_4', { title: 'App note 4', topic: 'DUA,  APP  (v1)', updated_at_ms: 87 }),
  ];
  // 55 untopicked memories (> 50 chunk size) plus 3 for a second topic
  const modelTopics = {};
  for (let i = 0; i < 55; i += 1) {
    const id = i === 0 ? 'mem_id,with"quote\\and(paren)' : `mem_untop_${i}`;
    seed.push(row(id, { title: `Untopicked ${i}`, updated_at_ms: 500 - i }));
    modelTopics[id] = 'Projects';
  }
  for (let i = 0; i < 3; i += 1) {
    const id = `mem_health_${i}`;
    seed.push(row(id, { title: `Health ${i}`, updated_at_ms: 400 - i }));
    modelTopics[id] = 'Health';
  }

  const { rows, fetcher } = store(seed, () => reply({
    summary: 'Organized.',
    profile: [{ heading: 'Projects', points: ['Builds Dua'] }],
    nextActions: ['Ship batching'],
    topics: modelTopics,
  }));

  const result = await reorganizeMemories({ owner, env, fetcher, now: 2000 });
  assert.equal(result.merged, 2);
  assert.equal(result.deleted, 4);
  assert.equal(result.topicsRenamed, 2);
  assert.equal(result.topicsAssigned, 58);

  // Verify data integrity
  for (const delId of ['dup_del_1a', 'dup_del_1b', 'dup_del_2a', 'dup_del_2b']) {
    assert.equal(rows.find(r => r.memory_id === delId), undefined);
  }
  assert.deepEqual(rows.find(r => r.memory_id === 'dup_keep_1').tags, ['kotlin', 'android']);
  assert.equal(rows.find(r => r.memory_id === 'dup_keep_2').summary, 'Morning espresso');
  assert.equal(rows.find(r => r.memory_id === 'ren_3').topic, 'Dua, App (v1)');
  assert.equal(rows.find(r => r.memory_id === 'ren_4').topic, 'Dua, App (v1)');
  assert.equal(rows.find(r => r.memory_id === 'mem_id,with"quote\\and(paren)').topic, 'Projects');
  assert.equal(rows.find(r => r.memory_id === 'mem_untop_54').topic, 'Projects');
  assert.equal(rows.find(r => r.memory_id === 'mem_health_2').topic, 'Health');
  assert.ok(rows.find(r => r.memory_id === PROFILE_MEMORY_ID));
  assert.ok(rows.find(r => r.memory_id === NEXT_ACTIONS_MEMORY_ID));

  // Verify reduced HTTP write counts:
  // 2 keeper PATCHes + 1 batched DELETE + 1 batched rename PATCH + 3 topic assignment PATCHes (50 + 5 + 3) + 1 batched POST = 8 writes (vs 68 serial writes)
  const tableCalls = fetcher.find(TABLE);
  const writes = tableCalls.filter(c => c.method !== 'GET');
  assert.equal(writes.filter(c => c.method === 'DELETE').length, 1);
  assert.equal(writes.filter(c => c.method === 'POST').length, 1);
  assert.equal(writes.filter(c => c.method === 'PATCH').length, 6);
  assert.equal(writes.length, 8);
  const postBody = writes.find(c => c.method === 'POST').json;
  assert.ok(Array.isArray(postBody));
  assert.equal(postBody.length, 2);
});

test('merge safety: a failed keeper PATCH prevents any duplicate DELETE', async () => {
  const { rows, fetcher } = store(
    [
      row('keep_a', { title: 'Uses Kotlin', body: 'keeper', updated_at_ms: 10 }),
      row('del_a', { title: 'uses kotlin', tags: ['kotlin'], updated_at_ms: 5 }),
      row('keep_b', { title: 'Likes Tea', body: 'keeper', updated_at_ms: 10 }),
      row('del_b', { title: 'likes tea', tags: ['tea'], updated_at_ms: 5 }),
    ],
    undefined,
    {
      onTableRequest: ({ method, query }) => {
        if (method === 'PATCH' && query.get('memory_id') === 'eq.keep_a') {
          return new Response(null, { status: 500 });
        }
        return null;
      },
    },
  );
  await assert.rejects(reorganizeMemories({ owner, env, fetcher }), e => e.status === 502);
  const deletes = fetcher.find(TABLE).filter(c => c.method === 'DELETE');
  assert.equal(deletes.length, 0);
  assert.ok(rows.find(r => r.memory_id === 'del_a'));
  assert.ok(rows.find(r => r.memory_id === 'del_b'));
});

test('batched write failures map 401 and 502 status codes and skip summary page upserts', async () => {
  for (const [remoteStatus, expectedStatus] of [[401, 401], [503, 502]]) {
    const { rows, fetcher } = store(
      [
        row('mem_1', { title: 'First memory', updated_at_ms: 10 }),
        row('mem_2', { title: 'Second memory', updated_at_ms: 9 }),
      ],
      () => reply({
        summary: 'Summary.',
        profile: [{ heading: 'Work', points: ['Builds things'] }],
        nextActions: ['Do next'],
        topics: { mem_1: 'Work', mem_2: 'Life' },
      }),
      {
        onTableRequest: ({ method }) => (method === 'PATCH' ? new Response(null, { status: remoteStatus }) : null),
      },
    );
    await assert.rejects(reorganizeMemories({ owner, env, fetcher, now: 5000 }), e => e.status === expectedStatus);
    const posts = fetcher.find(TABLE).filter(c => c.method === 'POST');
    assert.equal(posts.length, 0);
    assert.equal(rows.find(r => r.memory_id === PROFILE_MEMORY_ID), undefined);
    assert.equal(rows.find(r => r.memory_id === NEXT_ACTIONS_MEMORY_ID), undefined);
  }
});

test('batched writes enforce bounded concurrency and fail fast on queued tasks', async () => {
  const seed = [];
  for (let i = 0; i < 14; i += 1) {
    seed.push(row(`keep_${i}`, { title: `Topic ${i}`, body: 'keeper', updated_at_ms: 20 }));
    seed.push(row(`del_${i}`, { title: `topic ${i}`, tags: [`tag_${i}`], updated_at_ms: 10 }));
  }

  let active = 0;
  let maxActive = 0;
  let started = 0;
  const { fetcher } = store(seed, undefined, {
    onTableRequest: async ({ method }) => {
      if (method !== 'PATCH') return null;
      started += 1;
      const callNum = started;
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      if (callNum === 2) return new Response(null, { status: 401 });
      return null;
    },
  });

  await assert.rejects(reorganizeMemories({ owner, env: { ...env, GEMINI_API_KEY: '' }, fetcher }), e => e.status === 401);
  assert.ok(maxActive >= 2 && maxActive <= 8, `expected bounded concurrency 2..8, got ${maxActive}`);
  assert.ok(started < 14, `expected fail-fast to stop scheduling remaining tasks, started ${started}`);
  assert.equal(fetcher.find(TABLE).filter(c => c.method === 'DELETE').length, 0);
});
