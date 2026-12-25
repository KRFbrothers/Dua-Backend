import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleChat } from '../src/core/providers.mjs';
import {
  CHAT_TOKEN_LIMIT_CODE, CHAT_TOKEN_LIMIT_MESSAGE, chatDailyTokenLimit, istDay, resetChatTokenMemory, usageTokens,
} from '../src/core/chat-token-limit.mjs';
import { chatRequest, env, readEvents, sse, sseResponse } from './helpers.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

// Phase 1 (Dual Provider Path): daily token limit on plain chat, shared with the engine's Agent count.
const OWNER = '11111111-2222-4333-8444-555555555555';
const SUPA = 'https://project.supabase.co';
const limitEnv = { ...env, SUPABASE_URL: SUPA, SUPABASE_ANON_KEY: 'public-key', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_fake', DUA_CHAT_DAILY_TOKEN_LIMIT: '1000' };
const auth = { user: { id: OWNER }, token: 'owner-token', role: 'owner', url: SUPA };
const body = (extra = {}) => ({ model: 'Dua', messages: [{ role: 'user', text: 'hello' }], ...extra });
const geminiStream = () => sseResponse([
  sse({ candidates: [{ content: { parts: [{ text: 'hi ' }] } }] }),
  sse({ candidates: [{ content: { parts: [{ text: 'there' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 5 } }),
]);
const geminiJson = () => Response.json({ candidates: [{ content: { parts: [{ text: 'hi there' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10 } });

const isGemini = href => new URL(href).hostname === 'generativelanguage.googleapis.com';

/** Answers the two Supabase functions and the Gemini call; records every call. */
function router({ today = 0, todayStatus = 200, addStatus = 200, gemini = geminiStream } = {}) {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const href = String(url);
    const sent = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: href, init, body: sent });
    if (href === `${SUPA}/rest/v1/rpc/dua_chat_tokens_today`) return todayStatus === 200 ? Response.json(today) : Response.json({ code: 'PGRST202' }, { status: todayStatus });
    if (href === `${SUPA}/rest/v1/rpc/dua_add_chat_tokens`) return addStatus === 200 ? Response.json(today + sent.tokens) : Response.json({ code: 'PGRST202' }, { status: addStatus });
    if (isGemini(href)) return gemini();
    throw new Error('Unexpected fetch ' + href);
  };
  const named = name => calls.filter(call => call.url.endsWith('/rpc/' + name));
  return { fetcher, calls, named, model: () => calls.filter(call => isGemini(call.url)) };
}
const quiet = () => {
  const lines = [];
  const original = console.warn;
  console.warn = line => lines.push(String(line));
  return { lines, restore: () => { console.warn = original; } };
};

test.beforeEach(() => resetChatTokenMemory());

test('limit off (default): no Supabase call, the reply is unchanged', async () => {
  for (const value of [undefined, '', '0', 'abc', '-5', '1.5']) {
    const r = router();
    const testEnv = { ...limitEnv, DUA_CHAT_DAILY_TOKEN_LIMIT: value };
    const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: testEnv, fetcher: r.fetcher, auth }));
    assert.equal(events.at(-1).type, 'done', String(value));
    assert.equal(r.named('dua_chat_tokens_today').length + r.named('dua_add_chat_tokens').length, 0, String(value));
    assert.equal(r.model().length, 1);
  }
});

test('under the limit: the reply streams and its tokens are added to the shared count', async () => {
  const r = router({ today: 900 });
  const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: limitEnv, fetcher: r.fetcher, auth }));
  assert.equal(events.filter(event => event.type === 'text').map(event => event.delta).join(''), 'hi there');
  assert.equal(events.at(-1).type, 'done');
  const [read] = r.named('dua_chat_tokens_today');
  assert.deepEqual(read.body, { owner: OWNER });
  assert.equal(read.init.headers.apikey, 'sb_secret_fake');
  assert.equal(read.init.headers.Authorization, 'Bearer sb_secret_fake');
  const [add] = r.named('dua_add_chat_tokens');
  assert.deepEqual(add.body, { owner: OWNER, tokens: 57 });
});

test('limit reached: no model call; stream gets one 429 error event with the limit message', async () => {
  const r = router({ today: 1000 });
  const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: limitEnv, fetcher: r.fetcher, auth }));
  const error = events.find(event => event.type === 'error');
  assert.ok(error);
  assert.equal(error.status, 429);
  assert.equal(error.code, CHAT_TOKEN_LIMIT_CODE);
  assert.equal(error.retryable, false);
  assert.equal(error.message, CHAT_TOKEN_LIMIT_MESSAGE);
  assert.equal(events.some(event => event.type === 'text'), false);
  assert.equal(r.model().length, 0, 'Gemini is never called at the limit');
  assert.equal(r.named('dua_add_chat_tokens').length, 0);
});

test('limit reached on a JSON (non-stream) chat: 429 with the limit message and code', async () => {
  const r = router({ today: 5000, gemini: geminiJson });
  const response = await handleChat(chatRequest(body()), { env: limitEnv, fetcher: r.fetcher, auth });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { error: CHAT_TOKEN_LIMIT_MESSAGE, code: CHAT_TOKEN_LIMIT_CODE, retryable: false });
  assert.equal(r.model().length, 0);
});

