import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { OFFICIAL_AGENTS, getStarterSkills, SLUG_REGEX } from '../src/core/agents-skills.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = { ...filesEnv, GEMINI_API_KEY: 'test-gemini-key', GEMINI_MODEL: 'gemini-3.8-flash' };
const workflowEnv = { ...env, DUA_WORKFLOWS_ENABLED: '1' };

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
  const agents = [];
  const skills = [];
  const instructions = [];
  const triggers = [];
  const notifications = [];
  const deviceTokens = [];
  const enqueued = [];
  let clock = Date.parse('2026-11-19T00:00:00Z');
  const stamp = () => new Date(clock += 1000).toISOString();
  const ownerOf = init => new Headers(init.headers).get('authorization') === 'Bearer user-token' ? UID : 'nobody';
  const eq = (query, name) => query.get(name)?.replace(/^eq\./, '');

  const filter = (rows, query, owner) => rows.filter(row => {
    if (row.owner_id !== owner) return false;
    for (const name of ['id', 'owner_id', 'agent_id']) {
      const value = query.get(name);
      if (value?.startsWith('in.(')) {
        if (!value.slice(4, -1).split(',').includes(row[name])) return false;
      } else if (query.has(name) && row[name] !== eq(query, name)) return false;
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

  const tables = {
    dua_agents: agents,
    dua_agent_skills: skills,
    dua_agent_instructions: instructions,
    dua_agent_triggers: triggers,
    dua_notifications: notifications,
    dua_device_tokens: deviceTokens,
  };

  const routes = [
    [url => url === `${SUPA}/rest/v1/rpc/dua_workflow_enqueue`, (url, init) => {
      const headers = new Headers(init.headers);
      if (headers.get('authorization') !== 'Bearer user-token' || headers.get('apikey') === env.SUPABASE_SERVICE_ROLE_KEY)
        return Response.json({ message: 'denied' }, { status: 401 });
      const body = JSON.parse(init.body);
      if (body.p_owner !== UID) return Response.json({ message: 'denied' }, { status: 403 });
      if (enqueued.some(run => run.workflow_id === body.p_workflow && run.status === 'queued'))
        return Response.json({ message: 'workflow_active' }, { status: 409 });
      const run = { id: crypto.randomUUID(), owner_id: body.p_owner, workflow_id: body.p_workflow, title: body.p_title, request_key: body.p_key,
        definition: body.p_definition, status: 'queued', attempt: 1, steps: [] };
      enqueued.push(run);
      return Response.json(run);
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/`), (url, init) => {
      const parsed = new URL(url);
      const table = parsed.pathname.split('/').pop();
      const rows = tables[table];
      if (!rows) return Response.json({ error: 'not found' }, { status: 404 });
      const query = parsed.searchParams;
      const owner = ownerOf(init);
      const method = init.method || 'GET';
      const headers = new Headers(init.headers);

      // Verify that database calls use user token + anon key, never service_role key
      if (headers.get('apikey') === env.SUPABASE_SERVICE_ROLE_KEY) {
        return Response.json({ error: 'Service role key not allowed on user tables!' }, { status: 500 });
      }

      if (method === 'GET') {
        return Response.json(sort(filter(rows, query, owner), query.get('order')));
      }

      if (method === 'POST') {
        const body = JSON.parse(init.body);
        if (body.owner_id !== owner) return Response.json({ message: 'row-level security' }, { status: 403 });

        const prefer = headers.get('prefer') || '';
        const isUpsert = prefer.includes('resolution=merge-duplicates');
        const existingIdx = body.id ? rows.findIndex(r => r.id === body.id && r.owner_id === body.owner_id) : -1;

        if (existingIdx >= 0) {
          if (isUpsert) {
            rows[existingIdx] = { ...rows[existingIdx], ...body, updated_at: stamp() };
            return Response.json([rows[existingIdx]], { status: 200 });
          }
          return Response.json({ message: 'duplicate key' }, { status: 409 });
        }

        const row = { id: crypto.randomUUID(), created_at: stamp(), updated_at: stamp(), ...body };
        rows.push(row);
        return Response.json([row], { status: 201 });
      }

      if (method === 'PATCH') {
        const changed = filter(rows, query, owner);
        const patch = JSON.parse(init.body);
        for (const row of changed) Object.assign(row, patch, { updated_at: stamp() });
        return Response.json(changed);
      }

      if (method === 'DELETE') {
        const removed = filter(rows, query, owner);
        for (const row of removed) {
          const idx = rows.indexOf(row);
          if (idx >= 0) rows.splice(idx, 1);
        }
        return Response.json(removed);
      }

      return Response.json({ error: 'unexpected method' }, { status: 500 });
    }],
    [url => url.includes('generativelanguage.googleapis.com'), (url, init) => {
      // The Gemini key travels only in the x-goog-api-key header, never in the URL.
      if (new URL(url).search !== '' || new Headers(init.headers).get('x-goog-api-key') !== env.GEMINI_API_KEY)
        return Response.json({ error: 'Gemini key must be sent only in the x-goog-api-key header' }, { status: 400 });
      const body = JSON.parse(init.body);
      const text = body.contents?.[0]?.parts?.[0]?.text || '';
      if (text.includes('system prompt')) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'You are a specialized test agent assistant.' }] } }]
        });
      }
      if (text.includes('specialized skill specification')) {
        return Response.json({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  title: 'Generated Skill',
                  summary: 'A generated skill for testing.',
                  body: '# Generated Skill\n\nInstructions here.'
                })
              }]
            }
          }]
        });
      }
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Generic reply' }] } }] });
    }]
  ];

  return { agents, skills, instructions, triggers, notifications, deviceTokens, enqueued, routes };
}

test('starter skills load from dua_agent_prompts.json and official agents are defined', () => {
  const starters = getStarterSkills();
  assert.equal(starters.length, 5);
  const starterIds = starters.map(s => s.id);
  assert.deepEqual(starterIds, ['frontend-developer', 'backend-architect', 'api-tester', 'devops-automator', 'code-reviewer']);

  assert.equal(OFFICIAL_AGENTS.length, 1);
  assert.equal(OFFICIAL_AGENTS[0].id, 'dua-ai');
  assert.equal(OFFICIAL_AGENTS[0].name, 'Dua AI');
  assert.equal(OFFICIAL_AGENTS[0].description, 'Fast everyday chat, tools, skills, and multi-step execution.');
  assert.equal(OFFICIAL_AGENTS[0].mode, 'agent');
  assert.equal(OFFICIAL_AGENTS[0].pinned, true);
  assert.equal(OFFICIAL_AGENTS[0].isOfficial, true);

  assert.ok(SLUG_REGEX.test('frontend-developer'));
  assert.ok(SLUG_REGEX.test('my-agent-1'));
  assert.ok(!SLUG_REGEX.test('My Agent'));
  assert.ok(!SLUG_REGEX.test('-leading-dash'));
});

test('GET /api/agents returns official agents merged with custom agents', async () => {
  const db = database();
  const fetcher = router(db.routes);

  const res = await handleService(call('GET', '/api/agents'), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.agents.length, 1);
  assert.equal(data.agents[0].id, 'dua-ai');
  assert.equal(data.agents[0].name, 'Dua AI');
  assert.equal(data.agents[0].isOfficial, true);
  assert.equal(data.agents[0].pinned, true);
});

test('POST /api/agents creates a custom agent and rejects invalid or official ids', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // Reject official id
  const badOfficial = await handleService(call('POST', '/api/agents', { id: 'dua-ai', name: 'Fake' }), { env, fetcher });
  assert.equal(badOfficial.status, 400);

  // Reject invalid mode
  const badMode = await handleService(call('POST', '/api/agents', { name: 'Agent', mode: 'invalid' }), { env, fetcher });
  assert.equal(badMode.status, 400);

  // Create valid agent
  const res = await handleService(call('POST', '/api/agents', {
    name: 'Code Reviewer Pro',
    description: 'Expert reviewer',
    mode: 'auto',
    systemPrompt: 'Review carefully.'
  }), { env, fetcher });
  assert.equal(res.status, 201);
  const created = (await res.json()).agent;
  assert.equal(created.name, 'Code Reviewer Pro');
  assert.equal(created.id, 'code-reviewer-pro');
  assert.equal(created.isOfficial, false);

  // GET /api/agents now has the official agent plus the custom one
  const list = await (await handleService(call('GET', '/api/agents'), { env, fetcher })).json();
  assert.equal(list.agents.length, 2);
});

test('GET /api/agents/:id returns agent details or 404', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // Official agent returns without DB record
  const official = await handleService(call('GET', '/api/agents/dua-ai'), { env, fetcher });
  assert.equal(official.status, 200);
  assert.equal((await official.json()).agent.id, 'dua-ai');

  // Unknown agent returns 404
  const unknown = await handleService(call('GET', '/api/agents/unknown-agent'), { env, fetcher });
  assert.equal(unknown.status, 404);
});

test('PUT and DELETE /api/agents/:id respects official protection', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // Official agent cannot be deleted
  const delOfficial = await handleService(call('DELETE', '/api/agents/dua-ai'), { env, fetcher });
  assert.equal(delOfficial.status, 400);

  // Owner decision 2026-12-07: only DUA_AI_OWNER_USER_ID may customize Dua AI. Unset fails closed.
  const putUnset = await handleService(call('PUT', '/api/agents/dua-ai', { systemPrompt: 'x' }), { env, fetcher });
  assert.equal(putUnset.status, 403);
  assert.deepEqual(await putUnset.json(), { error: 'Only the Dua AI owner can edit Dua AI.' });
  const putOther = await handleService(call('PUT', '/api/agents/dua-ai', { systemPrompt: 'x' }), { env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher });
  assert.equal(putOther.status, 403);
  assert.equal(db.agents.length, 0, 'a refused edit writes nothing');

  // The Dua AI owner can customize it via PUT
  const ownerEnv = { ...env, DUA_AI_OWNER_USER_ID: UID };
  const putOfficial = await handleService(call('PUT', '/api/agents/dua-ai', {
    description: 'Customized Dua AI',
    systemPrompt: 'Be super helpful.'
  }), { env: ownerEnv, fetcher });
  assert.equal(putOfficial.status, 200);
  const updatedOfficial = (await putOfficial.json()).agent;
  assert.equal(updatedOfficial.description, 'Customized Dua AI');
  assert.equal(updatedOfficial.systemPrompt, 'Be super helpful.');
  assert.equal(updatedOfficial.editable, true);

  // Owner sees the customization; mismatched DUA_AI_OWNER_USER_ID is refused (403); when unset, default read-only Dua AI is returned.
  const ownerList = await (await handleService(call('GET', '/api/agents'), { env: ownerEnv, fetcher })).json();
  assert.equal(ownerList.agents[0].systemPrompt, 'Be super helpful.');
  assert.equal(ownerList.agents[0].editable, true);
  const mismatchedRes = await handleService(call('GET', '/api/agents'), { env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher });
  assert.equal(mismatchedRes.status, 403);
  const unsetList = await (await handleService(call('GET', '/api/agents'), { env, fetcher })).json();
  assert.equal(unsetList.agents[0].systemPrompt, '');
  assert.equal(unsetList.agents[0].description, OFFICIAL_AGENTS[0].description);
  assert.equal(unsetList.agents[0].editable, false);
  assert.equal(unsetList.agents.filter(a => a.id === 'dua-ai').length, 1);
  const otherOne = await (await handleService(call('GET', '/api/agents/dua-ai'), { env, fetcher })).json();
  assert.equal(otherOne.agent.systemPrompt, '');
  assert.equal(otherOne.agent.editable, false);

  // Nobody can delete it, the owner included
  const delByOwner = await handleService(call('DELETE', '/api/agents/dua-ai'), { env: ownerEnv, fetcher });
  assert.equal(delByOwner.status, 400);

  // Custom agent create, update, delete
  await handleService(call('POST', '/api/agents', { id: 'test-agent', name: 'Test Agent' }), { env, fetcher });
  const putCustom = await handleService(call('PUT', '/api/agents/test-agent', { name: 'Renamed Test' }), { env, fetcher });
  assert.equal(putCustom.status, 200);
  assert.equal((await putCustom.json()).agent.name, 'Renamed Test');

  const delCustom = await handleService(call('DELETE', '/api/agents/test-agent'), { env, fetcher });
  assert.equal(delCustom.status, 204);

  const getDeleted = await handleService(call('GET', '/api/agents/test-agent'), { env, fetcher });
  assert.equal(getDeleted.status, 404);
});

test('GET /api/skills returns starter skills merged with custom skills and overrides', async () => {
  const db = database();
  const fetcher = router(db.routes);

  const res = await handleService(call('GET', '/api/skills'), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.skills.length, 5);
  assert.equal(data.skills[0].id, 'frontend-developer');
  assert.equal(data.skills[0].isStarter, true);
  assert.equal(data.skills[0].enabled, true);
});

test('POST, PUT, and DELETE /api/skills handles starter and custom skills correctly', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // POST with starter id is rejected
  const badPost = await handleService(call('POST', '/api/skills', { id: 'frontend-developer', title: 'New Frontend' }), { env, fetcher });
  assert.equal(badPost.status, 409);

  // POST custom skill
  const postCustom = await handleService(call('POST', '/api/skills', {
    title: 'Database Tuner',
    summary: 'Optimizes SQL queries',
    body: 'Tune Postgres queries and indexes.'
  }), { env, fetcher });
  assert.equal(postCustom.status, 201);
  const skill = (await postCustom.json()).skill;
  assert.equal(skill.id, 'database-tuner');
  assert.equal(skill.isStarter, false);

  // PUT starter skill to disable it
  const putStarter = await handleService(call('PUT', '/api/skills/frontend-developer', { enabled: false }), { env, fetcher });
  assert.equal(putStarter.status, 200);
  assert.equal((await putStarter.json()).skill.enabled, false);

  // DELETE starter skill is rejected
  const delStarter = await handleService(call('DELETE', '/api/skills/frontend-developer'), { env, fetcher });
  assert.equal(delStarter.status, 400);

  // DELETE custom skill succeeds
  const delCustom = await handleService(call('DELETE', '/api/skills/database-tuner'), { env, fetcher });
  assert.equal(delCustom.status, 204);
});

test('POST /api/agents/generate-prompt generates system prompt using AI', async () => {
  const db = database();
  const fetcher = router(db.routes);

  const res = await handleService(call('POST', '/api/agents/generate-prompt', {
    name: 'Python Pro',
    description: 'Expert Python software engineer'
  }), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.systemPrompt);
  assert.match(data.systemPrompt, /specialized test agent assistant/);
});

test('POST /api/skills/generate generates skill specification using AI', async () => {
  const db = database();
  const fetcher = router(db.routes);

  const res = await handleService(call('POST', '/api/skills/generate', {
    title: 'Android Architect',
    description: 'Specialist in Android Architecture Components and Jetpack Compose'
  }), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.skill);
  assert.equal(data.skill.title, 'Generated Skill');
  assert.equal(data.skill.summary, 'A generated skill for testing.');
  assert.match(data.skill.body, /# Generated Skill/);
});

test('Security & owner lock: non-owner and unauthenticated access are blocked', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // Unauthenticated -> 401
  const noAuth = await handleService(call('GET', '/api/agents', undefined, { token: '' }), { env, fetcher });
  assert.equal(noAuth.status, 401);

  // Non-owner email -> 403
  const badOwnerFetcher = router(db.routes, { email: 'stranger@example.com' });
  const forbidden = await handleService(call('GET', '/api/agents'), { env, fetcher: badOwnerFetcher });
  assert.equal(forbidden.status, 403);
});

// ─── Phase 4C: Proactive Agents (Instructions & Triggers) ─────────────────────

test('Phase 4C: Proactive Agents — Instructions CRUD (GET, POST, PUT, DELETE)', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // 1. POST instruction
  const postRes = await handleService(call('POST', '/api/agents/dua-ai/instructions', {
    instruction: 'Always format Kotlin code with official style guidelines',
    isActive: true,
  }), { env, fetcher });
  assert.equal(postRes.status, 201);
  const { instruction } = await postRes.json();
  assert.ok(instruction.id);
  assert.equal(instruction.agentId, 'dua-ai');
  assert.equal(instruction.instruction, 'Always format Kotlin code with official style guidelines');
  assert.equal(instruction.isActive, true);

  // 2. GET instructions list
  const listRes = await handleService(call('GET', '/api/agents/dua-ai/instructions'), { env, fetcher });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.instructions.length, 1);
  assert.equal(listJson.instructions[0].id, instruction.id);

  // 3. GET single instruction
  const getSingle = await handleService(call('GET', `/api/agents/dua-ai/instructions/${instruction.id}`), { env, fetcher });
  assert.equal(getSingle.status, 200);
  assert.equal((await getSingle.json()).instruction.id, instruction.id);

  // 4. PUT instruction (deactivate)
  const putRes = await handleService(call('PUT', `/api/agents/dua-ai/instructions/${instruction.id}`, {
    isActive: false,
  }), { env, fetcher });
  assert.equal(putRes.status, 200);
  assert.equal((await putRes.json()).instruction.isActive, false);

  // 5. DELETE instruction
  const delRes = await handleService(call('DELETE', `/api/agents/dua-ai/instructions/${instruction.id}`), { env, fetcher });
  assert.equal(delRes.status, 204);

  // 6. Verify empty list
  const emptyList = await handleService(call('GET', '/api/agents/dua-ai/instructions'), { env, fetcher });
  assert.equal(emptyList.status, 200);
  assert.equal((await emptyList.json()).instructions.length, 0);
});

test('Phase 4C: Proactive Agents — Triggers CRUD & Run (GET, POST, PUT, DELETE, POST /run)', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // 1. POST trigger
  const postRes = await handleService(call('POST', '/api/agents/dua-ai/triggers', {
    triggerType: 'schedule',
    cronExpr: '0 9 * * 1-5',
    prompt: 'Summarize unread GitHub PRs and morning tasks',
    enabled: true,
  }), { env, fetcher });
  assert.equal(postRes.status, 201);
  const { trigger } = await postRes.json();
  assert.ok(trigger.id);
  assert.equal(trigger.agentId, 'dua-ai');
  assert.equal(trigger.triggerType, 'schedule');
  assert.equal(trigger.cronExpr, '0 9 * * 1-5');
  assert.equal(trigger.prompt, 'Summarize unread GitHub PRs and morning tasks');
  assert.equal(trigger.enabled, true);
  assert.equal(trigger.lastRunAt, null);

  // 2. GET triggers list
  const listRes = await handleService(call('GET', '/api/agents/dua-ai/triggers'), { env, fetcher });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.triggers.length, 1);
  assert.equal(listJson.triggers[0].id, trigger.id);

  // 3. GET single trigger
  const getSingle = await handleService(call('GET', `/api/agents/dua-ai/triggers/${trigger.id}`), { env, fetcher });
  assert.equal(getSingle.status, 200);
  assert.equal((await getSingle.json()).trigger.id, trigger.id);

  // 4. PUT trigger (update cron and prompt)
  const putRes = await handleService(call('PUT', `/api/agents/dua-ai/triggers/${trigger.id}`, {
    cronExpr: '0 10 * * 1-5',
    prompt: 'Updated morning summary',
  }), { env, fetcher });
  assert.equal(putRes.status, 200);
  const updatedTrigger = (await putRes.json()).trigger;
  assert.equal(updatedTrigger.cronExpr, '0 10 * * 1-5');
  assert.equal(updatedTrigger.prompt, 'Updated morning summary');

  // 5. POST run trigger manually
  const runRes = await handleService(call('POST', `/api/agents/dua-ai/triggers/${trigger.id}/run`), { env: workflowEnv, fetcher });
  assert.equal(runRes.status, 200);
  const runJson = await runRes.json();
  assert.equal(runJson.triggered, true);
  assert.ok(runJson.trigger.lastRunAt);
  assert.deepEqual(runJson.push, { dispatched: false, reason: 'queued', count: 0 });
  assert.equal(runJson.status, 'queued');
  assert.ok(runJson.runId);

  // 6. DELETE trigger
  const delRes = await handleService(call('DELETE', `/api/agents/dua-ai/triggers/${trigger.id}`), { env, fetcher });
  assert.equal(delRes.status, 204);

  // 7. Verify empty list
  const emptyList = await handleService(call('GET', '/api/agents/dua-ai/triggers'), { env, fetcher });
  assert.equal(emptyList.status, 200);
  assert.equal((await emptyList.json()).triggers.length, 0);
});

test('schedule triggers require supported cron with at least 15 minutes between runs', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const schedule = cronExpr => handleService(call('POST', '/api/agents/dua-ai/triggers', {
    triggerType: 'schedule', cronExpr, prompt: 'Check the cafe schedule',
  }), { env, fetcher });

  for (const cronExpr of ['* * * * *', '*/10 * * * *']) {
    const response = await schedule(cronExpr);
    assert.equal(response.status, 400, cronExpr);
    assert.equal((await response.json()).error, 'Schedules can run at most every 15 minutes.');
  }
  for (const cronExpr of ['*/15 * * * *', '0 * * * *']) {
    assert.equal((await schedule(cronExpr)).status, 201, cronExpr);
  }
  const unsupported = await schedule('0 9 * * MON');
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error, 'This schedule is not supported. Use 5 fields: minute hour day month weekday.');

  const created = await schedule('0 8 * * *');
  const trigger = (await created.json()).trigger;
  const invalidUpdate = await handleService(call('PUT', `/api/agents/dua-ai/triggers/${trigger.id}`, {
    cronExpr: '* * * * *',
  }), { env, fetcher });
  assert.equal(invalidUpdate.status, 400);
  assert.equal((await invalidUpdate.json()).error, 'Schedules can run at most every 15 minutes.');

  const webhook = await handleService(call('POST', '/api/agents/dua-ai/triggers', {
    triggerType: 'webhook', prompt: 'Check the cafe webhook',
  }), { env, fetcher });
  assert.equal(webhook.status, 201);
});

test('K6: trigger run queues a real agent run for the worker and sends no push at request time', async () => {
  const db = database();
  db.agents.push({ id: 'research-bot', owner_id: UID, name: 'Research Bot', system_prompt: 'You are Research Bot.' });
  const fetcher = router([
    ...db.routes,
    [url => url.includes('fcm.googleapis.com') || url.includes('generativelanguage.googleapis.com'), () => { throw new Error('no provider or push at request time'); }],
  ]);
  const conversationId = '11111111-2222-4333-8444-555555555555';
  db.triggers.push({ id: '22222222-3333-4444-8555-666666666666', owner_id: UID, agent_id: 'research-bot', conversation_id: conversationId,
    trigger_type: 'schedule', cron_expr: '0 9 * * *', prompt: 'Morning research digest', enabled: true, last_run_at: null, created_at: '2026-11-19T00:00:00Z' });
  db.deviceTokens.push({ owner_id: UID, token: 'device-fcm-token', platform: 'android' });

  const runRes = await handleService(call('POST', '/api/agents/research-bot/triggers/22222222-3333-4444-8555-666666666666/run', { source: { type: 'agent_trigger', triggerId: 'forged' } }),
    { env: { ...workflowEnv, FCM_PROJECT_ID: 'dua-project', FCM_ACCESS_TOKEN: 'ya29.test' }, fetcher });
  assert.equal(runRes.status, 200);
  const runJson = await runRes.json();
  assert.deepEqual(runJson.push, { dispatched: false, reason: 'queued', count: 0 });
  assert.equal(runJson.status, 'queued');
  assert.equal(runJson.runId, db.enqueued[0].id);
  assert.equal(db.notifications.length, 0);
  assert.ok(db.triggers[0].last_run_at);

  const run = db.enqueued[0];
  assert.equal(run.workflow_id, 'agent-trigger:22222222-3333-4444-8555-666666666666');
  assert.match(run.request_key, /^run:22222222-3333-4444-8555-666666666666:\d+$/);
  assert.equal(run.title, 'Trigger: Research Bot');
  assert.deepEqual(run.definition.source, { type: 'agent_trigger', triggerId: '22222222-3333-4444-8555-666666666666', triggerType: 'schedule', agentId: 'research-bot', conversationId });
  assert.equal(run.definition.steps.length, 1);
  assert.equal(run.definition.steps[0].prompt, 'Morning research digest');
  assert.equal(run.definition.steps[0].agentId, 'research-bot');
  assert.deepEqual(run.definition.steps[0].allowedTools, ['fetch_url', 'google_search', 'search_documents']);

  // A second run while the first is still active is refused, not duplicated.
  const again = await handleService(call('POST', '/api/agents/research-bot/triggers/22222222-3333-4444-8555-666666666666/run'), { env: workflowEnv, fetcher });
  assert.equal(again.status, 409);
  assert.equal(db.enqueued.length, 1);
});

test('K6: trigger run needs the workflow worker flag and never enqueues without it', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const created = await handleService(call('POST', '/api/agents/dua-ai/triggers', { triggerType: 'webhook', prompt: 'Pending summary' }), { env, fetcher });
  const { trigger } = await created.json();
  const res = await handleService(call('POST', `/api/agents/dua-ai/triggers/${trigger.id}/run`), { env, fetcher });
  assert.equal(res.status, 503);
  assert.equal(db.enqueued.length, 0);
  assert.equal(db.notifications.length, 0);
  assert.equal(db.triggers[0].last_run_at ?? null, null);
});

test('Phase 4C: Proactive Agents — Validation & 404s for nonexistent agents or invalid triggers', async () => {
  const db = database();
  const fetcher = router(db.routes);

  // Nonexistent agent -> 404
  const noAgent = await handleService(call('GET', '/api/agents/non-existent-agent-slug/instructions'), { env, fetcher });
  assert.equal(noAgent.status, 404);

  // Empty instruction -> 400
  const emptyInst = await handleService(call('POST', '/api/agents/dua-ai/instructions', { instruction: '   ' }), { env, fetcher });
  assert.equal(emptyInst.status, 400);

  // Invalid triggerType -> 400
  const badTriggerType = await handleService(call('POST', '/api/agents/dua-ai/triggers', {
    triggerType: 'invalid_type',
    prompt: 'Do something',
  }), { env, fetcher });
  assert.equal(badTriggerType.status, 400);

  // Schedule trigger without cronExpr -> 400
  const noCron = await handleService(call('POST', '/api/agents/dua-ai/triggers', {
    triggerType: 'schedule',
    prompt: 'Do something',
  }), { env, fetcher });
  assert.equal(noCron.status, 400);

  // Nonexistent trigger run -> 404
  const fakeId = '00000000-0000-0000-0000-000000000000';
  const badRun = await handleService(call('POST', `/api/agents/dua-ai/triggers/${fakeId}/run`), { env, fetcher });
  assert.equal(badRun.status, 404);
});

test('agent triggers are owner-only: a friend or any non-owner gets 403 on every trigger route, with no trigger read or write', async () => {
  const TID = '33333333-4444-4555-8666-777777777777';
  const routes = [
    ['GET', '/api/agents/dua-ai/triggers'],
    ['POST', '/api/agents/dua-ai/triggers', { triggerType: 'schedule', cronExpr: '0 8 * * *', prompt: 'Morning brief' }],
    ['GET', `/api/agents/dua-ai/triggers/${TID}`],
    ['PUT', `/api/agents/dua-ai/triggers/${TID}`, { enabled: false }],
    ['DELETE', `/api/agents/dua-ai/triggers/${TID}`],
    ['POST', `/api/agents/dua-ai/triggers/${TID}/run`],
    ['GET', '/api/agents/my-bot/triggers'],
    ['POST', '/api/agents/my-bot/triggers', { triggerType: 'webhook', prompt: 'x' }],
  ];
  // A DUA_FRIEND_EMAILS address (no longer signs in: refused by the owner lock), and the allowed email
  // when DUA_AI_OWNER_USER_ID names someone else.
  const cases = [
    { email: 'friend@example.com', env: { ...workflowEnv, DUA_FRIEND_EMAILS: 'friend@example.com' }, error: 'Only the configured personal account can use Agents.' },
    { email: 'owner@example.com', env: { ...workflowEnv, DUA_AI_OWNER_USER_ID: OTHER }, error: 'Only the configured personal account can use Agents.' },
  ];
  for (const { email, env: caseEnv, error } of cases) {
    const db = database();
    db.triggers.push({ id: TID, owner_id: UID, agent_id: 'dua-ai', trigger_type: 'schedule', cron_expr: '0 8 * * *', prompt: 'p', enabled: true });
    const fetcher = router(db.routes, { email });
    for (const [method, path, body] of routes) {
      const res = await handleService(call(method, path, body), { env: caseEnv, fetcher });
      assert.equal(res.status, 403, `${email} ${method} ${path}`);
      assert.equal((await res.json()).error, error);
    }
    assert.equal(fetcher.find(`${SUPA}/rest/v1/dua_agent_triggers`).length, 0, 'no trigger row is read or written');
    assert.equal(fetcher.find(`${SUPA}/rest/v1/dua_agents`).length, 0, 'no agent row is read');
    assert.equal(db.enqueued.length, 0, 'no run is queued');
    assert.equal(db.triggers.length, 1);
  }
});

test('Dua AI instructions are owner-only: a friend or any non-owner gets 403, with no instruction read or write', async () => {
  const IID = '44444444-5555-4666-8777-888888888888';
  const routes = [
    ['GET', '/api/agents/dua-ai/instructions'],
    ['POST', '/api/agents/dua-ai/instructions', { instruction: 'Answer in Hinglish' }],
    ['GET', `/api/agents/dua-ai/instructions/${IID}`],
    ['PUT', `/api/agents/dua-ai/instructions/${IID}`, { isActive: false }],
    ['DELETE', `/api/agents/dua-ai/instructions/${IID}`],
  ];
  // A DUA_FRIEND_EMAILS address no longer signs in, so the owner lock refuses it first.
  const cases = [
    { email: 'friend@example.com', env: { ...env, DUA_FRIEND_EMAILS: 'friend@example.com' }, error: 'Only the configured personal account can use Agents.' },
    { email: 'owner@example.com', env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, error: 'Only the configured personal account can use Agents.' },
  ];
  for (const { email, env: caseEnv, error } of cases) {
    const db = database();
    const fetcher = router(db.routes, { email });
    for (const [method, path, body] of routes) {
      const res = await handleService(call(method, path, body), { env: caseEnv, fetcher });
      assert.equal(res.status, 403, `${email} ${method} ${path}`);
      assert.equal((await res.json()).error, error);
    }
    assert.equal(fetcher.find(`${SUPA}/rest/v1/dua_agent_instructions`).length, 0, 'no instruction row is read or written');
    assert.equal(db.instructions.length, 0);
  }
});

// Skill catalog (migration 202612050001): shared read-only rows, read with the user's token + anon key.
function catalogRoute(rows, table = 'dua_skill_catalog') {
  const writes = [];
  const route = [url => url.startsWith(`${SUPA}/rest/v1/${table}`), (url, init) => {
    const headers = new Headers(init.headers);
    if (headers.get('apikey') !== env.SUPABASE_ANON_KEY || headers.get('authorization') !== 'Bearer user-token')
      return Response.json({ message: 'catalog must be read with the user token and the anon key' }, { status: 401 });
    if ((init.method || 'GET') !== 'GET') {
      writes.push(init.method);
      return Response.json({ message: `permission denied for table ${table}` }, { status: 403 });
    }
    const query = new URL(url).searchParams;
    let list = [...rows];
    if (query.has('slug')) list = list.filter(row => row.slug === query.get('slug').replace(/^eq\./, ''));
    if (query.has('category')) list = list.filter(row => row.category === query.get('category').replace(/^eq\./, ''));
    if (query.has('search_tsv')) {
      const words = query.get('search_tsv').replace(/^wfts\(english\)\./, '').toLowerCase().split(/\s+/).filter(Boolean);
      list = list.filter(row => words.every(word => `${row.slug} ${row.title ?? row.name} ${row.description}`.toLowerCase().includes(word)));
    }
    list.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
    const total = list.length;
    const offset = Number(query.get('offset') || 0);
    const limit = Number(query.get('limit') || total);
    const fields = (query.get('select') || '*').split(',');
    const page = list.slice(offset, offset + limit).map(row => fields[0] === '*' ? row : Object.fromEntries(fields.map(field => [field, row[field]])));
    const range = page.length ? `${offset}-${offset + page.length - 1}/${total}` : `*/${total}`;
    return Response.json(page, { headers: { 'content-range': range } });
  }];
  return { route, writes };
}

const CATALOG = [
  { slug: 'pdf-summarizer', title: 'PDF Summarizer', description: 'Summarize long PDF documents into key points.', category: 'document', version: '1.2.0', body_md: '# PDF Summarizer\n\nRead the PDF and list the key points.', source_url: 'https://example.com/pdf', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' },
  { slug: 'sql-tuner', title: 'SQL Tuner', description: 'Tune slow Postgres queries and indexes.', category: 'development', version: '1.0.0', body_md: '# SQL Tuner\n\nExplain, then index.', source_url: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
  { slug: 'meeting-notes', title: 'Meeting Notes', description: 'Turn a meeting transcript into notes and action items.', category: 'productivity', version: '2.0.0', body_md: '# Meeting Notes', source_url: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
  { slug: 'invoice-drafter', title: 'Invoice Drafter', description: 'Draft a clean invoice document from a list of items.', category: 'document', version: '1.0.0', body_md: '# Invoice', source_url: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
];

function catalogSetup() {
  const db = database();
  const catalog = catalogRoute(CATALOG);
  const fetcher = router([catalog.route, ...db.routes]);
  return { db, catalog, fetcher };
}

test('GET /api/skills/catalog pages lightweight metadata with q, category, limit and offset and an accurate installed flag', async () => {
  const { db, fetcher } = catalogSetup();
  db.skills.push({ id: 'pdf-summarizer', owner_id: UID, agent_id: 'dua-ai', title: 'PDF Summarizer', summary: '', body: 'x', enabled: true });
  db.skills.push({ id: 'meeting-notes', owner_id: OTHER, agent_id: 'dua-ai', title: 'Other person', summary: '', body: 'x', enabled: true });

  const all = await handleService(call('GET', '/api/skills/catalog'), { env, fetcher });
  assert.equal(all.status, 200);
  const page = await all.json();
  assert.equal(page.total, 4);
  assert.equal(page.limit, 25);
  assert.equal(page.offset, 0);
  assert.deepEqual(page.categories, ['productivity', 'development', 'creative', 'business', 'document', 'communication', 'research', 'automation']);
  assert.deepEqual(page.skills.map(s => s.slug), ['invoice-drafter', 'meeting-notes', 'pdf-summarizer', 'sql-tuner']);
  for (const skill of page.skills) {
    assert.deepEqual(Object.keys(skill).sort(), ['category', 'description', 'installed', 'slug', 'title', 'version']);
    assert.equal('bodyMd' in skill || 'body_md' in skill, false);
  }
  // Only the caller's own row counts: another account's meeting-notes copy does not.
  assert.deepEqual(page.skills.map(s => s.installed), [false, false, true, false]);
  const listCall = fetcher.find(`${SUPA}/rest/v1/dua_skill_catalog`)[0];
  assert.doesNotMatch(decodeURIComponent(listCall.url), /body_md/);
  assert.equal(listCall.headers.get('prefer'), 'count=exact');

  const searched = await (await handleService(call('GET', '/api/skills/catalog?q=' + encodeURIComponent('  summarize; PDF)  ')), { env, fetcher })).json();
  assert.deepEqual(searched.skills.map(s => s.slug), ['pdf-summarizer']);
  assert.equal(searched.skills[0].installed, true);
  assert.equal(searched.total, 1);
  const searchUrl = new URL(fetcher.find(`${SUPA}/rest/v1/dua_skill_catalog`).at(-1).url);
  assert.equal(searchUrl.searchParams.get('search_tsv'), 'wfts(english).summarize PDF');

  const docs = await (await handleService(call('GET', '/api/skills/catalog?category=Document&limit=1&offset=1'), { env, fetcher })).json();
  assert.equal(docs.total, 2);
  assert.equal(docs.limit, 1);
  assert.equal(docs.offset, 1);
  assert.deepEqual(docs.skills.map(s => s.slug), ['pdf-summarizer']);

  const capped = await (await handleService(call('GET', '/api/skills/catalog?limit=500'), { env, fetcher })).json();
  assert.equal(capped.limit, 50);

  const empty = await (await handleService(call('GET', '/api/skills/catalog?offset=40'), { env, fetcher })).json();
  assert.deepEqual(empty.skills, []);
  assert.equal(empty.total, 4);

  assert.equal((await handleService(call('GET', '/api/skills/catalog?category=gaming'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/skills/catalog?limit=abc'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/skills/catalog?offset=-1'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', '/api/skills/catalog', {}), { env, fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/skills/catalog', undefined, { token: null }), { env, fetcher })).status, 401);
});

test('GET /api/skills/catalog/:slug returns the full bodyMd, 404 for an unknown slug and 400 for an invalid one', async () => {
  const { db, fetcher } = catalogSetup();
  const res = await handleService(call('GET', '/api/skills/catalog/pdf-summarizer'), { env, fetcher });
  assert.equal(res.status, 200);
  const { skill } = await res.json();
  assert.equal(skill.bodyMd, CATALOG[0].body_md);
  assert.equal(skill.version, '1.2.0');
  assert.equal(skill.category, 'document');
  assert.equal(skill.sourceUrl, 'https://example.com/pdf');
  assert.equal(skill.installed, false);

  db.skills.push({ id: 'sql-tuner', owner_id: UID, agent_id: 'dua-ai', title: 'SQL Tuner', summary: '', body: 'x', enabled: true });
  const installed = await (await handleService(call('GET', '/api/skills/catalog/sql-tuner'), { env, fetcher })).json();
  assert.equal(installed.skill.installed, true);
  assert.equal(installed.skill.sourceUrl, null);

  assert.equal((await handleService(call('GET', '/api/skills/catalog/does-not-exist'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/skills/catalog/Bad%20Slug'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/skills/catalog/-leading-dash'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/skills/catalog/pdf-summarizer/extra'), { env, fetcher })).status, 404);
});

test('POST /api/skills/install copies a catalog skill into the caller dua_agent_skills with the user token and anon key', async () => {
  const { db, catalog, fetcher } = catalogSetup();
  const res = await handleService(call('POST', '/api/skills/install', { slug: 'pdf-summarizer' }), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.installed, true);
  assert.equal(data.version, '1.2.0');
  assert.equal(data.skill.id, 'pdf-summarizer');
  assert.equal(data.skill.enabled, true);
  assert.equal(data.skill.body, CATALOG[0].body_md);
  assert.equal(data.skill.summary, CATALOG[0].description);
  assert.equal(db.skills.length, 1);
  assert.equal(db.skills[0].owner_id, UID);

  for (const req of fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`))) {
    assert.equal(req.headers.get('apikey'), env.SUPABASE_ANON_KEY);
    assert.equal(req.headers.get('authorization'), 'Bearer user-token');
    assert.notEqual(req.headers.get('apikey'), env.SUPABASE_SERVICE_ROLE_KEY);
  }
  const upsert = fetcher.calls.find(c => c.method === 'POST' && c.url.startsWith(`${SUPA}/rest/v1/dua_agent_skills`));
  assert.match(upsert.url, /on_conflict=id,owner_id/);
  assert.match(upsert.headers.get('prefer'), /resolution=merge-duplicates/);
  assert.deepEqual(catalog.writes, [], 'install must never write the shared catalog');

  // Now listed as installed, and shows up in GET /api/skills as a custom skill chat can use.
  const list = await (await handleService(call('GET', '/api/skills/catalog?q=pdf'), { env, fetcher })).json();
  assert.equal(list.skills[0].installed, true);
  const mine = await (await handleService(call('GET', '/api/skills'), { env, fetcher })).json();
  assert.ok(mine.skills.some(s => s.id === 'pdf-summarizer' && s.isStarter === false && s.enabled));

  // Installing again after a disable re-enables the same row instead of failing.
  db.skills[0].enabled = false;
  const again = await handleService(call('POST', '/api/skills/install', { slug: 'pdf-summarizer' }), { env, fetcher });
  assert.equal(again.status, 200);
  assert.equal(db.skills.length, 1);
  assert.equal(db.skills[0].enabled, true);

  assert.equal((await handleService(call('POST', '/api/skills/install', { slug: 'missing-skill' }), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('POST', '/api/skills/install', { slug: 'Bad Slug' }), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', '/api/skills/install', {}), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', '/api/skills/install', { slug: getStarterSkills()[0].id }), { env, fetcher })).status, 409);
  assert.equal((await handleService(call('GET', '/api/skills/install'), { env, fetcher })).status, 405);
});

