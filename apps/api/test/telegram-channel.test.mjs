import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chunkTelegramText,
  handleTelegramWebhook,
  SeenUpdatesCache,
} from '../src/core/telegram-channel.mjs';
import { handleService } from '../src/server/service-handler.mjs';
import { sealSession } from '../src/core/workflow-identity.mjs';
import { RequestRateLimiter } from '../src/core/request-rate-limit.mjs';
import { filesEnv, router, SUPA, UID } from './files-helpers.mjs';

const CONV_ID = 'cccccccc-dddd-4eee-8fff-111111111111';
const BOT_TOKEN = '123456789:syntheticTelegramBotTokenForTestsOnly1234';
const WEBHOOK_SECRET = 'synthetic_telegram_webhook_secret_token_32';
const PROJECT = 'dua-test-project';
const ENGINE_URL = 'https://dua-engine.test';
const ACCESS_TOKEN = 'fixture.' + Buffer.from(JSON.stringify({ sub: UID, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url') + '.fixture';

const tgEnv = {
  ...filesEnv,
  DUA_WORKFLOW_OWNER_ID: UID,
  DUA_ENGINE_URL: ENGINE_URL,
  DUA_TELEGRAM_ENABLED: '1',
  DUA_TELEGRAM_BOT_TOKEN: BOT_TOKEN,
  DUA_TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DUA_TELEGRAM_ALLOWED_USER_IDS: '987654321',
  DUA_WORKFLOW_CREDENTIAL_KEY: Buffer.alloc(32, 7).toString('base64'),
  GOOGLE_CLOUD_PROJECT: PROJECT,
};

function ownerSessionRoutes() {
  const sealed = sealSession({ access_token: ACCESS_TOKEN, refresh_token: 'fixture-refresh', expires_at: Math.floor(Date.now() / 1000) + 3600 }, tgEnv);
  return [
    ['http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', () => Response.json({ access_token: 'metadata-token' })],
    [`https://secretmanager.googleapis.com/v1/projects/${PROJECT}/secrets/DUA_WORKFLOW_OWNER_SESSION/versions/latest:access`, () => Response.json({ payload: { data: Buffer.from(sealed, 'utf8').toString('base64') } })],
    [SUPA + '/auth/v1/user', () => Response.json({ id: UID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z', app_metadata: { provider: 'email' } })],
  ];
}

function tgUpdate(overrides = {}, secret = WEBHOOK_SECRET) {
  const body = {
    update_id: 1001,
    message: {
      message_id: 42,
      from: { id: 987654321, is_bot: false, first_name: 'Fareed' },
      chat: { id: 987654321, type: 'private' },
      text: 'Summarize my open notes',
      ...(overrides.message || {}),
    },
    ...overrides,
  };
  if (overrides.message === null) delete body.message;
  return new Request('https://dua.test/api/channels/telegram/webhook', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: secret ? { 'x-telegram-bot-api-secret-token': secret } : {},
  });
}

test('chunkTelegramText splits long replies within Telegram 4096-char limit', () => {
  const longText = `${'Alpha '.repeat(650)}\n\n${'Beta '.repeat(650)}`;
  const chunks = chunkTelegramText(longText);
  assert.equal(chunks.length, 2);
  assert.ok(chunks.every(c => c.length <= 4000));
});

test('two-way Telegram webhook authenticates, calls engine with read-only tools, sends reply, and deduplicates update_id', async () => {
  let chatBody = null;
  const sent = [];
  const fetcher = router([
    ...ownerSessionRoutes(),
    [ENGINE_URL + '/api/agent/capabilities', () => Response.json({ tools: ['search_documents', 'edit_file', 'fetch_url'] })],
    [ENGINE_URL + '/api/chat', (_u, _i, call) => {
      chatBody = call.json;
      return new Response('data: {"type":"text","delta":"Here are your notes summary."}\n\ndata: {"type":"done"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }],
    [`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, (_u, _i, call) => {
      sent.push(call.json);
      return Response.json({ ok: true, result: { message_id: 99 } });
    }],
  ]);
  const seen = new SeenUpdatesCache();
  const res = await handleTelegramWebhook(tgUpdate(), { env: tgEnv, fetcher, limiter: new RequestRateLimiter(), seen });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, updateId: 1001, sentChunks: 1 });
  assert.deepEqual(chatBody.allowedTools, ['fetch_url', 'search_documents']);
  assert.equal(chatBody.messages.at(-1).text, 'Summarize my open notes');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat_id, 987654321);
  assert.equal(sent[0].reply_to_message_id, 42);
  assert.equal(sent[0].text, 'Here are your notes summary.');

  const dup = await handleTelegramWebhook(tgUpdate(), { env: tgEnv, fetcher, limiter: new RequestRateLimiter(), seen });
  assert.equal(dup.status, 200);
  assert.deepEqual(await dup.json(), { ok: true, duplicate: true });
  assert.equal(sent.length, 1);
});

test('Telegram channel loads history and persists turns when DUA_TELEGRAM_CONVERSATION_ID is configured', async () => {
  const savedMsgs = [];
  let chatMessages = null;
  const fetcher = router([
    ...ownerSessionRoutes(),
    [SUPA + '/rest/v1/dua_conversations?select=', () => Response.json([{ id: CONV_ID, agent_id: 'dua-ai', kind: 'chat' }])],
    [SUPA + '/rest/v1/dua_conversation_members?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_memories?', () => Response.json([])],
    [SUPA + '/rest/v1/dua_conversation_agents?select=', () => Response.json([])],
    [SUPA + '/rest/v1/dua_agents?', () => Response.json([])],
    [SUPA + '/rest/v1/dua_messages?select=', () => Response.json([
      { role: 'assistant', content: 'Earlier reply' },
      { role: 'user', content: 'Earlier question' },
    ])],
    [ENGINE_URL + '/api/agent/capabilities', () => Response.json({ tools: ['search_documents'] })],
    [ENGINE_URL + '/api/chat', (_u, _i, call) => {
      chatMessages = call.json.messages;
      return new Response('data: {"type":"text","delta":"Follow-up answer"}\n\ndata: {"type":"done"}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }],
    [SUPA + '/rest/v1/dua_messages', (_u, init, call) => {
      assert.equal(init.method, 'POST');
      savedMsgs.push(call.json);
      return Response.json([call.json], { status: 201 });
    }],
    [`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, () => Response.json({ ok: true, result: { message_id: 100 } })],
  ]);
  const res = await handleTelegramWebhook(tgUpdate({ update_id: 1002 }), {
    env: { ...tgEnv, DUA_TELEGRAM_CONVERSATION_ID: CONV_ID },
    fetcher,
    limiter: new RequestRateLimiter(),
    seen: new SeenUpdatesCache(),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, updateId: 1002, sentChunks: 1, conversationId: CONV_ID });
  assert.deepEqual(chatMessages, [
    { role: 'user', text: 'Earlier question' },
    { role: 'model', text: 'Earlier reply' },
    { role: 'user', text: 'Summarize my open notes' },
  ]);
  assert.equal(savedMsgs.length, 2);
  assert.equal(savedMsgs[0].role, 'user');
  assert.equal(savedMsgs[1].role, 'assistant');
  assert.equal(savedMsgs[1].content, 'Follow-up answer');
});

test('Telegram fails closed on bad secret, disabled flags, kill-switches, unallowed senders/groups, rate limits, and hides botToken on upstream failure', async () => {
  const fetcher = router([]);
  // Secret mismatch & disabled switches
  assert.equal((await handleTelegramWebhook(tgUpdate({}, 'wrong_secret_token_value_1234'), { env: tgEnv, fetcher, seen: new SeenUpdatesCache() })).status, 401);
  assert.equal((await handleTelegramWebhook(tgUpdate(), { env: { ...tgEnv, DUA_TELEGRAM_ENABLED: '0' }, fetcher, seen: new SeenUpdatesCache() })).status, 503);
  assert.equal((await handleTelegramWebhook(tgUpdate(), { env: { ...tgEnv, DUA_TELEGRAM_ALLOWED_USER_IDS: '' }, fetcher, seen: new SeenUpdatesCache() })).status, 503);
  assert.equal((await handleService(tgUpdate(), { env: { ...tgEnv, DUA_MAINTENANCE: '1' }, fetcher })).status, 503);
  assert.equal((await handleService(tgUpdate(), { env: { ...tgEnv, DUA_DISABLE_AGENT: '1' }, fetcher })).status, 503);

  // Unknown sender, bot sender, and non-private group chats are safely ignored with zero AI/Telegram calls
  const seen = new SeenUpdatesCache();
  const stranger = await handleTelegramWebhook(tgUpdate({ update_id: 2001, message: { message_id: 1, from: { id: 111111, is_bot: false }, chat: { id: 111111, type: 'private' }, text: 'hi' } }), { env: tgEnv, fetcher, seen });
  assert.equal(stranger.status, 200);
  assert.deepEqual(await stranger.json(), { ok: true, ignored: true, reason: 'sender_not_allowed' });

  const groupMsg = await handleTelegramWebhook(tgUpdate({ update_id: 2002, message: { message_id: 2, from: { id: 987654321, is_bot: false }, chat: { id: 987654321, type: 'group' }, text: 'hi' } }), { env: tgEnv, fetcher, seen });
  assert.equal(groupMsg.status, 200);
  assert.deepEqual(await groupMsg.json(), { ok: true, ignored: true, reason: 'unsupported_update' });
  assert.equal(fetcher.calls.length, 0);

  // Rate limit
  const limiter = new RequestRateLimiter({ clock: () => 1000 });
  limiter.consume('987654321', 1);
  const limited = await handleTelegramWebhook(tgUpdate({ update_id: 2003 }), { env: { ...tgEnv, DUA_TELEGRAM_MINUTE_LIMIT: '1' }, fetcher, limiter, seen: new SeenUpdatesCache() });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get('retry-after'));

  // Upstream Telegram error does not expose botToken
  const failFetcher = router([
    ...ownerSessionRoutes(),
    [ENGINE_URL + '/api/agent/capabilities', () => Response.json({ tools: [] })],
    [ENGINE_URL + '/api/chat', () => new Response('data: {"type":"text","delta":"Reply"}\n\ndata: {"type":"done"}\n\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } })],
    [`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, () => Response.json({ ok: false, description: 'Bad Gateway' }, { status: 502 })],
  ]);
  const failedTg = await handleTelegramWebhook(tgUpdate({ update_id: 2004 }), { env: tgEnv, fetcher: failFetcher, limiter: new RequestRateLimiter(), seen: new SeenUpdatesCache() });
  assert.equal(failedTg.status, 502);
  const failJson = await failedTg.json();
  assert.equal(failJson.error, 'Telegram reply delivery failed.');
  assert.ok(!JSON.stringify(failJson).includes(BOT_TOKEN));
});
