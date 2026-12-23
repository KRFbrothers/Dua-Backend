import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { makeServer, listenOptions, requestOrigin } from '../src/server/server.mjs';
import { ownerLockProblem, guardChatAccess } from '../src/core/access-policy.mjs';
import { mockFetch, sseResponse, sse, env, chatRequest, readEvents } from './helpers.mjs';

const geminiChunks = words => words.map((word, index) => sse({ candidates: [{ content: { parts: [{ text: word }] }, ...(index === words.length - 1 ? { finishReason: 'STOP' } : {}) }] }));

test('local development keeps loopback:3000; production/Cloud Run bind all interfaces:8080', () => {
  assert.deepEqual(listenOptions({}), { port: 3000, host: '127.0.0.1' });
  assert.deepEqual(listenOptions({ PORT: '4321' }), { port: 4321, host: '127.0.0.1' });
  for (const container of [{ NODE_ENV: 'production' }, { K_SERVICE: 'dua-api' }]) {
    assert.deepEqual(listenOptions(container), { port: 8080, host: '0.0.0.0' });
    assert.deepEqual(listenOptions({ ...container, PORT: '9090' }), { port: 9090, host: '0.0.0.0' });
    assert.deepEqual(listenOptions({ ...container, PORT: '0' }), { port: 0, host: '0.0.0.0' });
  }
  for (const port of ['bad', '-1', '65536', '1.5']) assert.throws(() => listenOptions({ PORT: port }), /PORT must be an integer/);
});

test('request origin honors Cloud Run X-Forwarded-Proto so same-origin browser checks pass', () => {
  assert.equal(requestOrigin({ host: 'dua-api.example.run.app', 'x-forwarded-proto': 'https' }), 'https://dua-api.example.run.app');
  assert.equal(requestOrigin({ host: 'dua-api.example.run.app', 'x-forwarded-proto': 'https,http' }), 'https://dua-api.example.run.app');
  assert.equal(requestOrigin({ host: '127.0.0.1:3000' }), 'http://127.0.0.1:3000');
  assert.equal(requestOrigin({ host: 'x', 'x-forwarded-proto': 'gopher' }), 'http://x');
  assert.equal(requestOrigin({}), 'http://localhost');
});

test('server entry point honors container binding and serves unauthenticated configuration smoke tests', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server/server.mjs', import.meta.url))], {
    env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', DUA_REQUIRE_LOGIN: '1', DUA_CHAT_DEADLINE_SECONDS: '780', DUA_ALLOWED_EMAIL: 'owner@example.invalid' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const exited = once(child, 'exit');
  const ready = new Promise((resolve, reject) => {
    let output = '';
    AbortSignal.timeout(10000).addEventListener('abort', () => reject(new Error('Server did not become ready')), { once: true });
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/http:\/\/0\.0\.0\.0:(\d+)\/api\//);
      if (match) resolve(Number(match[1]));
    });
    child.once('error', reject);
    child.once('exit', code => reject(new Error(`Server exited before listening (${code})`)));
  });
  try {
    const port = await ready;
    for (const route of ['/api/config', '/api/setup']) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(response.headers.get('x-frame-options'), 'DENY');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(response.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
      assert.match(response.headers.get('content-security-policy'), /default-src 'none'/);
      const data = await response.json();
      assert.ok(data && typeof data === 'object');
      if (route === '/api/setup') assert.equal(data.account.requireLogin, true);
    }
    const missing = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(missing.headers.get('x-frame-options'), 'DENY');
    assert.equal(missing.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  } finally {
    child.kill('SIGTERM');
    await exited;
  }
});

