import { createHash, timingSafeEqual } from 'node:crypto';
import { guardChatAccess } from './access-policy.mjs';
import { envInteger } from './adapters.mjs';
import { OFFICIAL_AGENT_ID } from './agents-skills.mjs';
import { prepareConversationChat } from './conversations.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { readJsonLimited } from './limited-json.mjs';
import { RequestRateLimiter } from './request-rate-limit.mjs';
import { executionConfig, TRIGGER_TOOLS, WorkflowError } from './workflow-execution.mjs';
import { createWorkflowIdentity } from './workflow-identity.mjs';
import { readAgentOutput } from './workflow-worker.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TELEGRAM_ID = /^\d{1,20}$/;
const TELEGRAM_BOT_TOKEN = /^\d+:[A-Za-z0-9_-]{20,256}$/;
const TELEGRAM_SECRET = /^[A-Za-z0-9_-]{16,256}$/;
const MAX_TELEGRAM_TEXT = 4000;
const TELEGRAM_API = 'https://api.telegram.org';

export const telegramRateLimiter = new RequestRateLimiter();
const reply = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });

export class SeenUpdatesCache {
  constructor({ maxEntries = 1000, ttlMs = 15 * 60 * 1000, clock = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.entries = new Map();
  }

  has(id) {
    const exp = this.entries.get(id);
    if (!exp) return false;
    if (this.clock() > exp) { this.entries.delete(id); return false; }
    return true;
  }

  add(id) {
    const now = this.clock();
    for (const [k, exp] of this.entries) {
      if (now > exp || this.entries.size >= this.maxEntries) this.entries.delete(k);
      else break;
    }
    this.entries.set(id, now + this.ttlMs);
  }
}

export const seenTelegramUpdates = new SeenUpdatesCache();

export function allowedTelegramUsers(env = {}) {
  const raw = String(env.DUA_TELEGRAM_ALLOWED_USER_IDS || '').trim();
  const allowed = new Set();
  if (!raw) return allowed;
  for (const part of raw.split(/[\s,;]+/)) {
    if (TELEGRAM_ID.test(part)) allowed.add(part);
  }
  return allowed;
}

export function verifyTelegramSecret(headerValue, configuredSecret) {
  if (typeof headerValue !== 'string' || typeof configuredSecret !== 'string') return false;
  if (!TELEGRAM_SECRET.test(headerValue) || !TELEGRAM_SECRET.test(configuredSecret)) return false;
  const a = createHash('sha256').update(headerValue, 'utf8').digest();
  const b = createHash('sha256').update(configuredSecret, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export function chunkTelegramText(text, maxLen = MAX_TELEGRAM_TEXT) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  const chunks = [];
  let rest = clean;
  while (rest.length > maxLen) {
    let split = rest.lastIndexOf('\n\n', maxLen);
    if (split < Math.floor(maxLen / 2)) split = rest.lastIndexOf('\n', maxLen);
    if (split < Math.floor(maxLen / 2)) split = rest.lastIndexOf(' ', maxLen);
    if (split < Math.floor(maxLen / 2)) split = maxLen;
    chunks.push(rest.slice(0, split).trimEnd());
    rest = rest.slice(split).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function loadConversationHistory(conversationId, owner, { env, fetcher, signal }) {
  try {
    const { base, key } = executionConfig(env);
    const res = await fetcher(`${base}/rest/v1/dua_messages?select=role,content&conversation_id=eq.${encodeURIComponent(conversationId)}&owner_id=eq.${encodeURIComponent(owner.user.id)}&order=created_at.desc,id.desc&limit=12`, {
      method: 'GET',
      redirect: 'error',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' },
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(10000)]),
    });
    if (!res.ok) return [];
    const rows = await res.json();
    if (!Array.isArray(rows)) return [];
    return rows.reverse()
      .filter(r => (r.role === 'user' || r.role === 'assistant') && typeof r.content === 'string' && r.content.trim())
      .map(r => ({ role: r.role === 'assistant' ? 'model' : 'user', text: r.content.slice(0, 8000) }));
  } catch {
    return [];
  }
}

async function resolveSafeTools(headers, { env, fetcher, signal }) {
  try {
    const capUrl = engineEndpoint(env, '/api/agent/capabilities');
    if (!capUrl) return [];
    const res = await fetcher(capUrl, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(8000)]),
    });
    if (!res.ok) return [];
    const body = await res.json();
    if (!Array.isArray(body?.tools)) return [];
    return TRIGGER_TOOLS.filter(t => body.tools.includes(t));
  } catch {
    return [];
  }
}

