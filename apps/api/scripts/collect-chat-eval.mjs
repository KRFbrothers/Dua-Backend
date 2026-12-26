// PAID when run by hand: asks the plain chat questions (apps/ai-engine/evals/chat-v1.json) through this repo's own
// POST /api/chat code (handleService) in this process, with the real Gemini key from the environment.
// It does not call the deployed dua-api, needs no sign-in and touches no database, so nothing is saved and the
// owner's daily limit does not move; the calls are still billed to the Gemini key.
// Run it through scripts/chat-eval.sh. Tests: test/collect-chat-eval.test.mjs (fake provider, no network).
//
// Usage: GEMINI_API_KEY=... GEMINI_MODEL=... node scripts/collect-chat-eval.mjs --output responses.jsonl [--cases file]
// Answers already in the output file are kept and not asked again, so a run Gemini's limits cut short can be finished
// later. At a rate limit that outlasts the retries the run stops instead of spending more requests.
// Output: one JSON line per answer {id, text, tools, usage, firstTextMs, totalMs}, scored by
//   python3 adk_cli.py evaluate --cases evals/chat-v1.json --responses responses.jsonl --output report.json
import { appendFile, readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { handleService } from '../src/server/service-handler.mjs';
import { readSse } from '../src/core/sse.mjs';

const DEFAULT_CASES = fileURLToPath(new URL('../../ai-engine/evals/chat-v1.json', import.meta.url));
const ATTEMPTS = 3; // The first try plus two more, only for errors the server marks retryable.
const MAX_WAIT_SECONDS = 60;

/** Only what plain Gemini chat reads: no Supabase, owner or other provider setting can reach the run. */
export function evalEnv(source) {
  const env = Object.fromEntries(Object.entries(source).filter(([name, value]) => name.startsWith('GEMINI_') && value));
  if (!env.GEMINI_API_KEY || !env.GEMINI_MODEL) throw new Error('Set GEMINI_API_KEY and GEMINI_MODEL in the environment.');
  return { ...env, DUA_CHAT_METRICS: '0' };
}

/** The same body Android sends for plain chat; `temporary` keeps memory and saving off on both paths. */
export const chatBody = item => ({ model: 'Dua', mode: 'auto', stream: true, temporary: true,
  messages: [...(item.history || []), { role: 'user', text: item.prompt }] });

/** Google's own name for the limit a 429 hit, for example GenerateRequestsPerDayPerProjectPerModel-FreeTier. */
export async function quotaOf(response) {
  const body = await response.clone().json().catch(() => null);
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  const violation = details.flatMap(item => Array.isArray(item?.violations) ? item.violations : []).find(item => /^[A-Za-z0-9_-]{1,120}$/.test(item?.quotaId || ''));
  return violation ? { id: violation.quotaId, ...(/^\d{1,15}$/.test(violation.quotaValue || '') ? { limit: Number(violation.quotaValue) } : {}) } : undefined;
}

/** One reply. Returns {text, usage, firstTextMs, totalMs} or {error, retryable, retryAfterSeconds}. */
export async function askNodeChat(item, { env, fetcher = fetch }) {
  const started = performance.now();
  const response = await handleService(new Request('http://localhost/api/chat', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chatBody(item)),
  }), { env, fetcher, logWriter: () => {} });
  if (!response.ok || !(response.headers.get('content-type') || '').includes('text/event-stream')) {
    const body = await response.json().catch(() => ({}));
    return { error: body.code || `http_${response.status}`, retryable: body.retryable === true, retryAfterSeconds: body.retryAfterSeconds };
  }
  let text = '', firstTextMs, done = null;
  for await (const record of readSse(response.body)) {
    const event = JSON.parse(record.data);
    if (event.type === 'error') return { error: event.code || 'reply_error', retryable: event.retryable === true, retryAfterSeconds: event.retryAfterSeconds };
    if (event.type === 'text') { firstTextMs ??= Math.round(performance.now() - started); text += event.delta; }
    if (event.type === 'done') done = event;
  }
  if (!done || !text.trim()) return { error: 'incomplete_reply', retryable: true };
  return { text, usage: done.usage || null, firstTextMs, totalMs: Math.round(performance.now() - started) };
}

/** Asks every case without a saved answer, one at a time; `save` gets each new answer as soon as it is complete.
 *  A case that still fails is left out, so the scorer counts it as missing. */
export async function collect(cases, { env, fetcher = fetch, saved = [], save = async () => {}, wait = seconds => new Promise(resolve => setTimeout(resolve, seconds * 1000)) }) {
  const responses = saved.filter(item => cases.some(entry => entry.id === item.id)), errors = [];
  const answered = new Set(responses.map(item => item.id));
  let quota, stopped = false;
  const watched = async (...args) => {
    const response = await fetcher(...args);
    if (response.status === 429) quota = await quotaOf(response);
    return response;
  };
  for (const item of cases) {
    if (answered.has(item.id)) continue;
    if (stopped) { errors.push({ id: item.id, error: 'not_asked' }); continue; }
    let reply;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
      quota = undefined;
      reply = await askNodeChat(item, { env, fetcher: watched });
      // A daily limit does not come back within a minute.
      if (!reply.error || !reply.retryable || attempt === ATTEMPTS || /PerDay/.test(quota?.id || '')) break;
      await wait(Math.min(reply.retryAfterSeconds || attempt * 5, MAX_WAIT_SECONDS));
    }
    if (reply.error) {
      errors.push({ id: item.id, error: reply.error, ...(quota ? { quota } : {}) });
      stopped = reply.error === 'rate_limited';
    } else {
      const response = { id: item.id, tools: [], ...reply };
      responses.push(response);
      await save(response);
    }
  }
  return { responses, errors };
}

const median = values => { const sorted = values.toSorted((a, b) => a - b); return sorted.length ? sorted[Math.floor(sorted.length / 2)] : null; };

/** Totals only: model id, counts, tokens and times. Never a question, an answer or a key. */
export function totals(cases, { responses, errors }, model) {
  const sum = key => responses.reduce((total, item) => total + (item.usage?.[key] || 0), 0);
  return { path: 'node', model, cases: cases.length, answered: responses.length, errors,
    tokens: { input: sum('inputTokens'), output: sum('outputTokens'), thinking: sum('reasoningTokens') },
    medianFirstTextMs: median(responses.map(item => item.firstTextMs)), medianTotalMs: median(responses.map(item => item.totalMs)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { cases: { type: 'string', default: DEFAULT_CASES }, output: { type: 'string' } } });
  if (!values.output) throw new Error('--output is required.');
  const env = evalEnv(process.env);
  const { cases } = JSON.parse(await readFile(values.cases, 'utf8'));
  const saved = (await readFile(values.output, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; }))
    .split('\n').filter(Boolean).map(line => JSON.parse(line));
  const result = await collect(cases, { env, saved, save: item => appendFile(values.output, JSON.stringify(item) + '\n') });
  console.log(JSON.stringify(totals(cases, result, env.GEMINI_MODEL)));
  if (result.errors.length) process.exitCode = 1;
}
