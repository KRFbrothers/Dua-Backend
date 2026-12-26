// Phase 3 of the Dual Provider Path plan: plain chat (POST /api/chat) answered by dua-ai-engine instead of a direct
// Gemini call from dua-api. Only the model call moves. dua-api keeps everything around it: owner check, memory,
// summary, saving, Stop, the daily token limit and the app's events, so nothing is read, saved or counted twice.
//
// DUA_CHAT_ENGINE (dua-api, read on every request):
//   unset, empty, 0 or anything else  off: no engine call, chat works exactly as before (default, and the way back)
//   after_limit                       Gemini key first; the engine only after Google's daily limit for that key is used up
//   first                             the engine first; the Gemini key only when the engine fails
// The engine's model calls are billed by Google Cloud (Vertex AI), so this is also the switch that stops that cost.
//
// The direct Gemini call takes over only while the app has seen nothing of the engine's reply, so no text shows twice.
// Logs carry a status or an error name only (AGENTS.md 4.20).
import { historyTurns } from './adapters.mjs';
import { noteChatMetrics } from './chat-metrics.mjs';
import { CHAT_TOKEN_LIMIT_CODE } from './chat-token-limit.mjs';
import { engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { parseModelId } from './env-config.mjs';

const MODES = ['after_limit', 'first'];
// The engine's own request limits (MAX_TURN_CHARS and MAX_MEMORY_CHARS in app.py, system_text in core/routing.py).
const MAX_TURN_CHARS = 100_000;
const MAX_MEMORY_CHARS = 8192;
const MAX_PERSONALITY_CHARS = 1000;
/** Longest wait for the engine's first event (heartbeats do not count) before the direct Gemini call takes over. */
export const engineChatTiming = { firstEventMs: 30_000 };

export function chatEngineMode(env = {}) {
  const value = String(env?.DUA_CHAT_ENGINE ?? '').trim().toLowerCase();
  return MODES.includes(value) ? value : 'off';
}

/**
 * The engine request for one plain chat turn, or null when this turn stays on the direct call: other providers,
 * JSON replies, files, Read link, Brave search, X search, Run code, or text over the engine's limits. The owner's own agents never
 * get here (generateValidatedChat). No conversation_id or projectId is sent: with them the engine would load and save too.
 */
export function engineChatBody({ provider, data, messages, summary = '', parts = [], turnParts, webContext = '', search = {} }) {
  if (provider.type !== 'gemini' || data.stream !== true || data.code === true || data.xSearch === true) return null;
  if (parts.length || turnParts?.size || webContext || search.brave || data.web === 'page') return null;
  const personality = data.personality?.trim() || '';
  const memory = data.memory?.trim() || '';
  const turns = historyTurns(messages);
  if (personality.length > MAX_PERSONALITY_CHARS || memory.length > MAX_MEMORY_CHARS || turns.some(turn => turn.text.length > MAX_TURN_CHARS)) return null;
  return {
    model: 'Dua', stream: true, mode: data.mode === 'reasoning' ? 'reasoning' : 'auto', messages: turns,
    useMemory: false, // dua-api already put the saved memories into `memory`
    ...(personality ? { personality } : {}),
    ...(memory ? { memory } : {}),
    ...(summary ? { context: { summary } } : {}),
    ...(search.native ? { web: true } : {}),
    replyUsage: true, // token counts on `done`: dua-api adds them to the shared daily count, the engine does not
    ...(data.runId && data.conversation_id ? { runId: data.runId, stopConversationId: data.conversation_id } : {}),
  };
}

/** True for geminiUpstreamError's answer to a used-up daily Google limit (the only 429 there with this code). */
export async function isDailyLimitResponse(response) {
  if (response?.status !== 429) return false;
  const body = await response.clone().json().catch(() => null);
  return body?.code === CHAT_TOKEN_LIMIT_CODE;
}

/** Passes the engine's bytes on and reports its first real event; heartbeats are comment lines without `data:`. */
async function* watchFirstEvent(body, onFirstEvent) {
  const decoder = new TextDecoder();
  let seen = false;
  for await (const chunk of body) {
    if (!seen && decoder.decode(chunk, { stream: true }).includes('data:')) { seen = true; onFirstEvent(); }
    yield chunk;
  }
}

const fallback = reason => {
  console.warn(`[chat-engine] fallback ${reason}`);
  noteChatMetrics({ chatEngine: 'fallback' });
  return false;
};

/**
 * Streams one engine reply through `relay` (relayStream in providers.mjs). Returns true when the turn is finished
 * (answered, stopped, or failed after the app saw part of it) and false when the direct Gemini call should answer.
 */
export async function tryEngineChat({ request, provider, body, env, fetcher, auth, signal, reasoning, send, relay, onModel }) {
  const target = engineEndpoint(env, '/api/chat');
  if (!target || !auth?.token) return fallback('not_configured');
  const firstEvent = new AbortController();
  const timer = setTimeout(() => firstEvent.abort(new DOMException('No engine event in time.', 'TimeoutError')), engineChatTiming.firstEventMs);
  const engineSignal = AbortSignal.any([signal, firstEvent.signal]);
  try {
    let response;
    try {
      const headers = await resolveEngineHeaders(env, auth.token, { fetcher, incoming: request.headers, accept: 'text/event-stream' });
      engineSignal.throwIfAborted();
      response = await fetcher(target, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: engineSignal });
    } catch (error) {
      // A stop or the chat deadline is not an engine failure: the caller reports it, as for a direct call.
      signal.throwIfAborted();
      return fallback(firstEvent.signal.aborted ? 'timeout' : error?.name || 'network');
    }
    if (!response.ok || !response.body || !(response.headers.get('content-type') || '').includes('text/event-stream')) {
      await response.body?.cancel().catch(() => {});
      return fallback(response.status);
    }
    let shown = false;
    let early = null;
    const relaySend = event => {
      if (!shown && event.type === 'error' && !signal.aborted) { early = event; return; }
      shown = true;
      send(event);
    };
    await relay({
      provider: { ...provider, type: 'engine' },
      response: { headers: response.headers, body: watchFirstEvent(response.body, () => clearTimeout(timer)) },
      reasoning, signal: engineSignal, send: relaySend,
      onModel: value => { const model = parseModelId(value, null); if (model) onModel?.(model); },
    });
    if (early) return fallback(early.code);
    noteChatMetrics({ chatEngine: 'engine' });
    return true;
  } finally { clearTimeout(timer); }
}