test('POST /api/skills/install trims a 120 character catalog title to the 100 character dua_agent_skills limit', async () => {
  const db = database();
  const long = { ...CATALOG[1], slug: 'long-title', title: 'T'.repeat(120) };
  const fetcher = router([catalogRoute([long]).route, ...db.routes]);
  const res = await handleService(call('POST', '/api/skills/install', { slug: 'long-title' }), { env, fetcher });
  assert.equal(res.status, 200);
  assert.equal(db.skills[0].title.length, 100);
});

test('skill catalog answers 503 when the dua_skill_catalog migration is not applied', async () => {
  const db = database();
  const fetcher = router(db.routes); // no catalog route: the generic fake answers 404 for unknown tables
  const res = await handleService(call('GET', '/api/skills/catalog'), { env, fetcher });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /dua_skill_catalog migration/);
});

// Agent catalog (migration 202612060001): same shared read-only pattern, installs into dua_agents.
const AGENT_CATALOG = [
  { slug: 'launch-planner', name: 'Launch Planner', description: 'Plans a product launch with dates, owners and risks.', category: 'productivity', mode: 'reasoning', version: '1.1.0', system_prompt: 'You plan launches.', source_url: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-02T00:00:00Z' },
  { slug: 'code-reviewer-pro', name: 'Code Reviewer Pro', description: 'Reviews a diff for bugs and risky changes.', category: 'engineering', mode: 'auto', version: '1.0.0', system_prompt: 'You review code.', source_url: 'https://example.com/cr', created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
  { slug: 'budget-coach', name: 'Budget Coach', description: 'Builds a monthly budget from income and expenses.', category: 'finance', mode: 'auto', version: '1.0.0', system_prompt: 'You coach budgets.', source_url: null, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' },
];

function agentCatalogSetup(rows = AGENT_CATALOG) {
  const db = database();
  const catalog = catalogRoute(rows, 'dua_agent_catalog');
  const fetcher = router([catalog.route, ...db.routes]);
  return { db, catalog, fetcher };
}

test('GET /api/agents/catalog pages metadata with q, category, limit and offset and an installed flag for the caller only', async () => {
  const { db, fetcher } = agentCatalogSetup();
  db.agents.push({ id: 'budget-coach', owner_id: UID, name: 'Budget Coach', description: '', mode: 'auto', system_prompt: 'x', pinned: false, is_official: false });
  db.agents.push({ id: 'launch-planner', owner_id: OTHER, name: 'Other person', description: '', mode: 'auto', system_prompt: 'x', pinned: false, is_official: false });

  const res = await handleService(call('GET', '/api/agents/catalog'), { env, fetcher });
  assert.equal(res.status, 200);
  const page = await res.json();
  assert.equal(page.total, 3);
  assert.equal(page.limit, 25);
  assert.deepEqual(page.categories, ['productivity', 'engineering', 'design', 'content', 'marketing', 'sales', 'finance', 'research', 'education', 'support', 'life']);
  assert.deepEqual(page.agents.map(a => a.slug), ['budget-coach', 'code-reviewer-pro', 'launch-planner']);
  assert.deepEqual(page.agents.map(a => a.installed), [true, false, false]);
  for (const agent of page.agents) {
    assert.deepEqual(Object.keys(agent).sort(), ['category', 'description', 'installed', 'mode', 'name', 'slug', 'version']);
  }
  const listCall = fetcher.find(`${SUPA}/rest/v1/dua_agent_catalog`)[0];
  assert.doesNotMatch(decodeURIComponent(listCall.url), /system_prompt/);
  assert.equal(listCall.headers.get('prefer'), 'count=exact');

  const searched = await (await handleService(call('GET', '/api/agents/catalog?q=' + encodeURIComponent('launch!! ')), { env, fetcher })).json();
  assert.deepEqual(searched.agents.map(a => a.slug), ['launch-planner']);
  const searchUrl = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agent_catalog`).at(-1).url);
  assert.equal(searchUrl.searchParams.get('search_tsv'), 'wfts(english).launch');

  const eng = await (await handleService(call('GET', '/api/agents/catalog?category=Engineering'), { env, fetcher })).json();
  assert.deepEqual(eng.agents.map(a => a.slug), ['code-reviewer-pro']);
  const paged = await (await handleService(call('GET', '/api/agents/catalog?limit=1&offset=2'), { env, fetcher })).json();
  assert.deepEqual(paged.agents.map(a => a.slug), ['launch-planner']);
  assert.equal((await (await handleService(call('GET', '/api/agents/catalog?limit=999'), { env, fetcher })).json()).limit, 50);
  const past = await (await handleService(call('GET', '/api/agents/catalog?offset=40'), { env, fetcher })).json();
  assert.deepEqual(past.agents, []);
  assert.equal(past.total, 3);

  assert.equal((await handleService(call('GET', '/api/agents/catalog?category=document'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/agents/catalog?limit=x'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', '/api/agents/catalog', {}), { env, fetcher })).status, 405);
  assert.equal((await handleService(call('GET', '/api/agents/catalog', undefined, { token: null }), { env, fetcher })).status, 401);
});

test('GET /api/agents/catalog/:slug returns the system prompt for the preview, 404 unknown, 400 invalid', async () => {
  const { fetcher } = agentCatalogSetup();
  const res = await handleService(call('GET', '/api/agents/catalog/code-reviewer-pro'), { env, fetcher });
  assert.equal(res.status, 200);
  const { agent } = await res.json();
  assert.equal(agent.systemPrompt, 'You review code.');
  assert.equal(agent.sourceUrl, 'https://example.com/cr');
  assert.equal(agent.installed, false);
  assert.equal((await handleService(call('GET', '/api/agents/catalog/nope'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/agents/catalog/Bad%20Slug'), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('GET', '/api/agents/catalog/code-reviewer-pro/extra'), { env, fetcher })).status, 404);
});

test('POST /api/agents/install copies a catalog agent into the caller dua_agents with the user token, keeps pinned on reinstall', async () => {
  const { db, catalog, fetcher } = agentCatalogSetup();
  const res = await handleService(call('POST', '/api/agents/install', { slug: 'launch-planner' }), { env, fetcher });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.installed, true);
  assert.equal(data.version, '1.1.0');
  assert.equal(data.agent.id, 'launch-planner');
  assert.equal(data.agent.name, 'Launch Planner');
  assert.equal(data.agent.mode, 'reasoning');
  assert.equal(data.agent.systemPrompt, 'You plan launches.');
  assert.equal(data.agent.isOfficial, false);
  assert.equal(db.agents.length, 1);
  assert.equal(db.agents[0].owner_id, UID);

  for (const req of fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`))) {
    assert.equal(req.headers.get('apikey'), env.SUPABASE_ANON_KEY);
    assert.equal(req.headers.get('authorization'), 'Bearer user-token');
  }
  const upsert = fetcher.calls.find(c => c.method === 'POST' && c.url.startsWith(`${SUPA}/rest/v1/dua_agents`));
  assert.match(upsert.url, /on_conflict=id,owner_id/);
  assert.match(upsert.headers.get('prefer'), /resolution=merge-duplicates/);
  assert.equal('pinned' in JSON.parse(upsert.body), false, 'install must not reset pinned');
  assert.deepEqual(catalog.writes, [], 'install must never write the shared catalog');

  // Listed in GET /api/agents as a custom agent, and as installed in the catalog.
  const mine = await (await handleService(call('GET', '/api/agents'), { env, fetcher })).json();
  assert.ok(mine.agents.some(a => a.id === 'launch-planner' && a.isOfficial === false));
  const list = await (await handleService(call('GET', '/api/agents/catalog?q=launch'), { env, fetcher })).json();
  assert.equal(list.agents[0].installed, true);

  // Reinstall refreshes the prompt but keeps the user's pin.
  db.agents[0].pinned = true;
  db.agents[0].system_prompt = 'edited';
  assert.equal((await handleService(call('POST', '/api/agents/install', { slug: 'launch-planner' }), { env, fetcher })).status, 200);
  assert.equal(db.agents.length, 1);
  assert.equal(db.agents[0].pinned, true);
  assert.equal(db.agents[0].system_prompt, 'You plan launches.');

  assert.equal((await handleService(call('POST', '/api/agents/install', { slug: 'missing-agent' }), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('POST', '/api/agents/install', { slug: 'Bad Slug' }), { env, fetcher })).status, 400);
  assert.equal((await handleService(call('POST', '/api/agents/install', {}), { env, fetcher })).status, 400);
  for (const reserved of ['dua-ai', 'catalog', 'install', 'generate-prompt'])
    assert.equal((await handleService(call('POST', '/api/agents/install', { slug: reserved }), { env, fetcher })).status, 409, reserved);
  assert.equal((await handleService(call('GET', '/api/agents/install'), { env, fetcher })).status, 405);
});

