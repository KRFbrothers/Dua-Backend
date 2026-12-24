// Gemini-specific error mapping. Requests are built in adapters.mjs and sent from providers.mjs.
import { readJsonLimited } from './limited-json.mjs';
import { classifyUpstreamStatus } from './sse.mjs';
import { API_ERRORS, logConfigError } from './error-catalog.mjs';
function retrySeconds(response, details) {
  const delays = [];
  const header = response.headers.get('retry-after');
  if (header && /^\d+(?:\.\d+)?$/.test(header)) delays.push(Number(header));
  else if (header) {
    const time = Date.parse(header);
    if (Number.isFinite(time)) delays.push((time - Date.now()) / 1000);
  }
  if (Array.isArray(details?.error?.details)) {
    for (const info of details.error.details) {
      if (info?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
      const match = typeof info.retryDelay === 'string' && /^(\d+(?:\.\d+)?)s$/.exec(info.retryDelay);
      if (match) delays.push(Number(match[1]));
    }
  }
  const valid = delays.filter(n => Number.isFinite(n) && n > 0 && n <= 604800);
  return valid.length ? Math.ceil(Math.max(...valid)) : undefined;
}

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
export const geminiModel = (env = {}) => String(env?.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL;

export const GEMINI_SYSTEM_PROMPT = 'You are Dua, a helpful AI assistant powered by Gemini. Reply in the language the user uses. Be clear and concise.';

/** Allowlisted error for a non-OK Gemini response; raw provider text never leaves the server. */
export async function geminiUpstreamError(response, signal) {
  const json = (data, status, headers = {}) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
  const status = response.status;
  let details;
  try { details = await readJsonLimited(response, 1024 * 1024); } catch {}
  signal?.throwIfAborted();
  // Only the HTTP status goes to runtime logs; never log provider bodies, keys, prompts or headers.
  console.error(`[dua-gemini] Upstream request failed (HTTP ${status}).`);
  if (status === 404) {
    logConfigError({ code: 'GEMINI_MODEL_UNAVAILABLE', envVars: ['GEMINI_MODEL'] });
  }
  const delay = status === 429 ? retrySeconds(response, details) : undefined;
  const { code, retryable } = classifyUpstreamStatus(status);
  return json({
    error: API_ERRORS.geminiUpstreamMessage(status, delay),
    code,
    retryable,
    upstreamStatus: status,
    ...(delay ? { retryAfterSeconds: delay } : {})
  }, status === 429 ? 429 : 502, delay ? { 'Retry-After': String(delay) } : {});
}
