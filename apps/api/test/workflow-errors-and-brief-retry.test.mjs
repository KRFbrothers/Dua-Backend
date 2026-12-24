import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { validateSlidesHtml, SLIDES_HTML_MAX_BYTES } from '../src/core/slides-html.mjs';
import { validateWebsiteHtml } from '../src/core/website-html.mjs';
import {
  maybeMorningBrief,
  resetMorningBriefState,
  handleBrief,
  BRIEF_RETRY_COOLDOWN_MS,
} from '../src/core/morning-brief.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = { ...filesEnv, GEMINI_API_KEY: 'test-gemini-key', GEMINI_MODEL: 'gemini-test' };
const C1 = '11111111-1111-4111-8111-111111111111';
const AFTER_11_IST = new Date('2026-12-14T05:35:00.000Z');

function call(method, path, body, { token = 'user-token', signal } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  });
}

function parseSse(text) {
  return text
    .split('\n\n')
    .map(chunk => chunk.trim())
    .filter(Boolean)
    .flatMap(chunk => chunk.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))));
}

function groupChatDb() {
  const conversations = [{
    id: C1,
    owner_id: UID,
    title: 'Group Chat',
    agent_id: 'dua-ai',
    project_id: null,
    channel_id: null,
    summary: '',
    deleted_at: null,
  }];
  const members = [
    { conversation_id: C1, agent_id: 'dua-ai', owner_id: UID },
    { conversation_id: C1, agent_id: 'code-helper', owner_id: UID },
  ];
  const customAgents = [
    { id: 'code-helper', owner_id: UID, name: 'Code Helper', mode: 'auto', system_prompt: 'Be concise.' },
  ];
  const messages = [];

  const routes = [
    [url => url.startsWith(`${SUPA}/rest/v1/dua_conversations`), () => Response.json(conversations)],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_conversation_agents`), () => Response.json(members)],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_agents`), () => Response.json(customAgents)],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_memories`), () => Response.json([])],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_messages`), (_url, init) => {
      if ((init.method || 'GET') === 'POST') {
        const row = { id: crypto.randomUUID(), created_at: new Date().toISOString(), ...JSON.parse(init.body) };
        messages.push(row);
        return Response.json([row], { status: 201 });
      }
      return Response.json(messages);
    }],
  ];
  return { messages, routes };
}

function studioStore(seedArtifacts = [], seedVersions = []) {
  const artifacts = seedArtifacts.map(a => ({ ...a }));
  const versions = seedVersions.map(v => ({ ...v }));
  const routes = [
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const artId = query.get('artifact_id')?.replace('eq.', '');
      if (method === 'GET') return Response.json(artifacts.filter(r => !artId || r.artifact_id === artId));
      if (method === 'PATCH') {
        const idx = artifacts.findIndex(r => r.artifact_id === artId);
        if (idx < 0) return Response.json([]);
        artifacts[idx] = { ...artifacts[idx], ...JSON.parse(init.body) };
        return Response.json([artifacts[idx]]);
      }
      return Response.json([]);
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const artId = query.get('artifact_id')?.replace('eq.', '');
      if (method === 'GET') {
        const list = versions.filter(r => !artId || r.artifact_id === artId).sort((a, b) => b.version_num - a.version_num);
        return Response.json(query.get('limit') === '1' ? list.slice(0, 1) : list);
      }
      if (method === 'POST') {
        const row = { id: crypto.randomUUID(), created_at: '2026-12-15T00:00:00Z', ...JSON.parse(init.body) };
        versions.push(row);
        return Response.json([row], { status: 201 });
      }
      return Response.json([]);
    }],
  ];
  return { artifacts, versions, routes };
}

function deck(count, extra = '') {
  const sections = Array.from({ length: count }, (_, n) => `<section><h1>Slide ${n + 1}</h1></section>`).join('');
  return `<!DOCTYPE html><html><body>${sections}${extra}</body></html>`;
}

// ─── 1. Non-streaming & streaming chat errors ────────────────────────────────

