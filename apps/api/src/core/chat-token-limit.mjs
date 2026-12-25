// Phase 1 of the Dual Provider Path plan: a daily token limit for plain chat (POST /api/chat, where dua-api calls
// the model itself). Agent chat already has one in the engine (AGENT_DAILY_TOKEN_LIMIT,
// apps/ai-engine/dua_engine/core/token_usage.py). Both count into the same row of `dua_adk.owner_usage`
// (one per owner and IST day), dua-api through the two service_role functions in
// supabase/migrations/202701120001_dua_chat_token_usage_rpcs.sql, so plain chat and Agent chat share one count.
//
// DUA_CHAT_DAILY_TOKEN_LIMIT: a whole number of tokens per IST day. Unset, empty, 0 or not a number = off:
// no database call is made and chat works exactly as before.
//
// When the saved count cannot be read or written (migration not applied, Supabase down, no service key), chat is
// never stopped for that: dua-api counts in the memory of this instance only and logs one warning (no owner id,
// no count). The limit then holds per instance until the saved count works again.
//
// Logs carry no owner id, token, key, email or message text (AGENTS.md 4.20).
import { callSupabaseRpc } from './supabase-handler.mjs';

export const CHAT_TOKEN_LIMIT_MESSAGE = "Aaj ka chat limit poora ho gaya hai. Kal phir try karein.\n\n"
  + "You've reached today's chat usage limit. Please try again tomorrow.";
// Same code as the engine's page route at its daily limit (API_CONTRACT.md, "Website page").
export const CHAT_TOKEN_LIMIT_CODE = 'token_limit';

const MIGRATION = '202701120001_dua_chat_token_usage_rpcs';
const RPC_TIMEOUT_MS = 5000;
const MAX_ADD = 10_000_000; // Same upper bound as dua_add_chat_tokens.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class ChatTokenStoreError extends Error {
  constructor(message, status = 503) { super(message); this.status = status; }
}
const RPC_MESSAGES = {
  missingServiceKey: 'service key missing',
  unavailable: 'unavailable',
  setup: 'migration missing',
  unauthorized: 'unauthorized',
  failed: 'failed',
};

/** The limit from DUA_CHAT_DAILY_TOKEN_LIMIT; 0 means off. */
export function chatDailyTokenLimit(env = {}) {
  const raw = String(env.DUA_CHAT_DAILY_TOKEN_LIMIT ?? '').trim();
  if (!/^\d{1,15}$/.test(raw)) return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : 0;
}

/** Tokens of one reply from a Node `usage` ({inputTokens, outputTokens, reasoningTokens}), the same sum chat-metrics logs. */
export function usageTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
  return count(usage.inputTokens) + count(usage.outputTokens) + count(usage.reasoningTokens);
}

/** IST calendar day as YYYY-MM-DD, the same day the engine and the SQL functions use. */
export function istDay(now = Date.now()) {
  return new Date(now + 19_800_000).toISOString().slice(0, 10);
}

// Tokens that could not be saved, per owner and day, in this instance only.
const unsaved = new Map();
let warned = false;

const memoryKey = (ownerId, day) => `${ownerId} ${day}`;
const unsavedToday = ownerId => unsaved.get(memoryKey(ownerId, istDay())) || 0;

function keepInMemory(ownerId, tokens) {
  const day = istDay();
  for (const key of unsaved.keys()) if (!key.endsWith(' ' + day)) unsaved.delete(key);
  const key = memoryKey(ownerId, day);
  unsaved.set(key, (unsaved.get(key) || 0) + tokens);
}

function warnOnce(action, error, log) {
  if (warned) return;
  warned = true;
  const reason = error instanceof ChatTokenStoreError ? error.message : error?.name || 'Error';
  log(`[dua-chat-tokens] daily chat token count is not saved (${action} ${reason}); counting in this instance only, check migration ${MIGRATION}`);
}

function storeConfig(env) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  if (!/^https:\/\//.test(url)) throw new ChatTokenStoreError('SUPABASE_URL missing');
  return { url, key: String(env.SUPABASE_ANON_KEY || '').trim(), serviceRoleKey: String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim() };
}

async function rpc(env, name, body, { fetcher = fetch } = {}) {
  return callSupabaseRpc(storeConfig(env), null, name, body, {
    fetcher, signal: AbortSignal.timeout(RPC_TIMEOUT_MS), service: true, ErrorClass: ChatTokenStoreError, messages: RPC_MESSAGES,
  });
}

/** Today's tokens for the owner: the saved shared count plus anything this instance could not save. */
export async function chatTokensToday(env, ownerId, { fetcher, log = console.warn } = {}) {
  if (!UUID.test(String(ownerId || ''))) return 0;
  let saved = 0;
  try {
    const data = await rpc(env, 'dua_chat_tokens_today', { owner: ownerId }, { fetcher });
    if (!Number.isSafeInteger(data) || data < 0) throw new ChatTokenStoreError('invalid response');
    saved = data;
    warned = false;
  } catch (error) {
    warnOnce('read', error, log);
  }
  return saved + unsavedToday(ownerId);
}

/** Adds one reply's tokens to today's shared count. Never throws: a failed save is kept in memory. */
export async function addChatTokens(env, ownerId, tokens, { fetcher, log = console.warn } = {}) {
  if (!UUID.test(String(ownerId || '')) || !Number.isSafeInteger(tokens) || tokens < 1) return;
  const amount = Math.min(tokens, MAX_ADD);
  try {
    const data = await rpc(env, 'dua_add_chat_tokens', { owner: ownerId, tokens: amount }, { fetcher });
    if (!Number.isSafeInteger(data) || data < 0) throw new ChatTokenStoreError('invalid response');
    warned = false;
  } catch (error) {
    warnOnce('write', error, log);
    keepInMemory(ownerId, amount);
  }
}

/**
 * The limit for one plain chat reply, or null when it is off or there is no signed-in owner.
 * `check()` resolves to true when today's count already reached the limit; `count(usage)` adds a reply's tokens.
 */
export function chatTokenGuard(env, auth, { fetcher, log } = {}) {
  const limit = chatDailyTokenLimit(env);
  const ownerId = auth?.user?.id;
  if (limit <= 0 || typeof ownerId !== 'string' || !UUID.test(ownerId)) return null;
  return {
    limit,
    check: async () => (await chatTokensToday(env, ownerId, { fetcher, log })) >= limit,
    count: usage => addChatTokens(env, ownerId, usageTokens(usage), { fetcher, log }),
  };
}

/** For tests only: forget the in-memory count and the warning. */
export function resetChatTokenMemory() {
  unsaved.clear();
  warned = false;
}
