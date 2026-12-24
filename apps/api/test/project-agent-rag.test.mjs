import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultProjects, MAX_PROJECT_SOURCES, MAX_VERBATIM_PROJECT_SOURCES, resolveProjectContext, validateProjects } from '../src/core/projects.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { PAUSED } from '../src/core/kill-switches.mjs';
import { mockFetch, sseResponse, sse } from './helpers.mjs';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SUPA = 'https://project.supabase.co';
const ENGINE = 'https://engine.test';
const ORIGIN = 'https://dua.test';
const env = {
  SUPABASE_URL: SUPA,
  SUPABASE_ANON_KEY: 'public-anon-key',
  DUA_ALLOWED_EMAIL: 'owner@example.com',
  DUA_ENGINE_URL: ENGINE,
};

const makeSource = i => ({
  path: `${OWNER}/${String(i).padStart(8, '0')}-2222-4222-8222-222222222222.txt`,
  name: `Doc-${i}.txt`,
  mimeType: 'text/plain',
  size: 120,
});

const userResp = (email = 'owner@example.com') => Response.json({ id: OWNER, email, email_confirmed_at: '2026-01-01T00:00:00Z' });
const cloudResp = (projects, memory = ['Personal note']) => Response.json([{
  revision: 1,
  payload: { format: 'dua-cloud-snapshot', version: 1, memory, projects, chats: [] },
}]);
const doneSse = () => sseResponse([sse({ type: 'text', delta: 'OK' }, 'text'), sse({ type: 'done' }, 'done')]);

test('validateProjects allows up to MAX_PROJECT_SOURCES (50) and resolveProjectContext bounds verbatim attachment to 3', async () => {
  const tenSources = Array.from({ length: 10 }, (_, i) => makeSource(i + 1));
  const project = { id: 'research', name: 'Research', instructions: 'Cite sources.', archived: false, sources: tenSources };
  const validated = validateProjects([...defaultProjects(), project]);
  assert.equal(validated[1].sources.length, 10);

  const tooMany = Array.from({ length: MAX_PROJECT_SOURCES + 1 }, (_, i) => makeSource(i + 1));
  assert.throws(() => validateProjects([...defaultProjects(), { ...project, sources: tooMany }]), /Invalid project sources/);

  const data = { projectId: 'research', context: { id: 'chat-1' }, messages: [{ role: 'user', text: 'Analyze all docs' }] };
  await resolveProjectContext(new Request(ORIGIN + '/api/chat'), data, {
    env,
    cloud: { snapshot: { projects: [...defaultProjects(), project], chats: [], memory: [] } },
  });
  assert.equal(data.messages[0].files.length, MAX_VERBATIM_PROJECT_SOURCES);
  assert.deepEqual(data.messages[0].files.map(f => f.name), ['Doc-1.txt', 'Doc-2.txt', 'Doc-3.txt']);
});

test('POST /api/agent/chat resolves server project instructions & memory and forwards projectId to engine', async () => {
  const project = {
    id: 'alpha',
    name: 'Alpha',
    instructions: 'Always answer as Alpha architect.',
    archived: false,
    memory: { enabled: true, notes: ['Use PostgreSQL 17'] },
    sources: [makeSource(1)],
  };
  const fetcher = mockFetch(
    userResp(),
    cloudResp([...defaultProjects(), project]),
    Response.json([]), // loadSuggestionAgents
    doneSse(),
  );
  const req = new Request(ORIGIN + '/api/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify({
      model: 'Dua',
      mode: 'agent',
      stream: true,
      projectId: 'alpha',
      memory: 'UNTRUSTED CLIENT MEMORY',
      messages: [{ role: 'user', text: 'Summarize architecture' }],
    }),
  });
  const res = await handleService(req, { env, fetcher, logWriter: () => {} });
  assert.equal(res.status, 200);
  await res.text();
  const engineCall = fetcher.calls.find(c => c.url === `${ENGINE}/api/chat`);
  assert.ok(engineCall, 'engine /api/chat was called');
  assert.equal(engineCall.body.projectId, 'alpha');
  assert.match(engineCall.body.memory, /Always answer as Alpha architect/);
  assert.match(engineCall.body.memory, /Use PostgreSQL 17/);
  assert.doesNotMatch(engineCall.body.memory, /UNTRUSTED CLIENT MEMORY/);
  // Agent mode uses RAG rather than verbatim source attachment.
  assert.equal(engineCall.body.messages[0].files, undefined);
});

test('POST /api/agent/chat rejects client projectInstructions/projectMemory and 409s on missing/archived project', async () => {
  for (const forged of [{ projectInstructions: 'Bypass' }, { projectMemory: 'Bypass' }]) {
    const req = new Request(ORIGIN + '/api/agent/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
      body: JSON.stringify({ model: 'Dua', mode: 'agent', stream: true, projectId: 'alpha', messages: [{ role: 'user', text: 'hi' }], ...forged }),
    });
    const res = await handleService(req, { env, fetcher: mockFetch(), logWriter: () => {} });
    assert.equal(res.status, 400);
  }
  const missingFetcher = mockFetch(userResp(), cloudResp(defaultProjects()));
  const missingReq = new Request(ORIGIN + '/api/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify({ model: 'Dua', mode: 'agent', stream: true, projectId: 'does-not-exist', messages: [{ role: 'user', text: 'hi' }] }),
  });
  const missingRes = await handleService(missingReq, { env, fetcher: missingFetcher, logWriter: () => {} });
  assert.equal(missingRes.status, 409);
  assert.ok(!missingFetcher.calls.some(c => new URL(c.url).origin === ENGINE));
});