test('non-streaming group chat reports partial agent failure in errors and notice while returning HTTP 200', async () => {
  const db = groupChatDb();
  let calls = 0;
  const fetcher = router([
    ...db.routes,
    [url => url.includes(':generateContent'), () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({
          candidates: [{ content: { parts: [{ text: 'Dua AI reply.' }] }, finishReason: 'STOP' }],
        });
      }
      return Response.json(
        { error: { message: 'RESOURCE_EXHAUSTED raw detail' } },
        { status: 429, headers: { 'Retry-After': '45' } },
      );
    }],
  ]);

  const res = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Both please answer' }],
    conversation_id: C1,
    stream: false,
  }), { env, fetcher });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.text, 'Dua AI reply.');
  assert.equal(data.replies.length, 1);
  assert.equal(data.replies[0].agentId, 'dua-ai');
  assert.equal(data.errors.length, 1);
  assert.equal(data.errors[0].agentId, 'code-helper');
  assert.equal(data.errors[0].agentName, 'Code Helper');
  assert.equal(data.errors[0].status, 429);
  assert.equal(data.errors[0].upstreamStatus, 429);
  assert.equal(data.errors[0].retryAfterSeconds, 45);
  assert.equal(data.errors[0].message.includes('raw detail'), false);
  assert.match(data.notice, /Code Helper could not reply/);
});

test('non-streaming group chat still returns HTTP 200 when first agent fails and second succeeds', async () => {
  const db = groupChatDb();
  let calls = 0;
  const fetcher = router([
    ...db.routes,
    [url => url.includes(':generateContent'), () => {
      calls += 1;
      if (calls === 1) {
        return Response.json({ candidates: [{ content: { parts: [{ text: '   ' }] } }] });
      }
      return Response.json({
        candidates: [{ content: { parts: [{ text: 'Code Helper reply.' }] }, finishReason: 'STOP' }],
      });
    }],
  ]);

  const res = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Answer please' }],
    conversation_id: C1,
    stream: false,
  }), { env, fetcher });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.text, 'Code Helper reply.');
  assert.equal(data.replies.length, 1);
  assert.equal(data.replies[0].agentId, 'code-helper');
  assert.equal(data.errors.length, 1);
  assert.equal(data.errors[0].agentId, 'dua-ai');
  assert.equal(data.errors[0].status, 422);
  assert.match(data.notice, /Dua AI could not reply/);
});

test('multi-agent streaming error events forward upstreamStatus and retryAfterSeconds', async () => {
  const db = groupChatDb();
  let calls = 0;
  const fetcher = router([
    ...db.routes,
    [url => url.includes(':streamGenerateContent'), () => {
      calls += 1;
      if (calls === 1) {
        const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"Hello from Dua"}]}}]}\n\n';
        return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return Response.json(
        { error: { message: 'quota' } },
        { status: 429, headers: { 'Retry-After': '30' } },
      );
    }],
  ]);

  const res = await handleService(call('POST', '/api/chat', {
    model: 'Dua',
    messages: [{ role: 'user', text: 'Stream both' }],
    conversation_id: C1,
    stream: true,
  }), { env, fetcher });

  assert.equal(res.status, 200);
  const events = parseSse(await res.text());
  const errEvent = events.find(e => e.type === 'error' && e.agentId === 'code-helper');
  assert.ok(errEvent, 'expected structured error event for code-helper');
  assert.equal(errEvent.status, 429);
  assert.equal(errEvent.upstreamStatus, 429);
  assert.equal(errEvent.retryAfterSeconds, 30);
});

test('single-agent streaming emits an SSE error event instead of throwing when failed.json() rejects on non-JSON', async () => {
  const origJson = Response.prototype.json;
  const fetcher = router([
    [url => url.includes(':streamGenerateContent'), () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } })],
  ]);

  // Simulate a non-JSON failed response reaching runProviderStream's failed.json() call.
  Response.prototype.json = function patchedJson() {
    if (this.status === 502) return Promise.reject(new SyntaxError('Unexpected token < in JSON'));
    return origJson.call(this);
  };
  try {
    const res = await handleService(call('POST', '/api/chat', {
      model: 'Dua',
      messages: [{ role: 'user', text: 'Hello' }],
      stream: true,
    }), { env, fetcher });

    assert.equal(res.status, 200);
    const events = parseSse(await res.text());
    const errEvent = events.find(e => e.type === 'error');
    assert.ok(errEvent, 'expected SSE error event instead of unhandled exception');
    assert.equal(errEvent.status, 502);
    assert.ok(typeof errEvent.message === 'string' && errEvent.message.length > 0);
  } finally {
    Response.prototype.json = origJson;
  }
});

// ─── 2. Studio artifact revisions & HTML validation ──────────────────────────