async function sendTelegramReply({ botToken, chatId, replyToMessageId, text, fetcher, signal }) {
  const chunks = chunkTelegramText(text);
  if (!chunks.length) throw new WorkflowError('Dua returned an empty reply.', 502);
  for (let i = 0; i < chunks.length; i++) {
    let tgRes;
    try {
      tgRes = await fetcher(`${TELEGRAM_API}/bot${botToken}/sendMessage`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: Number(chatId),
          text: chunks[i],
          ...(i === 0 && Number.isSafeInteger(replyToMessageId) ? { reply_to_message_id: replyToMessageId } : {}),
        }),
        signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
      });
    } catch {
      throw new WorkflowError('Telegram reply delivery failed.', 502);
    }
    const tgJson = await tgRes.json().catch(() => null);
    if (!tgRes.ok || tgJson?.ok !== true) throw new WorkflowError('Telegram reply delivery failed.', 502);
  }
  return chunks.length;
}

/** Two-way Telegram Bot webhook (`POST /api/channels/telegram/webhook`). Owner private chat only. */
export async function handleTelegramWebhook(request, { env = process.env, fetcher = fetch, limiter = telegramRateLimiter, seen = seenTelegramUpdates, log = () => {} } = {}) {
  try {
    if (request.method !== 'POST') return reply({ error: 'Method not allowed.' }, 405);
    if (env.DUA_TELEGRAM_ENABLED !== '1') return reply({ error: 'Telegram channel is disabled.' }, 503);
    if (!UUID.test(env.DUA_WORKFLOW_OWNER_ID || '')) return reply({ error: 'Telegram owner identity is not configured.' }, 503);
    const botToken = String(env.DUA_TELEGRAM_BOT_TOKEN || '').trim();
    const secret = String(env.DUA_TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (!TELEGRAM_BOT_TOKEN.test(botToken) || !TELEGRAM_SECRET.test(secret)) return reply({ error: 'Telegram channel credentials are not configured.' }, 503);
    const allowedUsers = allowedTelegramUsers(env);
    if (!allowedUsers.size) return reply({ error: 'Telegram allowed user list is not configured.' }, 503);

    const headerSecret = request.headers.get('x-telegram-bot-api-secret-token') || '';
    if (!verifyTelegramSecret(headerSecret, secret)) return reply({ error: 'Telegram webhook authentication failed.' }, 401);

    const data = await readJsonLimited(request, 65536);
    if (!data || typeof data !== 'object' || Array.isArray(data) || !Number.isSafeInteger(data.update_id) || data.update_id < 0) {
      return reply({ error: 'Invalid Telegram update payload.' }, 400);
    }
    if (seen.has(data.update_id)) return reply({ ok: true, duplicate: true }, 200);

    const msg = data.message;
    const rawText = typeof msg?.text === 'string' ? msg.text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '').trim() : '';
    const senderId = TELEGRAM_ID.test(String(msg?.from?.id ?? '')) ? String(msg.from.id) : '';
    const chatId = TELEGRAM_ID.test(String(msg?.chat?.id ?? '')) ? String(msg.chat.id) : '';
    if (msg?.chat?.type !== 'private' || !senderId || !chatId || !rawText || msg.from?.is_bot === true) {
      seen.add(data.update_id);
      return reply({ ok: true, ignored: true, reason: 'unsupported_update' }, 200);
    }
    if (!allowedUsers.has(senderId)) {
      log('telegram_sender_refused', { route: '/api/channels/telegram/webhook', status: 200, ignored: true });
      return reply({ ok: true, ignored: true, reason: 'sender_not_allowed' }, 200);
    }

    const limit = envInteger(env, 'DUA_TELEGRAM_MINUTE_LIMIT', 20, 1, 120);
    const rate = limiter.consume(senderId, limit);
    if (!rate.allowed) return reply({ error: 'Too many Telegram messages. Retry shortly.' }, 429, { 'Retry-After': String(rate.retryAfterSeconds) });

    const chatUrl = engineEndpoint(env, '/api/chat');
    if (!chatUrl) return reply({ error: 'Chat engine is not configured.' }, 503);

    const session = await createWorkflowIdentity({ env, fetcher }).getOwner(env, fetcher, request.signal);
    if (session.user.id !== env.DUA_WORKFLOW_OWNER_ID) throw new WorkflowError('Worker session does not belong to its configured owner.', 403);

    const access = await guardChatAccess(session.request, { env: { ...env, DUA_REQUIRE_LOGIN: '1' }, fetcher, ownerOnly: true });
    if (!access.allowed) return access.response;

    const text = rawText.slice(0, MAX_TELEGRAM_TEXT);
    const configuredConv = String(env.DUA_TELEGRAM_CONVERSATION_ID || '').trim().toLowerCase();
    const conversationId = UUID.test(configuredConv) ? configuredConv : null;
    const chatPayload = { conversationId, agentId: OFFICIAL_AGENT_ID, messages: [{ role: 'user', text }], memory: '' };

    let convChat = null;
    let history = [];
    if (conversationId) {
      convChat = await prepareConversationChat(session.request, chatPayload, { env, fetcher });
      history = await loadConversationHistory(conversationId, session, { env, fetcher, signal: request.signal });
    }

    const messages = [...history, { role: 'user', text }];
    let headers;
    try { headers = await resolveEngineHeaders(env, session.token, { accept: 'text/event-stream', native: true, fetcher }); }
    catch (error) { throw new WorkflowError(error instanceof EngineAuthError ? error.message : 'Chat engine authentication is unavailable. Retry.', 503); }
    const allowedTools = await resolveSafeTools(headers, { env, fetcher, signal: request.signal });
    const engineSignal = AbortSignal.any([request.signal || new AbortController().signal, AbortSignal.timeout(45000)]);
    let engineRes;
    try {
      engineRes = await fetcher(chatUrl, {
        method: 'POST',
        redirect: 'error',
        headers,
        signal: engineSignal,
        body: JSON.stringify({
          model: 'Dua',
          mode: 'agent',
          stream: true,
          messages,
          attachments: [],
          memory: chatPayload.memory || '',
          systemInstruction: 'You are replying via Telegram private chat. Be concise, clear, and never propose destructive actions without owner confirmation in the Dua app.',
          allowedTools,
        }),
      });
    } catch {
      throw new WorkflowError('Chat engine is unavailable. Retry.', 502);
    }
    if (!engineRes.ok || !engineRes.headers.get('content-type')?.includes('text/event-stream') || !engineRes.body) {
      throw new WorkflowError('Chat engine reply failed.', 502);
    }

    const replyText = await readAgentOutput(engineRes.body, engineSignal);
    if (convChat) {
      await convChat.commitAssistantMessage({ text: replyText, model: 'Dua', agentId: convChat.agentId }, request.signal);
    }
    const sentChunks = await sendTelegramReply({
      botToken,
      chatId,
      replyToMessageId: msg.message_id,
      text: replyText,
      fetcher,
      signal: request.signal,
    });
    seen.add(data.update_id);
    log('telegram_reply_sent', { route: '/api/channels/telegram/webhook', status: 200, updateId: data.update_id, sentChunks });
    return reply({ ok: true, updateId: data.update_id, sentChunks, ...(conversationId ? { conversationId } : {}) }, 200);
  } catch (e) {
    if (e instanceof SyntaxError) return reply({ error: 'Invalid Telegram JSON.' }, 400);
    return reply({ error: e instanceof WorkflowError || Number.isInteger(e?.status) ? e.message : 'Telegram channel processing is unavailable.' }, e?.status || 503);
  }
}