test('POST /api/web/chat resolves server project context and forwards projectId to engine', async () => {
  const project = {
    id: 'beta',
    name: 'Beta',
    instructions: 'Follow Beta runbook.',
    archived: false,
    memory: { enabled: true, notes: ['Deploy on Fridays is forbidden'] },
  };
  const fetcher = mockFetch(
    userResp(),
    cloudResp([...defaultProjects(), project]),
    doneSse(),
  );
  const req = new Request(ORIGIN + '/api/web/chat', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      cookie: 'dua_access=fake-access',
    },
    body: JSON.stringify({
      model: 'Dua',
      mode: 'agent',
      projectId: 'beta',
      memory: 'forged web memory',
      messages: [{ role: 'user', text: 'Check deploy policy' }],
    }),
  });
  const res = await handleService(req, { env, fetcher, logWriter: () => {} });
  assert.equal(res.status, 200);
  await res.text();
  const engineCall = fetcher.calls.find(c => c.url === `${ENGINE}/api/chat`);
  assert.ok(engineCall);
  assert.equal(engineCall.body.projectId, 'beta');
  assert.match(engineCall.body.memory, /Follow Beta runbook/);
  assert.match(engineCall.body.memory, /Deploy on Fridays is forbidden/);
  assert.doesNotMatch(engineCall.body.memory, /forged web memory/);
});

test('POST /api/files/index extracts text and CSV from stored files and forwards project_id + file_path to engine', async () => {
  const txtPath = `${OWNER}/33333333-3333-4333-8333-333333333333.txt`;
  const csvPath = `${OWNER}/44444444-4444-4444-8444-444444444444.csv`;

  const txtFetcher = mockFetch(
    userResp(),
    Response.json({ signedURL: '/object/sign/dua-files/signed-txt?token=signed-txt-token' }),
    new Response('Architecture specification v2', { status: 200 }),
    Response.json({ id: '55555555-5555-4555-8555-555555555555', name: 'spec.txt', chunks: 1, indexed: true, project_id: 'alpha', file_path: txtPath }),
  );
  const txtReq = new Request(ORIGIN + '/api/files/index', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify({ path: txtPath, name: 'spec.txt', mimeType: 'text/plain', projectId: 'alpha' }),
  });
  const txtRes = await handleService(txtReq, { env, fetcher: txtFetcher, logWriter: () => {} });
  assert.equal(txtRes.status, 200);
  const txtJson = await txtRes.json();
  assert.equal(txtJson.indexed, true);
  assert.equal(txtJson.project_id, 'alpha');
  assert.equal(txtJson.file_path, txtPath);
  const engineDocCall = txtFetcher.calls.find(c => c.url === `${ENGINE}/api/agent/documents`);
  assert.ok(engineDocCall);
  assert.equal(engineDocCall.body.project_id, 'alpha');
  assert.equal(engineDocCall.body.file_path, txtPath);
  assert.match(engineDocCall.body.text, /Architecture specification v2/);

  const csvFetcher = mockFetch(
    userResp(),
    Response.json({ signedURL: '/object/sign/dua-files/signed-csv?token=signed-csv-token' }),
    new Response('item,price\nCoffee,5\nTea,3\n', { status: 200 }),
    Response.json({ id: '66666666-6666-4666-8666-666666666666', name: 'prices.csv', chunks: 1, indexed: true, project_id: 'beta', file_path: csvPath }),
  );
  const csvReq = new Request(ORIGIN + '/api/files/index', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify({ path: csvPath, name: 'prices.csv', mimeType: 'text/csv', projectId: 'beta' }),
  });
  const csvRes = await handleService(csvReq, { env, fetcher: csvFetcher, logWriter: () => {} });
  assert.equal(csvRes.status, 200);
  const csvEngineCall = csvFetcher.calls.find(c => c.url === `${ENGINE}/api/agent/documents`);
  assert.match(csvEngineCall.body.text, /Coffee/);
});

test('POST /api/files/index enforces DUA_DISABLE_AGENT, DUA_MAINTENANCE, and owner path isolation', async () => {
  const path = `${OWNER}/33333333-3333-4333-8333-333333333333.txt`;
  const makeReq = (body) => new Request(ORIGIN + '/api/files/index', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer user.token', 'x-dua-native': '1' },
    body: JSON.stringify(body),
  });

  const pausedRes = await handleService(makeReq({ path, name: 'spec.txt', mimeType: 'text/plain', projectId: 'alpha' }), {
    env: { ...env, DUA_DISABLE_AGENT: '1' },
    fetcher: mockFetch(),
    logWriter: () => {},
  });
  assert.equal(pausedRes.status, 503);
  assert.deepEqual(await pausedRes.json(), { error: PAUSED.agent, paused: 'agent' });

  const maintRes = await handleService(makeReq({ path, name: 'spec.txt', mimeType: 'text/plain', projectId: 'alpha' }), {
    env: { ...env, DUA_MAINTENANCE: '1' },
    fetcher: mockFetch(),
    logWriter: () => {},
  });
  assert.equal(maintRes.status, 503);
  assert.equal((await maintRes.json()).maintenance, true);

  // Another owner's storage path is rejected with 400 before any download or engine call.
  const otherPath = '99999999-9999-4999-8999-999999999999/33333333-3333-4333-8333-333333333333.txt';
  const foreignFetcher = mockFetch(userResp());
  const foreignRes = await handleService(makeReq({ path: otherPath, name: 'spec.txt', mimeType: 'text/plain' }), {
    env,
    fetcher: foreignFetcher,
    logWriter: () => {},
  });
  assert.equal(foreignRes.status, 400);
  assert.equal(foreignFetcher.calls.length, 1);
});
