import { AsyncLocalStorage } from 'node:async_hooks';
import { currentRequestId } from './request-logging.mjs';

/**
 * Phase 0 of the Dual Provider Path plan: measure each chat, change nothing.
 *
 * One JSON line per chat request on POST /api/chat (Node calls the provider) and POST /api/agent/chat
 * (Node forwards to dua-ai-engine), so the two paths can be compared in Cloud Run logs:
 *   {"source":"dua-chat-metrics","event":"chat.metrics","path":"node"|"engine", ...}
 *
 * The response is passed through unchanged: same status, headers and bytes, in the same order and at the
 * same time. A stream body is only watched on its way out (identity TransformStream), never buffered or
 * edited. Only ids, labels, status, timing and token counts are logged: never message text, prompts,
 * tokens, keys, cookies or emails (AGENTS.md rule 4.20). Logging can never fail a chat.
 *
 * DUA_CHAT_METRICS=0 turns the line off (default on).
 */
const routes = new Map([['/api/chat', 'node'], ['/api/agent/chat', 'engine']]);
const store = new AsyncLocalStorage();
const LABEL = /^[A-Za-z0-9._:/@-]{1,80}$/;
const CODE = /^[a-z0-9_:-]{1,64}$/i;
const MAX_LINE_CHARS = 2 * 1024 * 1024;

const label = value => typeof value === 'string' && LABEL.test(value) ? value : undefined;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const elapsed = (started, now = performance.now()) => Math.max(0, Math.round(now - started));

export const chatMetricsEnabled = env => String(env?.DUA_CHAT_METRICS ?? '').trim() !== '0';

/** Adds labels (provider, model, mode, team, chatEngine: `engine` or `fallback` from chat-engine.mjs) to the current chat's metrics line. No-op outside a measured chat. */
export function noteChatMetrics(labels = {}) {
  const state = store.getStore();
  if (!state) return;
  for (const [key, value] of Object.entries(labels)) {
    if (key === 'teamRun') { if (value === true) state.labels.teamRun = true; continue; }
    const clean = label(value);
    if (clean && ['provider', 'model', 'mode', 'chatEngine'].includes(key)) state.labels[key] = clean;
  }
}

/** Token counts from a Node `done`/`agent_done` usage ({inputTokens, outputTokens, reasoningTokens}). */
function nodeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = count(usage.inputTokens), output = count(usage.outputTokens), reasoning = count(usage.reasoningTokens);
  if (input === undefined && output === undefined && reasoning === undefined) return null;
  return { input, output, reasoning };
}

/** Token counts from the engine `usage` event (agent_observability Trace.summary: tokens.{input,output,thinking,total}). */
function engineUsage(event) {
  const tokens = event?.tokens;
  if (!tokens || typeof tokens !== 'object') return null;
  const input = count(tokens.input), output = count(tokens.output), reasoning = count(tokens.thinking), total = count(tokens.total);
  if (input === undefined && output === undefined && reasoning === undefined && total === undefined) return null;
  return { input, output, reasoning, total, calls: count(event.calls), complete: event.usageComplete === true,
    models: Array.isArray(event.models) ? event.models.map(label).filter(Boolean).slice(0, 5) : undefined };
}

const add = (a, b) => a === undefined && b === undefined ? undefined : (a || 0) + (b || 0);

class Tracker {
  constructor({ path, route, started, write }) {
    Object.assign(this, { path, route, started, write });
    this.labels = {};
    this.requestId = currentRequestId();
    this.done = false;
    this.firstTextMs = undefined;
    this.firstEventMs = undefined;
    this.outcome = undefined;
    this.errorCode = undefined;
    this.errorStatus = undefined;
    this.agentUsage = null;
    this.doneUsage = null;
    this.engineUsage = null;
    this.events = 0;
  }

