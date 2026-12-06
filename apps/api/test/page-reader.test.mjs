import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PAGE_READER_LIMITS, PageReaderError, readPublicPage } from '../src/core/page-reader.mjs';

function fakeRequest(handler) {
  const calls = [];
  const request = (options, onResponse) => {
    calls.push(options);
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => { req.destroyed = true; };
    req.end = () => {
      queueMicrotask(() => {
        if (req.destroyed) return;
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'text/html; charset=utf-8' };
        res.destroy = () => { res.destroyed = true; };
        handler(options, req, res, onResponse);
      });
    };
    return req;
  };
  request.calls = calls;
  return request;
}

function sendBody(res, onResponse, chunks, { statusCode = 200, headers = { 'content-type': 'text/html; charset=utf-8' } } = {}) {
  res.statusCode = statusCode;
  res.headers = headers;
  onResponse(res);
  queueMicrotask(() => {
    if (res.destroyed) return;
    for (const chunk of chunks) {
      if (res.destroyed) return;
      res.emit('data', Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    if (!res.destroyed) res.emit('end');
  });
}

const publicDns = (address = '93.184.216.34', family = 4) => async () => [{ address, family }];

test('rejects unsafe URLs, local domains, raw IPs, non-443 ports, credentials, and sensitive query params', async () => {
  let resolved = false;
  const resolve = async () => { resolved = true; return [{ address: '93.184.216.34', family: 4 }]; };
  const badUrls = [
    'http://example.org/docs',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'https://user:pass@example.org/',
    'https://example.org:8443/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'https://localhost/admin',
    'https://metadata.internal/latest',
    'https://printer.local/',
    'https://example.org/?api_key=secret',
    'https://example.org/?token=abc',
    'https://example.org/path\\evil',
  ];
  for (const url of badUrls) {
    await assert.rejects(
      () => readPublicPage(url, { resolve, request: fakeRequest(() => {}) }),
      err => err instanceof PageReaderError && err.code === 'UNSAFE_URL' && err.status === 400,
      `Expected UNSAFE_URL for ${url}`
    );
  }
  assert.equal(resolved, false);
});

test('rejects private, loopback, link-local, CGNAT, ULA, documentation, and mismatched-family DNS results', async () => {
  let connected = false;
  const request = fakeRequest(() => { connected = true; });
  const blockedAddresses = [
    ['127.0.0.1', 4],
    ['10.0.0.5', 4],
    ['172.16.0.1', 4],
    ['192.168.1.10', 4],
    ['169.254.169.254', 4],
    ['100.64.0.1', 4],
    ['192.0.2.10', 4],
    ['198.18.0.1', 4],
    ['224.0.0.1', 4],
    ['::1', 6],
    ['fe80::1', 6],
    ['fc00::1', 6],
    ['2001:db8::1', 6],
    ['93.184.216.34', 6], // family mismatch
  ];
  for (const [address, family] of blockedAddresses) {
    await assert.rejects(
      () => readPublicPage('https://public-site.org/article', { resolve: publicDns(address, family), request }),
      err => err instanceof PageReaderError && err.code === 'UNSAFE_URL' && err.status === 400,
      `Expected UNSAFE_URL for resolved ${address}`
    );
  }
  assert.equal(connected, false);
});

test('rejects DNS rebinding hostname mismatch inside pinned lookup callback', async () => {
  const request = fakeRequest((options, req, res, onResponse) => {
    options.lookup('other-host.org', { all: true }, err => {
      if (err) { req.emit('error', err); return; }
      sendBody(res, onResponse, ['ok']);
    });
  });
  await assert.rejects(
    () => readPublicPage('https://public-site.org/article', { resolve: publicDns(), request }),
    err => err instanceof PageReaderError && err.code === 'UNSAFE_URL'
  );
});

test('extracts clean title and text, strips scripts/styles/nav/footer, and pins resolved IPv4', async () => {
  let lookedUp = null;
  const request = fakeRequest((options, _req, res, onResponse) => {
    options.lookup('public-site.org', {}, (err, address, family) => {
      assert.ifError(err);
      lookedUp = { address, family };
      const html = [
        '<!doctype html><html><head><title>Dua &amp; Docs &#x2014; Guide</title>',
        '<style>body{display:none}</style><script>alert("xss")</script></head>',
        '<body><nav>Home Menu</nav><!-- hidden comment --><main><p>Hello &ldquo;world&rdquo;!</p></main>',
        '<footer>Copyright</footer></body></html>',
      ].join('');
      sendBody(res, onResponse, [html]);
    });
  });
  const page = await readPublicPage('https://Public-Site.org/guide#frag', {
    resolve: async () => [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }, { address: '93.184.216.34', family: 4 }],
    request,
  });
  assert.deepEqual(lookedUp, { address: '93.184.216.34', family: 4 });
  assert.equal(page.url, 'https://public-site.org/guide');
  assert.equal(page.title, 'Dua & Docs — Guide');
  assert.equal(page.text, 'Hello “world”!');
});

test('follows up to 3 safe redirects, blocks redirect to unsafe URL, and rejects >3 redirects', async () => {
  let hop = 0;
  const redirectReq = fakeRequest((options, _req, res, onResponse) => {
    hop += 1;
    if (hop <= 3) return sendBody(res, onResponse, [], { statusCode: 302, headers: { location: `/step-${hop}` } });
    return sendBody(res, onResponse, ['Final content'], { statusCode: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  });
  const page = await readPublicPage('https://public-site.org/start', { resolve: publicDns(), request: redirectReq });
  assert.equal(page.url, 'https://public-site.org/step-3');
  assert.equal(page.text, 'Final content');

  let extraHops = 0;
  const loopReq = fakeRequest((_o, _r, res, onResponse) => {
    extraHops += 1;
    sendBody(res, onResponse, [], { statusCode: 301, headers: { location: `https://public-site.org/r/${extraHops}` } });
  });
  await assert.rejects(
    () => readPublicPage('https://public-site.org/r/0', { resolve: publicDns(), request: loopReq }),
    err => err instanceof PageReaderError && err.code === 'TOO_MANY_REDIRECTS' && err.status === 422
  );

  const unsafeRedirectReq = fakeRequest((_o, _r, res, onResponse) => {
    sendBody(res, onResponse, [], { statusCode: 302, headers: { location: 'http://127.0.0.1/secret' } });
  });
  await assert.rejects(
    () => readPublicPage('https://public-site.org/go', { resolve: publicDns(), request: unsafeRedirectReq }),
    err => err instanceof PageReaderError && err.code === 'UNSAFE_URL' && err.status === 400
  );
});

test('rejects unsupported content types, compressed encodings, login forms, empty pages, oversized pages, and aborts', async () => {
  const cases = [
    [{ 'content-type': 'application/json' }, ['{"a":1}'], 'UNSUPPORTED_PAGE', 415],
    [{ 'content-type': 'text/plain; charset=latin1' }, ['hi'], 'UNSUPPORTED_PAGE', 415],
    [{ 'content-type': 'text/plain', 'content-encoding': 'gzip' }, ['hi'], 'UNSUPPORTED_PAGE', 415],
    [{ 'content-type': 'text/plain', 'content-length': String(PAGE_READER_LIMITS.bytes + 1) }, ['hi'], 'PAGE_TOO_LARGE', 413],
    [{ 'content-type': 'text/plain' }, [Buffer.alloc(PAGE_READER_LIMITS.bytes + 10, 65)], 'PAGE_TOO_LARGE', 413],
    [{ 'content-type': 'text/html' }, ['<form>Sign in<input type="password"></form>'], 'PAGE_UNAVAILABLE', 422],
    [{ 'content-type': 'text/html' }, ['<script>only script</script>   '], 'EMPTY_PAGE', 422],
  ];
  for (const [headers, chunks, code, status] of cases) {
    const request = fakeRequest((_o, _r, res, onResponse) => sendBody(res, onResponse, chunks, { headers }));
    await assert.rejects(
      () => readPublicPage('https://public-site.org/check', { resolve: publicDns(), request }),
      err => err instanceof PageReaderError && err.code === code && err.status === status,
      `Expected ${code}`
    );
  }

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => readPublicPage('https://public-site.org/abort', { signal: controller.signal, resolve: publicDns(), request: fakeRequest(() => {}) }),
    err => err instanceof PageReaderError && err.code === 'PAGE_ABORTED' && err.status === 499
  );
});