test('agent catalog answers 503 when the dua_agent_catalog migration is not applied', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const res = await handleService(call('GET', '/api/agents/catalog'), { env, fetcher });
  assert.equal(res.status, 503);
  assert.match((await res.json()).error, /dua_agent_catalog migration/);
});

test('chat dispatch uses a stored Dua AI prompt only for the Dua AI owner', async () => {
  const { loadAvailableAgents } = await import('../src/core/conversations.mjs');
  const rows = [
    { id: 'dua-ai', name: 'My Dua', mode: 'agent', system_prompt: 'owner prompt' },
    { id: 'helper', name: 'Helper', mode: 'auto', system_prompt: 'helper prompt' },
  ];
  const fetcher = async () => Response.json(rows);
  const args = { base: SUPA, headers: { apikey: 'k' }, fetcher };

  const owner = await loadAvailableAgents({ ...args, ownerId: UID, aiOwnerId: UID });
  assert.equal(owner.find(a => a.id === 'dua-ai').systemPrompt, 'owner prompt');

  for (const aiOwnerId of [OTHER, null]) {
    const other = await loadAvailableAgents({ ...args, ownerId: UID, aiOwnerId });
    const dua = other.find(a => a.id === 'dua-ai');
    assert.equal(dua.systemPrompt, '');
    assert.equal(dua.name, 'Dua AI');
    assert.equal(other.find(a => a.id === 'helper').systemPrompt, 'helper prompt', 'own custom agents still work');
  }
});