test('validateWebsiteHtml and validateSlidesHtml return clear reasons for each failure mode', () => {
  const noWebTags = validateWebsiteHtml('<p>Just a paragraph</p>');
  assert.equal(noWebTags.html, '');
  assert.match(noWebTags.error, /<!DOCTYPE html>|<html>|<body>/);

  const noSlideTags = validateSlidesHtml('<section>Only a section</section>');
  assert.equal(noSlideTags.html, '');
  assert.match(noSlideTags.error, /<html>|<body>/);

  const tooBig = validateSlidesHtml(deck(5, `<p>${'a'.repeat(SLIDES_HTML_MAX_BYTES + 100)}</p>`));
  assert.equal(tooBig.html, '');
  assert.match(tooBig.error, /100 KB/);

  const tooFew = validateSlidesHtml(deck(3));
  assert.equal(tooFew.html, '');
  assert.match(tooFew.error, /5 and 10/);
  assert.match(tooFew.error, /found 3/);

  const tooMany = validateSlidesHtml(deck(11));
  assert.equal(tooMany.html, '');
  assert.match(tooMany.error, /5 and 10/);
  assert.match(tooMany.error, /found 11/);
});

test('POST /api/artifacts/:id/revise returns 429 with Retry-After, 502 with upstreamStatus on 401/403, and 504 on timeout', async () => {
  const docArt = { owner_id: UID, artifact_id: 'art_rev_err', title: 'Notes', type: 'Code', kind: 'code', timestamp: 'Today', size_bytes: 10, url: null, created_at_ms: 1000, updated_at_ms: 1000 };
  const v1 = { id: 'v1', artifact_id: 'art_rev_err', owner_id: UID, version_num: 1, content: 'initial content' };

  // 429 with Retry-After
  {
    const { versions, routes } = studioStore([docArt], [v1]);
    const fetcher = router([
      ...routes,
      [url => url.includes(':generateContent'), () => Response.json(
        { error: { message: 'secret quota body' } },
        { status: 429, headers: { 'Retry-After': '42' } },
      )],
    ]);
    const res = await handleService(call('POST', '/api/artifacts/art_rev_err/revise', { instruction: 'Improve' }), { env, fetcher });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '42');
    const body = await res.json();
    assert.equal(body.upstreamStatus, 429);
    assert.equal(body.retryAfterSeconds, 42);
    assert.equal(body.error.includes('secret quota body'), false);
    assert.equal(versions.length, 1);
  }

  // 401 auth error -> 502 with upstreamStatus and allowlisted message
  {
    const { versions, routes } = studioStore([docArt], [v1]);
    const fetcher = router([
      ...routes,
      [url => url.includes(':generateContent'), () => Response.json(
        { error: { message: 'API_KEY_INVALID raw secret' } },
        { status: 401 },
      )],
    ]);
    const res = await handleService(call('POST', '/api/artifacts/art_rev_err/revise', { instruction: 'Improve' }), { env, fetcher });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.upstreamStatus, 401);
    assert.equal(body.error.includes('raw secret'), false);
    assert.equal(versions.length, 1);
  }

  // TimeoutError -> 504
  {
    const { versions, routes } = studioStore([docArt], [v1]);
    const fetcher = router([
      ...routes,
      [url => url.includes(':generateContent'), () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }],
    ]);
    const res = await handleService(call('POST', '/api/artifacts/art_rev_err/revise', { instruction: 'Improve' }), { env, fetcher });
    assert.equal(res.status, 504);
    assert.match((await res.json()).error, /timed out/i);
    assert.equal(versions.length, 1);
  }
});

test('POST /api/artifacts/:id/revise returns 422 with specific reasons on invalid website or slides HTML', async () => {
  const webArt = { owner_id: UID, artifact_id: 'web_rev', title: 'Site', type: 'Website', kind: 'website', timestamp: 'Today', size_bytes: 50, url: null, created_at_ms: 1000, updated_at_ms: 1000 };
  const webV1 = { id: 'wv1', artifact_id: 'web_rev', owner_id: UID, version_num: 1, content: '<!DOCTYPE html><html><body><h1>v1</h1></body></html>' };
  const slideArt = { owner_id: UID, artifact_id: 'sld_rev', title: 'Deck', type: 'Slides', kind: 'slides', timestamp: 'Today', size_bytes: 200, url: null, created_at_ms: 1000, updated_at_ms: 1000 };
  const slideV1 = { id: 'sv1', artifact_id: 'sld_rev', owner_id: UID, version_num: 1, content: deck(5) };

  const cases = [
    ['website missing tags', webArt, webV1, '<div>not a full doc</div>', /<!DOCTYPE html>|<html>|<body>/],
    ['slides missing tags', slideArt, slideV1, '<section>only section</section>', /<html>|<body>/],
    ['slides too few sections', slideArt, slideV1, deck(3), /5 and 10.*found 3/],
    ['slides too many sections', slideArt, slideV1, deck(11), /5 and 10.*found 11/],
    ['slides over 100 KB', slideArt, slideV1, deck(5, `<p>${'x'.repeat(SLIDES_HTML_MAX_BYTES + 200)}</p>`), /100 KB/],
  ];

  for (const [label, art, ver, html, pattern] of cases) {
    const { versions, routes } = studioStore([art], [ver]);
    const fetcher = router([
      ...routes,
      [url => url.includes(':generateContent'), () => Response.json({
        candidates: [{ content: { parts: [{ text: html }] } }],
      })],
    ]);
    const res = await handleService(
      call('POST', `/api/artifacts/${art.artifact_id}/revise`, { instruction: 'Revise it' }),
      { env, fetcher },
    );
    assert.equal(res.status, 422, label);
    const body = await res.json();
    assert.match(body.error, pattern, label);
    assert.equal(versions.length, 1, label);
  }
});