test('owner lock check: production needs one valid DUA_ALLOWED_EMAIL; development is unchanged', () => {
  assert.equal(ownerLockProblem({}), null);
  assert.equal(ownerLockProblem({ NODE_ENV: 'development' }), null);
  assert.match(ownerLockProblem({ NODE_ENV: 'production' }), /DUA_ALLOWED_EMAIL is required/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: '   ' }), /DUA_ALLOWED_EMAIL is required/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'not-an-email' }), /valid email/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'a@b.test, c@d.test' }), /valid email/);
  assert.equal(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: ' Owner@Example.Invalid ' }), null);
  // The problem message never echoes the configured value.
  assert.doesNotMatch(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'secret-value' }), /secret-value/);
});

for (const [label, email] of [['missing', undefined], ['empty', ''], ['invalid', 'not-an-email']]) {
  test(`production server refuses to start when DUA_ALLOWED_EMAIL is ${label}`, { timeout: 15000 }, async () => {
    const env = { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', DUA_REQUIRE_LOGIN: '1' };
    if (email !== undefined) env.DUA_ALLOWED_EMAIL = email;
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server/server.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
    assert.match(stderr, /Refusing to start: DUA_ALLOWED_EMAIL/);
    assert.doesNotMatch(stdout, /Dua API ready/);
  });
}

test('production access policy fails closed without an owner email (no open access)', async () => {
  const fetcher = () => { throw new Error('no network expected'); };
  const result = await guardChatAccess(new Request('https://dua.test/api/chat', { method: 'POST' }), { env: { NODE_ENV: 'production' }, fetcher });
  assert.equal(result.allowed, false);
  assert.equal(result.response.status, 503);
  assert.match((await result.response.json()).error, /Allowed account email setup is required/);
  // Development keeps the existing open local behaviour when nothing is configured.
  const local = await guardChatAccess(new Request('http://localhost/api/chat', { method: 'POST' }), { env: {}, fetcher });
  assert.equal(local.allowed, true);
});

test('makeServer forwards health probes to handleService', async () => {
  const server = makeServer({ env: {}, supabaseUrl: '', supabaseKey: '', fetcher: () => { throw new Error('no network expected'); } }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = server.address().port;
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    assert.equal(health.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
    assert.notEqual(ready.status, 404);
    assert.equal(ready.status, 503);
    assert.equal((await ready.json()).status, 'not_ready');
    assert.equal(ready.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.equal(ready.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ready.headers.get('x-frame-options'), 'DENY');
    assert.equal(ready.headers.get('referrer-policy'), 'no-referrer');
  } finally { server.close(); }
});

test('local server streams chunks to the client as they are produced', async () => {
  const fetcher = mockFetch(sseResponse(geminiChunks(['One ', 'two ', 'three']), { delayMs: 75 }));
  const server = makeServer({ env: { ...env }, key: env.GEMINI_API_KEY, model: env.GEMINI_MODEL, fetcher, supabaseUrl: '', supabaseKey: '' }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const arrivals = [];
    const text = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: server.address().port, path: '/api/chat', method: 'POST', headers: { 'content-type': 'application/json' } }, res => {
        assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
        let all = '';
        res.on('data', chunk => { arrivals.push(Date.now()); all += chunk; });
        res.on('end', () => resolve(all));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'Gemini', messages: [{ role: 'user', text: 'Count' }], stream: true }));
    });
    assert.match(text, /event: text\ndata: \{"type":"text","delta":"One "\}/);
    assert.match(text, /event: done/);
    assert.ok(arrivals.length >= 3, 'expected several network chunks');
    assert.ok(arrivals.at(-1) - arrivals[0] >= 80, 'chunks should be spread over time, not buffered');
  } finally { server.close(); }
});


test('413 messages match the limit that was hit (audit M-5)', async () => {
  const { requestLimit, requestTooLargeMessage } = await import('../src/server/server.mjs');
  assert.equal(requestLimit('/api/account/avatar'), 65536);
  assert.equal(requestTooLargeMessage('/api/account/avatar'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/files/upload'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/cloud'), 'Cloud snapshot is too large.');
  assert.equal(requestTooLargeMessage('/api/chat'), 'Message history is too large.');
  assert.ok(requestLimit('/api/cloud') > requestLimit('/api/chat'));
});