// Team agents (owner decisions A3, A5, A6/A7, 2026-12-07). The Dua AI owner shares agents with the
// friend circle; friends use them read only. Personal agents stay private.
function teamSetup({ aiOwner = OTHER, teamRows = null } = {}) {
  const db = database();
  const team = teamRows || [
    { id: 'research', owner_id: OTHER, name: 'Research', description: 'Finds sources', mode: 'auto', system_prompt: 'secret team prompt', model: 'm-1', pinned: false, is_official: false, kind: 'team', created_at: 't', updated_at: 't' },
  ];
  // Someone else's personal agent: must never reach the caller.
  const privateRow = { id: 'diary', owner_id: OTHER, name: 'Diary', mode: 'auto', system_prompt: 'private', pinned: false, is_official: false, kind: 'personal' };
  const serviceReads = [];
  const serviceRoute = [(url, init) => new Headers(init.headers).get('apikey') === env.SUPABASE_SERVICE_ROLE_KEY && url.startsWith(`${SUPA}/rest/v1/dua_agents`), url => {
    const query = new URL(url).searchParams;
    serviceReads.push(url);
    const rows = [...team, privateRow].filter(row =>
      row.owner_id === query.get('owner_id')?.replace(/^eq\./, '')
      && (!query.has('kind') || row.kind === query.get('kind').replace(/^eq\./, ''))
      && (!query.has('id') || row.id === query.get('id').replace(/^eq\./, '')));
    return Response.json(rows);
  }];
  const fetcher = router([serviceRoute, ...db.routes]);
  return { db, fetcher, serviceReads, teamEnv: { ...env, DUA_AI_OWNER_USER_ID: aiOwner } };
}