// ─── 3. Morning Brief failure reasons, canRetry, and POST /api/brief/retry ──

test('maybeMorningBrief saves safe allowlisted failure reasons for context fetch, timeout, and upstream errors', async () => {
  const owner = { user: { id: UID }, token: 'user-token' };
  const briefEnv = { ...filesEnv, DUA_ENGINE_URL: 'https://engine.test' };

  // Context fetch fails
  {
    resetMorningBriefState();
    const saved = [];
    const fetcher = router([
      [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_tasks?select=', () => new Response('sensitive db stack trace', { status: 500 })],
      [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', (_u, _i, callInfo) => { saved.push(callInfo.json); return new Response(null, { status: 201 }); }],
    ]);
    const res = await maybeMorningBrief({ owner, env: briefEnv, fetcher, now: AFTER_11_IST });
    assert.equal(res.status, 'failed');
    assert.match(res.text, /could not load your tasks or schedules/i);
    assert.equal(res.text.includes('sensitive db stack trace'), false);
    assert.equal(saved[0].text, res.text);
  }

  // Engine timeout
  {
    resetMorningBriefState();
    const saved = [];
    const fetcher = router([
      [SUPA + '/rest/v1/dua_agent_triggers?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json([])],
      [SUPA + '/rest/v1/dua_tasks?select=', () => Response.json([
        { task_id: 't1', title: 'Pending task', status: 'waiting', end_reason: null, started_at_ms: 0, updated_at_ms: AFTER_11_IST.getTime() },
      ])],
      [SUPA + '/rest/v1/dua_workflow_executions?select=', () => Response.json([])],
      ['https://engine.test/api/brief', () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      }],
      [SUPA + '/rest/v1/dua_morning_briefs?on_conflict=', (_u, _i, callInfo) => { saved.push(callInfo.json); return new Response(null, { status: 201 }); }],
    ]);
    const res = await maybeMorningBrief({ owner, env: briefEnv, fetcher, now: AFTER_11_IST });
    assert.equal(res.status, 'failed');
    assert.match(res.text, /timed out/i);
    assert.equal(saved[0].text, res.text);
  }
});

test('GET /api/brief/latest includes canRetry only when status is failed', async () => {
  let rows = [{ text: 'Morning brief timed out while generating. Tap Retry to try again.', status: 'failed', created_at: '2026-12-14T05:35:00.000Z' }];
  const fetcher = router([
    [SUPA + '/rest/v1/dua_morning_briefs?select=', () => Response.json(rows)],
  ]);

  const failedRes = await handleService(call('GET', '/api/brief/latest'), { env: filesEnv, fetcher });
  assert.equal(failedRes.status, 200);
  assert.deepEqual(await failedRes.json(), {
    text: 'Morning brief timed out while generating. Tap Retry to try again.',
    status: 'failed',
    createdAt: '2026-12-14T05:35:00.000Z',
    canRetry: true,
  });

  rows = [{ text: 'All good today.', status: 'ok', created_at: '2026-12-14T06:00:00.000Z' }];
  const okRes = await handleService(call('GET', '/api/brief/latest'), { env: filesEnv, fetcher });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(Object.hasOwn(okBody, 'canRetry'), false);
});

test('POST /api/brief/retry enforces owner auth, regenerates after a failed brief, updates dua_morning_briefs, and enforces rate limiting', async () => {
  resetMorningBriefState();
  const owner = { user: { id: UID }, token: 'owner-token' };
  const briefEnv = { ...filesEnv, DUA_AI_OWNER_USER_ID: UID, DUA_ENGINE_URL: 'https://engine.test' };
  const saved = [];
  let failEngine = true;

  const fetcher = async (url, init = {}) => {
    url = String(url);
    const headers = new Headers(init.headers);
    if (url === SUPA + '/auth/v1/user') {
      const tok = headers.get('authorization');
      if (tok === 'Bearer owner-token') return Response.json({ id: UID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
      if (tok === 'Bearer other-token') return Response.json({ id: OTHER, email: 'friend@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
      return new Response(null, { status: 401 });
    }
    if (url.startsWith(SUPA + '/rest/v1/dua_agent_triggers?select=')) return Response.json([]);
    if (url.startsWith(SUPA + '/rest/v1/dua_morning_briefs?select=')) return Response.json(saved);
    if (url.startsWith(SUPA + '/rest/v1/dua_tasks?select=')) {
      return Response.json([
        { task_id: 'task-1', title: 'Ship PR', status: 'waiting', end_reason: null, started_at_ms: 0, updated_at_ms: AFTER_11_IST.getTime() },
      ]);
    }
    if (url.startsWith(SUPA + '/rest/v1/dua_workflow_executions?select=')) return Response.json([]);
    if (url === 'https://engine.test/api/brief') {
      if (failEngine) return Response.json({ error: 'temporary outage' }, { status: 503 });
      return Response.json({ text: 'Ship PR is waiting today.' });
    }
    if (url.startsWith(SUPA + '/rest/v1/dua_morning_briefs?on_conflict=')) {
      saved.splice(0, saved.length, JSON.parse(init.body));
      return new Response(null, { status: 201 });
    }
    throw new Error('Unexpected fetch ' + url);
  };

  // 1. Daily run fails and latches the in-memory daily guard.
  const firstRun = await maybeMorningBrief({ owner, env: briefEnv, fetcher, now: AFTER_11_IST });
  assert.equal(firstRun.status, 'failed');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].status, 'failed');

  // 2. Auth checks on POST /api/brief/retry
  const unauth = await handleService(new Request('https://dua.test/api/brief/retry', { method: 'POST' }), { env: briefEnv, fetcher });
  assert.equal(unauth.status, 401);

  const nonOwner = await handleService(
    new Request('https://dua.test/api/brief/retry', { method: 'POST', headers: { authorization: 'Bearer other-token' } }),
    { env: briefEnv, fetcher },
  );
  assert.equal(nonOwner.status, 403);

  // 3. Maintenance kill switch pauses POST /api/brief/retry
  const paused = await handleService(
    new Request('https://dua.test/api/brief/retry', { method: 'POST', headers: { authorization: 'Bearer owner-token' } }),
    { env: { ...briefEnv, DUA_MAINTENANCE: '1' }, fetcher },
  );
  assert.equal(paused.status, 503);

  // 4. Engine recovers; owner calls POST /api/brief/retry on the same IST day
  failEngine = false;
  const retryRes = await handleBrief(
    new Request('https://dua.test/api/brief/retry', { method: 'POST', headers: { authorization: 'Bearer owner-token' } }),
    { env: briefEnv, fetcher, now: new Date(AFTER_11_IST.getTime() + 5 * 60 * 1000) },
  );
  assert.equal(retryRes.status, 200);
  const retryBody = await retryRes.json();
  assert.equal(retryBody.status, 'ok');
  assert.equal(retryBody.text, 'Ship PR is waiting today.');
  assert.equal(Object.hasOwn(retryBody, 'canRetry'), false);
  assert.equal(saved[0].status, 'ok');
  assert.equal(saved[0].text, 'Ship PR is waiting today.');

  // 5. Immediate second retry is rate-limited with 429 + Retry-After
  const tooSoon = await handleBrief(
    new Request('https://dua.test/api/brief/retry', { method: 'POST', headers: { authorization: 'Bearer owner-token' } }),
    { env: briefEnv, fetcher, now: new Date(AFTER_11_IST.getTime() + 5 * 60 * 1000 + 1000) },
  );
  assert.equal(tooSoon.status, 429);
  assert.ok(Number(tooSoon.headers.get('retry-after')) >= 1);

  // 6. After cooldown passes, retry is allowed again
  const afterCooldown = await handleBrief(
    new Request('https://dua.test/api/brief/retry', { method: 'POST', headers: { authorization: 'Bearer owner-token' } }),
    { env: briefEnv, fetcher, now: new Date(AFTER_11_IST.getTime() + 5 * 60 * 1000 + BRIEF_RETRY_COOLDOWN_MS + 1000) },
  );
  assert.equal(afterCooldown.status, 200);
});