  /** One parsed SSE `data:` record. Reads only type, usage numbers and error code/status. */
  onEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return;
    this.events += 1;
    const now = performance.now();
    if (this.firstEventMs === undefined) this.firstEventMs = elapsed(this.started, now);
    switch (event.type) {
      case 'text':
        if (this.firstTextMs === undefined && typeof event.delta === 'string' && event.delta.trim()) this.firstTextMs = elapsed(this.started, now);
        break;
      case 'usage': {
        const usage = engineUsage(event);
        if (usage) this.engineUsage = usage;
        break;
      }
      case 'agent_done': {
        const usage = nodeUsage(event.usage);
        if (usage) this.agentUsage = this.agentUsage
          ? { input: add(this.agentUsage.input, usage.input), output: add(this.agentUsage.output, usage.output), reasoning: add(this.agentUsage.reasoning, usage.reasoning), agents: this.agentUsage.agents + 1 }
          : { ...usage, agents: 1 };
        break;
      }
      case 'done': {
        const usage = nodeUsage(event.usage);
        if (usage) this.doneUsage = usage;
        if (this.outcome === undefined) this.outcome = 'ok';
        break;
      }
      case 'error':
        this.outcome = 'error';
        if (typeof event.code === 'string' && CODE.test(event.code)) this.errorCode = event.code;
        if (Number.isInteger(event.status)) this.errorStatus = event.status;
        break;
      default:
    }
  }

  finish({ status, streamed, outcome }) {
    if (this.done) return;
    this.done = true;
    const tokens = this.engineUsage || this.agentUsage || this.doneUsage;
    const record = {
      source: 'dua-chat-metrics', event: 'chat.metrics', path: this.path, route: this.route,
      ...(this.requestId ? { requestId: this.requestId } : {}),
      ...this.labels,
      status, streamed,
      outcome: outcome || this.outcome || (status >= 400 ? 'error' : streamed ? 'incomplete' : 'ok'),
      ...(this.errorCode ? { errorCode: this.errorCode } : {}),
      ...(this.errorStatus ? { errorStatus: this.errorStatus } : {}),
      totalMs: elapsed(this.started),
      ...(this.firstEventMs === undefined ? {} : { firstEventMs: this.firstEventMs }),
      ...(this.firstTextMs === undefined ? {} : { firstTextMs: this.firstTextMs }),
      ...(tokens ? {
        tokenSource: this.engineUsage ? 'engine_usage' : this.agentUsage ? 'agent_done' : 'done',
        ...(tokens.input === undefined ? {} : { inputTokens: tokens.input }),
        ...(tokens.output === undefined ? {} : { outputTokens: tokens.output }),
        ...(tokens.reasoning === undefined ? {} : { reasoningTokens: tokens.reasoning }),
        ...(tokens.total !== undefined ? { totalTokens: tokens.total }
          : tokens.input !== undefined || tokens.output !== undefined ? { totalTokens: (tokens.input || 0) + (tokens.output || 0) + (tokens.reasoning || 0) } : {}),
        ...(tokens.calls === undefined ? {} : { modelCalls: tokens.calls }),
        ...(tokens.agents === undefined ? {} : { agents: tokens.agents }),
        ...(this.engineUsage ? { usageComplete: tokens.complete } : {}),
        ...(tokens.models?.length ? { engineModels: tokens.models } : {}),
      } : {}),
    };
    // Observability must never break a chat reply.
    try { this.write(JSON.stringify(record)); } catch { /* Hosting log sink unavailable. */ }
  }
}

/** Watches an SSE body as it passes through. Chunks are forwarded first and untouched. */
function watchStream(body, tracker, status) {
  const decoder = new TextDecoder();
  let buffer = '';
  let overflow = false;
  const parseLine = line => {
    if (!line.startsWith('data:')) return;
    try { tracker.onEvent(JSON.parse(line.slice(5).trim())); } catch { /* not JSON: ignore */ }
  };
  const scan = text => {
    buffer += text;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      if (overflow) { overflow = false; continue; }
      parseLine(line);
    }
    // A single huge line (long text delta) is skipped rather than held in memory.
    if (buffer.length > MAX_LINE_CHARS) { buffer = ''; overflow = true; }
  };
  const observe = chunk => { try { scan(decoder.decode(chunk, { stream: true })); } catch { /* never break the stream */ } };
  const watcher = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      observe(chunk);
    },
    flush() {
      try { scan(decoder.decode() + '\n'); } catch { /* ignore */ }
      tracker.finish({ status, streamed: true });
    },
    cancel() {
      tracker.finish({ status, streamed: true, outcome: 'cancelled' });
    },
  });
  return body.pipeThrough(watcher);
}

/**
 * Runs one /api/chat or /api/agent/chat request with a metrics line; every other route is a plain pass-through.
 * The returned response has the same status, status text, headers and body bytes as the handler's.
 */
export async function withChatMetrics(request, operation, { env = process.env, writer = line => console.info(line) } = {}) {
  let route;
  try { route = new URL(request.url).pathname; } catch { return operation(); }
  const path = routes.get(route);
  if (!path || request.method !== 'POST' || !chatMetricsEnabled(env)) return operation();
  const tracker = new Tracker({ path, route, started: performance.now(), write: writer });
  return store.run(tracker, async () => {
    let response;
    try { response = await operation(); }
    catch (error) {
      tracker.finish({ status: Number.isInteger(error?.status) ? error.status : 500, streamed: false, outcome: 'error' });
      throw error;
    }
    try {
      const status = Number.isInteger(response?.status) ? response.status : 0;
      const type = response?.headers?.get?.('content-type') || '';
      if (response?.body && type.includes('text/event-stream')) {
        return new Response(watchStream(response.body, tracker, status), { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      tracker.finish({ status, streamed: false });
    } catch { /* never change the reply because of metrics */ }
    return response;
  });
}
