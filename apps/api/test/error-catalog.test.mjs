import test from 'node:test';
import assert from 'node:assert/strict';
import { API_ERRORS, apiErrorCatalogSamples, logConfigError } from '../src/core/error-catalog.mjs';
import { geminiUpstreamError } from '../src/core/gemini.mjs';
import { handleImagine } from '../src/core/imagine.mjs';
import { handleChat } from '../src/core/providers.mjs';
import { EMPTY_BRIEF_TEXT, FAILED_BRIEF_TEXT } from '../src/core/morning-brief.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { imagineEnv, world, imagineRequest } from './imagine-helpers.mjs';
import { filesEnv, SUPA, UID } from './files-helpers.mjs';

const BANNED_TOKENS = [
  /\bGEMINI_MODEL\b/,
  /\bDUA_ENABLE_LEGACY_LOOP\b/,
  /\bMAX_RUN_TOTAL_TOKENS\b/,
  /\bAGENT_SESSION_TOKEN_CAP\b/,
  /\bTEAM_RUN_MAX_TOKENS\b/,
  /\bSUPABASE_SERVICE_ROLE_KEY\b/,
  /\.sql\b/i,
  /\bSUPABASE\.md\b/i,
  /\bADK\b/,
  /\bGoogle AI Studio\b/i,
  /\bbilling\b/i,
  /\bhosting settings\b/i,
  /\bdua-messages-pin-delete\b/i,
];

const HINGLISH_WORDS = /\b(karein|nahi|hua|hui|dobara|ghante|aaj|chhote|rakhein|baad|abhi|thodi|der|mein|aur|karta|hai|gayi|aaya|kuch|din|phir|poora)\b/i;

test('API error catalog entries are plain English with no internal tokens or Hinglish', () => {
  const samples = apiErrorCatalogSamples();
  assert.ok(samples.length >= 20, 'catalog should cover all audited error paths');
  for (const text of samples) {
    assert.equal(typeof text, 'string');
    assert.ok(text.trim().length > 0, 'catalog message must not be empty');
    assert.match(text, /^[A-Z"]/, `catalog message should be capitalized plain English: ${text}`);
    for (const pattern of BANNED_TOKENS) {
      assert.doesNotMatch(text, pattern, `banned internal token matched in: ${text}`);
    }
    assert.doesNotMatch(text, HINGLISH_WORDS, `Hinglish word matched in: ${text}`);
  }
  assert.equal(EMPTY_BRIEF_TEXT, API_ERRORS.emptyBrief);
  assert.equal(FAILED_BRIEF_TEXT, API_ERRORS.failedBrief);
});

test('Gemini 404 returns plain English without GEMINI_MODEL while logging operator diagnostics', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const response = await geminiUpstreamError(Response.json({ error: { message: 'secret-model-detail' } }, { status: 404 }));
  assert.equal(response.status, 502);
  const body = await response.json();
  assert.equal(body.error, API_ERRORS.geminiUpstreamMessage(404));
  assert.doesNotMatch(body.error, /GEMINI_MODEL|Google AI Studio|nahi|karein/i);
  assert.ok(logs.some(line => line.includes('code=GEMINI_MODEL_UNAVAILABLE') && line.includes('env=GEMINI_MODEL')));
  assert.ok(logs.every(line => !line.includes('secret-model-detail')));
});

test('Imagine video 415 storage failure hides SQL migration path from user and logs it to server', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const fetcher = world({ mimeRefused: true });
  const start = await handleImagine(imagineRequest('video', { prompt: 'ocean waves' }), { env: imagineEnv, fetcher });
  assert.equal(start.status, 200);
  const { jobId } = await start.json();
  const poll = await handleImagine(imagineRequest('status', { jobId }), { env: imagineEnv, fetcher });
  assert.equal(poll.status, 503);
  const body = await poll.json();
  assert.equal(body.error, API_ERRORS.imagineVideoStorageUnavailable);
  assert.doesNotMatch(body.error, /\.sql|Supabase|migration/i);
  assert.ok(logs.some(line =>
    line.includes('code=IMAGINE_VIDEO_STORAGE_UNAVAILABLE') &&
    line.includes('migration=supabase/migrations/202610090001_dua_imagine.sql')));
});

test('Unconfigured provider hides env var names from user and logs them to server', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const req = new Request('http://localhost/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'ChatGPT', messages: [{ role: 'user', text: 'hello' }] }),
  });
  const res = await handleChat(req, { env: {}, fetcher: async () => { throw new Error('unexpected fetch'); } });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, API_ERRORS.providerNotConfigured('ChatGPT'));
  assert.doesNotMatch(body.error, /OPENAI_API_KEY|OPENAI_MODEL|hosting settings/i);
  assert.ok(logs.some(line =>
    line.includes('code=PROVIDER_NOT_CONFIGURED') &&
    line.includes('OPENAI_API_KEY') &&
    line.includes('OPENAI_MODEL')));
});

test('Message pinning 503 hides migration name from user and logs it to server', async t => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const convId = '11111111-1111-4111-8111-111111111111';
  const fetcher = async (url) => {
    const u = String(url);
    if (u === `${SUPA}/auth/v1/user`) {
      return Response.json({ id: UID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    }
    if (u.includes('/rest/v1/dua_conversations')) {
      return Response.json([{ id: convId, owner_id: UID, title: 'Test' }]);
    }
    if (u.includes('/rest/v1/dua_messages')) {
      return Response.json({ message: 'column pinned does not exist' }, { status: 400 });
    }
    return new Response(null, { status: 404 });
  };
  const req = new Request(`https://dua.test/api/conversations/${convId}/pins`, {
    method: 'GET',
    headers: { Authorization: 'Bearer user-token' },
  });
  const res = await handleService(req, { env: filesEnv, fetcher });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.equal(body.error, API_ERRORS.messagePinningUnavailable);
  assert.doesNotMatch(body.error, /dua-messages-pin-delete|migration/i);
  assert.ok(logs.some(line =>
    line.includes('code=MESSAGE_PINNING_UNAVAILABLE') &&
    line.includes('migration=dua-messages-pin-delete')));
});

test('logConfigError formats stable codes safely', () => {
  const lines = [];
  logConfigError({ code: 'SAMPLE_CODE', envVars: ['FOO_VAR'], migration: 'sample_mig', logger: line => lines.push(line) });
  assert.deepEqual(lines, ['[dua-config] code=SAMPLE_CODE env=FOO_VAR migration=sample_mig']);
});
