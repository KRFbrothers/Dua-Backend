import test from 'node:test';
import assert from 'node:assert/strict';
import { readJsonLimited } from '../src/core/limited-json.mjs';

function streamRequest(chunks, headers = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Request('https://dua.test/api/test', { method: 'POST', headers, body, duplex: 'half' });
}

test('parses valid multi-chunk UTF-8 JSON within limit', async () => {
  const encoder = new TextEncoder();
  const payload = JSON.stringify({ text: 'Salam 👋', ok: true });
  const bytes = encoder.encode(payload);
  const mid = Math.floor(bytes.length / 2);
  const req = streamRequest([bytes.slice(0, mid), bytes.slice(mid)]);
  const parsed = await readJsonLimited(req, bytes.length);
  assert.deepEqual(parsed, { text: 'Salam 👋', ok: true });
});

test('rejects 413 when Content-Length exceeds maximumBytes without reading body', async () => {
  let readCalled = false;
  const input = {
    headers: new Headers({ 'content-length': '1025' }),
    body: {
      getReader() {
        readCalled = true;
        throw new Error('should not read body');
      },
    },
  };
  await assert.rejects(
    () => readJsonLimited(input, 1024),
    err => err.status === 413 && err.message === 'Body too large.'
  );
  assert.equal(readCalled, false);
});

test('rejects 413 and cancels reader when streamed bytes exceed maximumBytes', async () => {
  let cancelled = false;
  let released = false;
  const chunk = new TextEncoder().encode('{"a":"123456"}');
  const input = {
    headers: new Headers(),
    body: {
      getReader() {
        return {
          async read() { return { value: chunk, done: false }; },
          async cancel() { cancelled = true; },
          releaseLock() { released = true; },
        };
      },
    },
  };
  await assert.rejects(
    () => readJsonLimited(input, 8),
    err => err.status === 413 && err.message === 'Body too large.'
  );
  assert.equal(cancelled, true);
  assert.equal(released, true);
});

test('rejects missing body, invalid UTF-8, and malformed JSON', async () => {
  await assert.rejects(
    () => readJsonLimited(new Request('https://dua.test/api/test', { method: 'POST' }), 1024),
    /Invalid JSON/
  );
  const badUtf8 = streamRequest([new Uint8Array([0xff, 0xfe, 0xfd])]);
  await assert.rejects(() => readJsonLimited(badUtf8, 1024));
  const badJson = streamRequest([new TextEncoder().encode('{broken')]);
  await assert.rejects(() => readJsonLimited(badJson, 1024), SyntaxError);
});