test('team agents: the read-only friend view is gone, so GET /api/agents lists only the caller\'s own agents', async () => {
  // The friends part was removed (2026-12-15): someone who is not the Dua AI owner no longer gets the
  // owner's team agents in the list or by id, and never anyone else's personal agent.
  const { db, fetcher, serviceReads, teamEnv } = teamSetup({ aiOwner: '' });
  db.agents.push({ id: 'mine', owner_id: UID, name: 'Mine', mode: 'auto', system_prompt: 'p', pinned: false, is_official: false, created_at: 't', updated_at: 't' });
  const list = await (await handleService(call('GET', '/api/agents'), { env: teamEnv, fetcher })).json();
  const ids = list.agents.map(a => a.id);
  assert.deepEqual(ids, ['dua-ai', 'mine']);
  const mine = list.agents.find(a => a.id === 'mine');
  assert.equal(mine.kind, 'personal');
  assert.equal(mine.editable, true);

  assert.equal((await handleService(call('GET', '/api/agents/research'), { env: teamEnv, fetcher })).status, 404);
  assert.equal((await handleService(call('GET', '/api/agents/diary'), { env: teamEnv, fetcher })).status, 404);
  assert.equal(serviceReads.length, 0, 'no service-role read of team agents for the agent list');
});

test('team agents: a friend cannot edit, delete, share or touch instructions and triggers of a team agent', async () => {
  const { fetcher, teamEnv } = teamSetup();
  const put = await handleService(call('PUT', '/api/agents/research', { name: 'Mine now' }), { env: teamEnv, fetcher });
  assert.equal(put.status, 403);
  assert.equal((await handleService(call('DELETE', '/api/agents/research'), { env: teamEnv, fetcher })).status, 403);
  assert.equal((await handleService(call('GET', '/api/agents/research/instructions'), { env: teamEnv, fetcher })).status, 403);
  assert.equal((await handleService(call('POST', '/api/agents/research/triggers', { type: 'schedule' }), { env: teamEnv, fetcher })).status, 403);
  // An unknown agent is still a plain 404 and an invalid kind is 400 for the owner.
  const own = teamSetup({ aiOwner: '' });
  assert.equal((await handleService(call('PUT', '/api/agents/nope', { name: 'x' }), { env: own.teamEnv, fetcher: own.fetcher })).status, 404);

  const create = await handleService(call('POST', '/api/agents', { name: 'Shared', kind: 'team' }), { env: teamEnv, fetcher });
  assert.equal(create.status, 403);
  assert.equal((await handleService(call('POST', '/api/agents', { name: 'Bad', kind: 'public' }), { env: own.teamEnv, fetcher: own.fetcher })).status, 400);
});

