import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { makeServer, listenOptions, requestOrigin, configuredPublicOrigin, publicOriginProblem } from '../src/server/server.mjs';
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

test('request origin validates Host against DUA_PUBLIC_ORIGIN or loopback and never trusts spoofed Host/proto', () => {
  const prod = { NODE_ENV: 'production', DUA_PUBLIC_ORIGIN: 'https://dua-api.example.run.app' };
  assert.equal(requestOrigin({ host: 'dua-api.example.run.app', 'x-forwarded-proto': 'https' }, prod), 'https://dua-api.example.run.app');
  assert.equal(requestOrigin({ host: 'dua-api.example.run.app', 'x-forwarded-proto': 'http' }, prod), 'https://dua-api.example.run.app');
  assert.equal(requestOrigin({ host: 'DUA-API.EXAMPLE.RUN.APP:443' }, prod), 'https://dua-api.example.run.app');
  assert.equal(requestOrigin({ host: 'dua-api.example.run.app:8443' }, prod), null);
  assert.equal(requestOrigin({ host: 'marker.example', 'x-forwarded-proto': 'https' }, prod), null);
  assert.equal(requestOrigin({ host: '127.0.0.1:3000' }, prod), null);

  // Local non-production mode allows loopback hosts without extra env vars, and ignores X-Forwarded-Proto.
  assert.equal(requestOrigin({ host: '127.0.0.1:3000' }, {}), 'http://127.0.0.1:3000');
  assert.equal(requestOrigin({ host: '127.0.0.1:3000', 'x-forwarded-proto': 'https' }, {}), 'http://127.0.0.1:3000');
  assert.equal(requestOrigin({ host: 'localhost:3000' }, {}), 'http://localhost:3000');
  assert.equal(requestOrigin({ host: 'localhost' }, {}), 'http://localhost');
  assert.equal(requestOrigin({ host: '[::1]:3000' }, {}), 'http://[::1]:3000');
  assert.equal(requestOrigin({ host: '127.0.0.1:3000' }, { DUA_PUBLIC_ORIGIN: 'https://dua-api.example.run.app' }), 'http://127.0.0.1:3000');

  // Untrusted, malformed or missing Host headers are rejected.
  for (const headers of [
    { host: 'marker.example', 'x-forwarded-proto': 'https' },
    { host: 'x', 'x-forwarded-proto': 'gopher' },
    { host: 'localhost.evil.example' },
    { host: 'dua-api.example.run.app@marker.example' },
    {},
  ]) {
    assert.equal(requestOrigin(headers, {}), null, JSON.stringify(headers));
  }

  // Malformed or wildcard DUA_PUBLIC_ORIGIN fails closed and never echoes the raw value.
  for (const bad of ['*', 'https://*.example.com', 'not-a-url', 'ftp://dua.example', 'https://dua.example/path', 'https://user:pass@dua.example', 'https://dua.example?q=1']) {
    const badEnv = { DUA_PUBLIC_ORIGIN: bad };
    assert.equal(configuredPublicOrigin(badEnv), null, bad);
    assert.match(publicOriginProblem(badEnv), /DUA_PUBLIC_ORIGIN must be one exact/);
    assert.equal(publicOriginProblem(badEnv).includes(bad), false, bad);
    assert.equal(requestOrigin({ host: '127.0.0.1:3000' }, badEnv), null, bad);
  }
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

test('owner lock check: production needs one valid DUA_ALLOWED_EMAIL; development is unchanged', async () => {
  assert.equal(ownerLockProblem({}), null);
  assert.equal(ownerLockProblem({ NODE_ENV: 'development' }), null);
  assert.equal(ownerLockProblem({ K_SERVICE: '   ' }), null);
  assert.match(ownerLockProblem({ NODE_ENV: 'production' }), /DUA_ALLOWED_EMAIL is required/);
  assert.match(ownerLockProblem({ K_SERVICE: 'dua-api' }), /DUA_ALLOWED_EMAIL is required/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: '   ' }), /DUA_ALLOWED_EMAIL is required/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'not-an-email' }), /valid email/);
  assert.match(ownerLockProblem({ K_SERVICE: 'dua-api', DUA_ALLOWED_EMAIL: 'not-an-email' }), /valid email/);
  assert.match(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'a@b.test, c@d.test' }), /valid email/);
  assert.equal(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: ' Owner@Example.Invalid ' }), null);
  assert.equal(ownerLockProblem({ K_SERVICE: 'dua-api', DUA_ALLOWED_EMAIL: ' Owner@Example.Invalid ' }), null);
  // The problem message never echoes the configured value.
  assert.doesNotMatch(ownerLockProblem({ NODE_ENV: 'production', DUA_ALLOWED_EMAIL: 'secret-value' }), /secret-value/);
  assert.doesNotMatch(ownerLockProblem({ K_SERVICE: 'dua-api', DUA_ALLOWED_EMAIL: 'secret-value' }), /secret-value/);
  // guardChatAccess also treats non-empty K_SERVICE as production and fails closed without DUA_ALLOWED_EMAIL.
  const denied = await guardChatAccess(new Request('https://dua.test/api/chat'), { env: { K_SERVICE: 'dua-api' } });
  assert.equal(denied.allowed, false);
  assert.equal(denied.response.status, 503);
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
  assert.equal(requestLimit('/api/computers/pair'), 65536);
  assert.equal(requestLimit('/api/computers/heartbeat'), 65536);
  assert.equal(requestLimit('/api/workflow-automation/deliver/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 65536);
  assert.equal(requestLimit('/api/computers/reads/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 1024 * 1024);
  assert.equal(requestTooLargeMessage('/api/account/avatar'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/files/upload'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/computers/pair'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/computers/heartbeat'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/workflow-automation/deliver/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 'Request is too large (64 KB max).');
  assert.equal(requestTooLargeMessage('/api/computers/reads/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'), 'Request is too large (1 MB max).');
  assert.equal(requestTooLargeMessage('/api/cloud'), 'Cloud snapshot is too large.');
  assert.equal(requestTooLargeMessage('/api/chat'), 'Message history is too large.');
  assert.ok(requestLimit('/api/cloud') > requestLimit('/api/chat'));
});

function sendRawHttp(port, { method, path, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('makeServer rejects spoofed Host on preflight and password reset with WEB_ORIGINS=off', async () => {
  const fetcher = mockFetch(Response.json({}));
  const server = makeServer({
    env: {
      WEB_ORIGINS: 'off',
      DUA_ALLOWED_EMAIL: 'owner@example.com',
      DUA_PUBLIC_ORIGIN: 'https://dua-api.example.run.app',
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_ANON_KEY: 'public-anon-key',
    },
    supabaseUrl: 'https://project.supabase.co',
    supabaseKey: 'public-anon-key',
    fetcher,
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = server.address().port;

    // Spoofed CORS preflight must be rejected without reflecting Access-Control-Allow-Origin.
    const preflight = await sendRawHttp(port, {
      method: 'OPTIONS',
      path: '/api/account/reset-password',
      headers: {
        Host: 'marker.example',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://marker.example',
        'Access-Control-Request-Method': 'POST',
      },
    });
    assert.equal(preflight.status, 400);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
    assert.equal(fetcher.calls.length, 0);

    // Spoofed POST /api/account/reset-password must be rejected and never call /auth/v1/recover.
    const reset = await sendRawHttp(port, {
      method: 'POST',
      path: '/api/account/reset-password',
      headers: {
        Host: 'marker.example',
        'X-Forwarded-Proto': 'https',
        Origin: 'https://marker.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'owner@example.com', redirectTo: 'https://marker.example/callback' }),
    });
    assert.equal(reset.status, 400);
    assert.equal(reset.headers['access-control-allow-origin'], undefined);
    assert.equal(fetcher.calls.length, 0);

    // Canonical Host succeeds and allows redirectTo on the canonical origin.
    const validReset = await sendRawHttp(port, {
      method: 'POST',
      path: '/api/account/reset-password',
      headers: {
        Host: 'dua-api.example.run.app',
        Origin: 'https://dua-api.example.run.app',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: 'owner@example.com', redirectTo: 'https://dua-api.example.run.app/callback' }),
    });
    assert.equal(validReset.status, 200);
    assert.equal(fetcher.calls.length, 1);
    assert.match(fetcher.calls[0].url, /\/auth\/v1\/recover\?redirect_to=https%3A%2F%2Fdua-api\.example\.run\.app%2Fcallback$/);
  } finally { server.close(); }
});

test('health probes stay reachable with internal/platform Host headers even when DUA_PUBLIC_ORIGIN is configured', async () => {
  const server = makeServer({
    env: { NODE_ENV: 'production', DUA_PUBLIC_ORIGIN: 'https://dua-api.example.run.app' },
    supabaseUrl: '',
    supabaseKey: '',
    fetcher: () => { throw new Error('no network expected'); },
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = server.address().port;
    const health = await sendRawHttp(port, { method: 'GET', path: '/healthz', headers: { Host: '10.0.0.5:8080' } });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).status, 'ok');

    const ready = await sendRawHttp(port, { method: 'GET', path: '/readyz', headers: { Host: 'internal-probe.run.app' } });
    assert.equal(ready.status, 503);
    assert.equal(JSON.parse(ready.body).status, 'not_ready');
  } finally { server.close(); }
});

for (const [label, origin] of [['wildcard', '*'], ['subdomain wildcard', 'https://*.example.com'], ['invalid url', 'not-a-url'], ['with path', 'https://dua.example/api']]) {
  test(`production server refuses to start when DUA_PUBLIC_ORIGIN is ${label}`, { timeout: 15000 }, async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server/server.mjs', import.meta.url))], {
      env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', DUA_ALLOWED_EMAIL: 'owner@example.invalid', DUA_PUBLIC_ORIGIN: origin },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 1);
    assert.match(stderr, /Refusing to start: DUA_PUBLIC_ORIGIN/);
    assert.doesNotMatch(stdout, /Dua API ready/);
  });
}

test('makeServer rejects oversized Content-Length upfront, oversized chunked bodies with 413, and unauthenticated requests with 401 without buffering', async () => {
  const server = makeServer({
    env: {
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_ANON_KEY: 'public-anon-key',
      SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test',
      DUA_ALLOWED_EMAIL: 'owner@example.com',
    },
    supabaseUrl: 'https://project.supabase.co',
    supabaseKey: 'public-anon-key',
    fetcher: () => { throw new Error('no network expected'); },
  }).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const port = server.address().port;

    // 1. Upfront Content-Length > 64 KB on /api/computers/pair returns 413 immediately without reading body.
    const upfront413 = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/computers/pair',
        headers: { 'content-type': 'application/json', 'content-length': String(70 * 1024) },
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        });
      });
      req.on('error', err => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      // Intentionally do not write the 70 KB body — server must reject from Content-Length alone.
      req.flushHeaders();
    });
    assert.equal(upfront413.status, 413);
    assert.equal(upfront413.body.error, 'Request is too large (64 KB max).');

    // 2. Unauthenticated POST /api/computers/heartbeat returns 401 immediately without waiting for or buffering body.
    const lazy401 = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/computers/heartbeat',
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          req.destroy();
          resolve({ status: res.statusCode, body: JSON.parse(data) });
        });
      });
      req.on('error', err => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      // Send only headers; do not end the request body. If the server buffered eagerly, this would hang.
      req.flushHeaders();
    });
    assert.equal(lazy401.status, 401);

    // 3. Oversized chunked payload (no Content-Length) to /api/account/email-login returns 413 when streamed past 64 KB.
    const chunked413 = await new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/account/email-login',
        headers: {
          'content-type': 'application/json',
          'x-dua-native': '1',
          'transfer-encoding': 'chunked',
        },
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
      });
      req.on('error', err => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      const chunk = 'a'.repeat(32 * 1024);
      req.write('{"email":"owner@example.com","password":"');
      req.write(chunk);
      req.write(chunk);
      req.write(chunk);
      req.end('"}');
    });
    assert.equal(chunked413.status, 413);
    assert.equal(chunked413.body.error, 'Request is too large (64 KB max).');
  } finally {
    server.close();
  }
});