test('JSON chat under the limit adds its tokens', async () => {
  const r = router({ today: 10, gemini: geminiJson });
  const response = await handleChat(chatRequest(body()), { env: limitEnv, fetcher: r.fetcher, auth });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).text, 'hi there');
  assert.deepEqual(r.named('dua_add_chat_tokens')[0].body, { owner: OWNER, tokens: 40 });
});

test('no signed-in owner (no auth): the limit is skipped, chat works', async () => {
  const r = router({ today: 99999 });
  const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: limitEnv, fetcher: r.fetcher, auth: null }));
  assert.equal(events.at(-1).type, 'done');
  assert.equal(r.named('dua_chat_tokens_today').length, 0);
});

test('saved count unavailable: chat is not stopped, one warning, tokens counted in memory until the limit', async () => {
  const log = quiet();
  try {
    const small = { ...limitEnv, DUA_CHAT_DAILY_TOKEN_LIMIT: '50' };
    const first = router({ todayStatus: 404, addStatus: 404 });
    const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: small, fetcher: first.fetcher, auth }));
    assert.equal(events.at(-1).type, 'done', 'a broken counter never blocks a chat by itself');
    assert.equal(first.model().length, 1);
    assert.equal(log.lines.length, 1, 'one warning, not one per call');
    assert.match(log.lines[0], /202701120001_dua_chat_token_usage_rpcs/);
    assert.ok(!log.lines[0].includes(OWNER), 'no owner id in logs');
    // 57 tokens were kept in memory, so the next chat is over the limit of 50.
    const second = router({ todayStatus: 404, addStatus: 404 });
    const next = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: small, fetcher: second.fetcher, auth }));
    assert.equal(next.find(event => event.type === 'error')?.code, CHAT_TOKEN_LIMIT_CODE);
    assert.equal(second.model().length, 0);
  } finally { log.restore(); }
});

test('missing service key: counted in memory, chat still works', async () => {
  const log = quiet();
  try {
    const r = router();
    const events = await readEvents(await handleChat(chatRequest(body({ stream: true })), { env: { ...limitEnv, SUPABASE_SERVICE_ROLE_KEY: '' }, fetcher: r.fetcher, auth }));
    assert.equal(events.at(-1).type, 'done');
    assert.equal(r.named('dua_chat_tokens_today').length, 0, 'no call without the service key');
    assert.equal(log.lines.length, 1);
  } finally { log.restore(); }
});

test('helpers: limit parsing, token sum, IST day', () => {
  assert.equal(chatDailyTokenLimit({}), 0);
  assert.equal(chatDailyTokenLimit({ DUA_CHAT_DAILY_TOKEN_LIMIT: ' 1000000 ' }), 1000000);
  assert.equal(chatDailyTokenLimit({ DUA_CHAT_DAILY_TOKEN_LIMIT: '1e6' }), 0);
  assert.equal(usageTokens({ inputTokens: 40, outputTokens: 12, reasoningTokens: 5 }), 57);
  assert.equal(usageTokens({ inputTokens: -1, outputTokens: 'x' }), 0);
  assert.equal(usageTokens(null), 0);
  // 2026-12-25 18:29:59 UTC is 23:59:59 IST; 18:30 UTC is the next IST day.
  assert.equal(istDay(Date.UTC(2026, 11, 25, 18, 29, 59)), '2026-12-25');
  assert.equal(istDay(Date.UTC(2026, 11, 25, 18, 30, 0)), '2026-12-26');
});

test('202701120001 creates two service_role-only functions on dua_adk.owner_usage, and its rollback drops only them', async () => {
  const sql = await readFile(MIGRATIONS + '202701120001_dua_chat_token_usage_rpcs.sql', 'utf8');
  assert.match(sql, /to_regclass\('dua_adk\.owner_usage'\) is null then\s+raise exception/);
  assert.match(sql, /create or replace function public\.dua_chat_tokens_today\(owner uuid\)\s+returns bigint language plpgsql stable security definer set search_path = ''/);
  assert.match(sql, /create or replace function public\.dua_add_chat_tokens\(owner uuid, tokens bigint\)\s+returns bigint language plpgsql security definer set search_path = ''/);
  assert.equal((sql.match(/at time zone 'Asia\/Kolkata'/g) || []).length, 2, 'IST day, like the engine');
  assert.deepEqual(sql.match(/grant [^;]+;/gi), [
    'grant execute on function public.dua_chat_tokens_today(uuid) to service_role;',
    'grant execute on function public.dua_add_chat_tokens(uuid, bigint) to service_role;',
  ]);
  assert.match(sql, /revoke all on function public\.dua_chat_tokens_today\(uuid\) from public, anon, authenticated;/);
  assert.match(sql, /revoke all on function public\.dua_add_chat_tokens\(uuid, bigint\) from public, anon, authenticated;/);
  assert.doesNotMatch(sql, /create table|alter table|drop /i, 'no table change');
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202701120001_dua_chat_token_usage_rpcs.rollback.sql', 'utf8');
  assert.deepEqual(rollback.match(/drop [^;]+;/gi), [
    'drop function if exists public.dua_add_chat_tokens(uuid, bigint);',
    'drop function if exists public.dua_chat_tokens_today(uuid);',
  ]);
});
