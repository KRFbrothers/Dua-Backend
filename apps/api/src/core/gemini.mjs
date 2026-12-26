// Gemini-specific error mapping. Requests are built in adapters.mjs and sent from providers.mjs.
import { readJsonLimited } from './limited-json.mjs';
import { API_ERRORS, logConfigError } from './error-catalog.mjs';
import { classifyUpstreamStatus } from './sse.mjs';
import { CHAT_TOKEN_LIMIT_CODE } from './chat-token-limit.mjs';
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

/**
 * Google's own name for the limit in a 429 body, for example GenerateRequestsPerDayPerProjectPerModel-FreeTier.
 * Returns {id, limit?} or undefined; a daily limit wins when the body names more than one.
 */
export function geminiQuota(body) {
  const details = Array.isArray(body?.error?.details) ? body.error.details : [];
  const named = details.flatMap(item => Array.isArray(item?.violations) ? item.violations : [])
    .filter(item => /^[A-Za-z0-9_-]{1,120}$/.test(item?.quotaId || ''));
  const violation = named.find(item => isDailyQuota({ id: item.quotaId })) || named[0];
  return violation ? { id: violation.quotaId, ...(/^\d{1,15}$/.test(violation.quotaValue || '') ? { limit: Number(violation.quotaValue) } : {}) } : undefined;
}
export const isDailyQuota = quota => /PerDay/.test(quota?.id || '');

const PACIFIC_HOUR = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour: 'numeric', hourCycle: 'h23' });
/** The next midnight Pacific time, when Google's daily Gemini limits reset: 07:00 UTC in US summer time, else 08:00 UTC. */
export function geminiDailyReset(now = Date.now()) {
  const day = new Date(now).setUTCHours(0, 0, 0, 0);
  return [7, 8, 31, 32].map(hour => day + hour * 3_600_000)
    .find(time => time > now && Number(PACIFIC_HOUR.format(time)) === 0);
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
  const quota = status === 429 ? geminiQuota(details) : undefined;
  // A used-up daily limit gets the code the apps already treat as "no Retry today". `upstreamStatus` 429 tells it
  // apart from Dua's own token limit. A limit of 0 (model not on this plan) never reopens, so it is not a daily limit.
  if (isDailyQuota(quota) && quota.limit !== 0) {
    const now = Date.now();
    const reset = geminiDailyReset(now);
    const seconds = Math.ceil((reset - now) / 1000);
    return json({
      error: API_ERRORS.geminiDailyLimit(reset, now),
      code: CHAT_TOKEN_LIMIT_CODE,
      retryable: false,
      upstreamStatus: status,
      retryAfterSeconds: seconds,
    }, 429, { 'Retry-After': String(seconds) });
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