test('team agents: a friend can create many personal agents, saved without a kind field', async () => {
  const { db, fetcher, teamEnv } = teamSetup({ aiOwner: '' });
  for (const name of ['One', 'Two', 'Three']) {
    const res = await handleService(call('POST', '/api/agents', { name, kind: 'personal' }), { env: teamEnv, fetcher });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).agent.kind, 'personal');
  }
  assert.equal(db.agents.length, 3);
  assert.ok(db.agents.every(row => !('kind' in row)), 'personal saves work before the kind column exists');
  const put = await handleService(call('PUT', '/api/agents/one', { kind: 'team' }), { env: teamEnv, fetcher });
  assert.equal(put.status, 403, 'a friend cannot share their agent');
});

test('team agents: only the Dua AI owner creates and shares team agents, with their own token', async () => {
  const { db, fetcher, serviceReads, teamEnv } = teamSetup({ aiOwner: UID, teamRows: [] });
  const res = await handleService(call('POST', '/api/agents', { name: 'Planner', kind: 'team', systemPrompt: 'plan' }), { env: teamEnv, fetcher });
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.agent.kind, 'team');
  assert.equal(body.agent.editable, true);
  assert.equal(db.agents[0].kind, 'team');
  assert.equal(db.agents[0].owner_id, UID);

  const put = await handleService(call('PUT', '/api/agents/planner', { kind: 'personal' }), { env: teamEnv, fetcher });
  assert.equal(put.status, 200);
  assert.equal(db.agents[0].kind, 'personal');

  const list = await (await handleService(call('GET', '/api/agents'), { env: teamEnv, fetcher })).json();
  assert.equal(list.agents.find(a => a.id === 'planner').systemPrompt, 'plan', 'the owner sees their own prompt');
  assert.equal(serviceReads.length, 0, 'the owner list needs no service role read');
});

test('team agents: no Dua AI owner or no service key means no team agents, and nothing breaks', async () => {
  const { loadTeamAgents } = await import('../src/core/agents-skills.mjs');
  const { fetcher } = teamSetup();
  assert.deepEqual(await loadTeamAgents({ env, fetcher }), []);
  assert.deepEqual(await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER, SUPABASE_SERVICE_ROLE_KEY: '' }, fetcher }), []);
  // Before 202612170001 PostgREST answers 400 for the unknown kind column.
  const missingColumn = router([[`${SUPA}/rest/v1/dua_agents`, () => Response.json({ message: 'column dua_agents.kind does not exist' }, { status: 400 })]]);
  assert.deepEqual(await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher: missingColumn }), []);
  // A row that is not the owner's team row is dropped even if the store returned it.
  const wrong = router([[`${SUPA}/rest/v1/dua_agents`, () => Response.json([{ id: 'x', owner_id: UID, kind: 'team' }, { id: 'y', owner_id: OTHER, kind: 'personal' }])]]);
  assert.deepEqual(await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher: wrong }), []);
});

test('chat dispatch: team agents join every member\'s list, and the member\'s own agent with the same id wins', async () => {
  const { loadAvailableAgents } = await import('../src/core/conversations.mjs');
  const rows = [{ id: 'research', name: 'My Research', mode: 'auto', system_prompt: 'my prompt' }];
  const teamAgents = [
    { id: 'research', name: 'Research', mode: 'auto', system_prompt: 'team prompt' },
    { id: 'planner', name: 'Planner', mode: 'agent', system_prompt: 'plan prompt' },
    { id: 'dua-ai', name: 'Fake', system_prompt: 'never' },
  ];
  const list = await loadAvailableAgents({ base: SUPA, headers: { apikey: 'k' }, ownerId: UID, teamAgents, fetcher: async () => Response.json(rows) });
  assert.deepEqual(list.map(a => a.id), ['dua-ai', 'research', 'planner']);
  assert.equal(list.find(a => a.id === 'research').systemPrompt, 'my prompt');
  assert.equal(list.find(a => a.id === 'planner').systemPrompt, 'plan prompt');
  assert.equal(list.find(a => a.id === 'dua-ai').systemPrompt, '');

  const down = await loadAvailableAgents({ base: SUPA, headers: { apikey: 'k' }, ownerId: UID, teamAgents, fetcher: async () => new Response('', { status: 503 }) });
  assert.equal(down.customUnavailable, true);
  assert.ok(down.some(a => a.id === 'planner'), 'team agents still work while the own list is down');
});

test('team agents: a missing service key or column is logged as a warning, never thrown (audit N-4)', async () => {
  const { loadTeamAgents } = await import('../src/core/agents-skills.mjs');
  const warnings = [];
  const original = console.warn;
  console.warn = message => warnings.push(String(message));
  try {
    await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER, SUPABASE_SERVICE_ROLE_KEY: '' } });
    const missingColumn = router([[`${SUPA}/rest/v1/dua_agents`, () => Response.json({ message: 'no kind' }, { status: 400 })]]);
    await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher: missingColumn });
    await loadTeamAgents({ env }); // no Dua AI owner: team agents are simply off, nothing to warn about
  } finally {
    console.warn = original;
  }
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /SUPABASE_SERVICE_ROLE_KEY is not set/);
  assert.match(warnings[1], /HTTP 400/);
});

test('agent avatars: presets and small pictures are saved, changed and cleared; anything else is 400', async () => {
  const db = database();
  const fetcher = router(db.routes);
  const picture = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==';

  const created = await handleService(call('POST', '/api/agents', { name: 'Looker', avatar: 'look:designer.smile.pink.beret.none.palette' }), { env, fetcher });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).agent.avatar, 'look:designer.smile.pink.beret.none.palette');
  assert.equal(db.agents[0].avatar, 'look:designer.smile.pink.beret.none.palette');

  const plain = await (await handleService(call('POST', '/api/agents', { name: 'Plain' }), { env, fetcher })).json();
  assert.equal(plain.agent.avatar, null, 'no avatar means the app draws the generated one');
  assert.ok(!('avatar' in db.agents[1]), 'a save without an avatar works before 202612190001');

  const changed = await handleService(call('PUT', '/api/agents/looker', { avatar: picture }), { env, fetcher });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).agent.avatar, picture);

  const list = await (await handleService(call('GET', '/api/agents'), { env, fetcher })).json();
  assert.equal(list.agents.find(a => a.id === 'looker').avatar, picture);
  assert.equal(list.agents.find(a => a.id === 'dua-ai').avatar, null);

  const shaped = await handleService(call('PUT', '/api/agents/looker', { avatar: 'shape:Pebble.Mint' }), { env, fetcher });
  assert.equal(shaped.status, 200);
  assert.equal((await shaped.json()).agent.avatar, 'shape:Pebble.Mint');

  const cleared = await (await handleService(call('PUT', '/api/agents/looker', { avatar: null }), { env, fetcher })).json();
  assert.equal(cleared.agent.avatar, null);

  for (const bad of ['http://x.test/a.png', 'look:Designer', 'look:a.b.c.d.e.f.g.h.i', 'shape:Pebble', 'shape:Pebble.Mint.Extra', 'shape:Peb ble.Mint', 'preset:book:3', 'data:image/svg+xml;base64,AAAA', 'data:text/html;base64,AAAA', 42, 'data:image/png;base64,' + 'A'.repeat(30000)]) {
    assert.equal((await handleService(call('PUT', '/api/agents/looker', { avatar: bad }), { env, fetcher })).status, 400, `rejects ${String(bad).slice(0, 30)}`);
    assert.equal((await handleService(call('POST', '/api/agents', { name: 'Bad', avatar: bad }), { env, fetcher })).status, 400);
  }
});

test('agent avatars: Dua AI avatar is the Dua AI owner\'s only, and a friend cannot change a team agent\'s avatar', async () => {
  const friend = teamSetup();
  assert.equal((await handleService(call('PUT', '/api/agents/research', { avatar: 'look:developer.calm.mint.headset.none.laptop' }), { env: friend.teamEnv, fetcher: friend.fetcher })).status, 403);
  assert.equal((await handleService(call('PUT', '/api/agents/dua-ai', { avatar: 'look:developer.calm.mint.headset.none.laptop' }), { env: friend.teamEnv, fetcher: friend.fetcher })).status, 403);

  const owner = teamSetup({ aiOwner: UID, teamRows: [] });
  const res = await handleService(call('PUT', '/api/agents/dua-ai', { avatar: 'look:developer.calm.mint.headset.none.laptop' }), { env: owner.teamEnv, fetcher: owner.fetcher });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).agent.avatar, 'look:developer.calm.mint.headset.none.laptop');
  const list = await (await handleService(call('GET', '/api/agents'), { env: owner.teamEnv, fetcher: owner.fetcher })).json();
  assert.equal(list.agents.find(a => a.id === 'dua-ai').avatar, 'look:developer.calm.mint.headset.none.laptop');
});

test('202612190001 adds only the dua_agents.avatar column and its size check, and ships a rollback', async () => {
  const { readFile } = await import('node:fs/promises');
  const { MIGRATIONS } = await import('./migration-tables.mjs');
  const sql = (await readFile(MIGRATIONS + '202612190001_dua_agents_avatar.sql', 'utf8')).replace(/^\s*--.*$/gm, '');
  assert.match(sql, /add column if not exists avatar text;/);
  assert.match(sql, /dua_agents_avatar_check[\s\S]*char_length\(avatar\) <= 30000/);
  assert.doesNotMatch(sql, /policy|grant|owner_id/i, 'no RLS or ownership change');
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202612190001_dua_agents_avatar.rollback.sql', 'utf8');
  assert.match(rollback, /drop constraint if exists dua_agents_avatar_check/);
  assert.match(rollback, /drop column if exists avatar/);
});

test('agents, skills, instructions, triggers and loadTeamAgents send explicit select columns and default limits', async () => {
  const db = database();
  const ownerEnv = { ...env, DUA_AI_OWNER_USER_ID: UID };
  const fetcher = router(db.routes);

  assert.equal((await handleService(call('GET', '/api/agents'), { env: ownerEnv, fetcher })).status, 200);
  const agentsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agents`).at(-1).url).searchParams;
  assert.equal(agentsQuery.get('limit'), '100');
  assert.notEqual(agentsQuery.get('select'), '*');
  assert.ok(agentsQuery.get('select').split(',').includes('avatar'));
  assert.ok(!agentsQuery.get('select').split(',').includes('owner_id'));

  assert.equal((await handleService(call('GET', '/api/skills'), { env: ownerEnv, fetcher })).status, 200);
  const skillsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agent_skills`).at(-1).url).searchParams;
  assert.equal(skillsQuery.get('limit'), '100');
  assert.notEqual(skillsQuery.get('select'), '*');
  assert.ok(skillsQuery.get('select').split(',').includes('body'));
  assert.ok(!skillsQuery.get('select').split(',').includes('owner_id'));

  assert.equal((await handleService(call('GET', '/api/agents/dua-ai/instructions'), { env: ownerEnv, fetcher })).status, 200);
  const instrQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agent_instructions`).at(-1).url).searchParams;
  assert.equal(instrQuery.get('limit'), '100');
  assert.notEqual(instrQuery.get('select'), '*');
  assert.ok(instrQuery.get('select').split(',').includes('instruction'));
  assert.ok(!instrQuery.get('select').split(',').includes('owner_id'));

  assert.equal((await handleService(call('GET', '/api/agents/dua-ai/triggers'), { env: ownerEnv, fetcher })).status, 200);
  const trigQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agent_triggers`).at(-1).url).searchParams;
  assert.equal(trigQuery.get('limit'), '100');
  assert.notEqual(trigQuery.get('select'), '*');
  assert.ok(trigQuery.get('select').split(',').includes('cron_expr'));
  assert.ok(!trigQuery.get('select').split(',').includes('owner_id'));

  const { loadTeamAgents } = await import('../src/core/agents-skills.mjs');
  let teamUrl = '';
  const teamFetcher = async url => {
    teamUrl = String(url);
    return Response.json([]);
  };
  await loadTeamAgents({ env: { ...env, DUA_AI_OWNER_USER_ID: OTHER }, fetcher: teamFetcher });
  const teamQuery = new URL(teamUrl).searchParams;
  assert.equal(teamQuery.get('select'), 'id,owner_id,name,mode,system_prompt,kind');
  assert.equal(teamQuery.get('limit'), '200');
  assert.ok(!teamQuery.get('select').split(',').includes('avatar'));
});

test('agents, skills, instructions, and triggers validate limit bounds and support fields=summary', async () => {
  const db = database();
  const ownerEnv = { ...env, DUA_AI_OWNER_USER_ID: UID };
  const fetcher = router(db.routes);

  // Create custom agent with large systemPrompt and custom skill with large body.
  const longPrompt = 'P'.repeat(12000);
  const longBody = 'B'.repeat(25000);
  assert.equal((await handleService(call('POST', '/api/agents', {
    id: 'heavy-agent',
    name: 'Heavy Agent',
    systemPrompt: longPrompt,
  }), { env: ownerEnv, fetcher })).status, 201);
  assert.equal((await handleService(call('POST', '/api/skills', {
    id: 'heavy-skill',
    title: 'Heavy Skill',
    summary: 'Short summary',
    body: longBody,
  }), { env: ownerEnv, fetcher })).status, 201);

  // Explicit limit and max-200 cap on all four list routes.
  const listChecks = [
    ['/api/agents', `${SUPA}/rest/v1/dua_agents`],
    ['/api/skills', `${SUPA}/rest/v1/dua_agent_skills`],
    ['/api/agents/dua-ai/instructions', `${SUPA}/rest/v1/dua_agent_instructions`],
    ['/api/agents/dua-ai/triggers', `${SUPA}/rest/v1/dua_agent_triggers`],
  ];
  for (const [path, tableUrl] of listChecks) {
    assert.equal((await handleService(call('GET', `${path}?limit=25`), { env: ownerEnv, fetcher })).status, 200);
    assert.equal(new URL(fetcher.find(tableUrl).at(-1).url).searchParams.get('limit'), '25', `${path}?limit=25`);

    assert.equal((await handleService(call('GET', `${path}?limit=500`), { env: ownerEnv, fetcher })).status, 200);
    assert.equal(new URL(fetcher.find(tableUrl).at(-1).url).searchParams.get('limit'), '200', `${path}?limit=500 capped`);

    for (const badLimit of ['0', '-1', 'abc', '2.5']) {
      const before = fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length;
      const badRes = await handleService(call('GET', `${path}?limit=${badLimit}`), { env: ownerEnv, fetcher });
      assert.equal(badRes.status, 400, `${path}?limit=${badLimit}`);
      assert.equal(fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length, before, 'rejected before calling Supabase');
    }
  }

  // Invalid limit on custom agent instructions/triggers is also rejected before calling Supabase.
  for (const path of ['/api/agents/heavy-agent/instructions', '/api/agents/heavy-agent/triggers']) {
    const before = fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length;
    assert.equal((await handleService(call('GET', `${path}?limit=0`), { env: ownerEnv, fetcher })).status, 400);
    assert.equal(fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length, before);
  }

  // ?fields=summary on GET /api/agents omits system_prompt from query and systemPrompt from response.
  const fullAgentsRes = await handleService(call('GET', '/api/agents'), { env: ownerEnv, fetcher });
  const fullAgentsText = await fullAgentsRes.text();
  const summaryAgentsRes = await handleService(call('GET', '/api/agents?fields=summary'), { env: ownerEnv, fetcher });
  assert.equal(summaryAgentsRes.status, 200);
  const summaryAgentsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agents`).at(-1).url).searchParams;
  assert.ok(!summaryAgentsQuery.get('select').split(',').includes('system_prompt'));
  const summaryAgentsText = await summaryAgentsRes.text();
  assert.ok(Buffer.byteLength(summaryAgentsText) < Buffer.byteLength(fullAgentsText), 'summary payload is smaller');
  const summaryAgents = JSON.parse(summaryAgentsText).agents;
  assert.ok(summaryAgents.every(agent => !Object.hasOwn(agent, 'systemPrompt')));

  // ?fields=summary on GET /api/skills omits body from query and response.
  const fullSkillsRes = await handleService(call('GET', '/api/skills'), { env: ownerEnv, fetcher });
  const fullSkillsText = await fullSkillsRes.text();
  const summarySkillsRes = await handleService(call('GET', '/api/skills?fields=summary'), { env: ownerEnv, fetcher });
  assert.equal(summarySkillsRes.status, 200);
  const summarySkillsQuery = new URL(fetcher.find(`${SUPA}/rest/v1/dua_agent_skills`).at(-1).url).searchParams;
  assert.ok(!summarySkillsQuery.get('select').split(',').includes('body'));
  const summarySkillsText = await summarySkillsRes.text();
  assert.ok(Buffer.byteLength(summarySkillsText) < Buffer.byteLength(fullSkillsText), 'summary payload is smaller');
  const summarySkills = JSON.parse(summarySkillsText).skills;
  assert.ok(summarySkills.every(skill => !Object.hasOwn(skill, 'body')));

  // Unknown fields value returns 400 before calling Supabase.
  for (const path of ['/api/agents', '/api/skills']) {
    const before = fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length;
    const badRes = await handleService(call('GET', `${path}?fields=full`), { env: ownerEnv, fetcher });
    assert.equal(badRes.status, 400, `${path}?fields=full`);
    assert.equal(fetcher.calls.filter(c => c.url.startsWith(`${SUPA}/rest/v1/`)).length, before);
  }
});

