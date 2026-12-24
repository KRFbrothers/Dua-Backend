import { readJsonLimited } from './limited-json.mjs';
import { killSwitches, maintenanceMessage, PAUSED } from './kill-switches.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { readCookies } from './account.mjs';

const ID = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_FEEDBACK_CHARS = 1000;
const ALLOWED_ACTION_KEYS = new Set(['id', 'decision', 'feedback', 'resume']);

function makeJsonResponder(cookies) {
  return (data, status = 200) => {
    const headers = new Headers(cookies);
    headers.set('Content-Type', 'application/json');
    headers.set('Cache-Control', 'no-store');
    return new Response(JSON.stringify(data), { status, headers });
  };
}

function sanitizeRetryApproval(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (typeof value.id !== 'string' || !ID.test(value.id)) return null;
  if (typeof value.tool !== 'string' || !value.tool || typeof value.title !== 'string') return null;
  const summary = {
    type: 'approval',
    id: value.id,
    tool: value.tool.slice(0, 120),
    title: value.title.slice(0, 300),
    details: Array.isArray(value.details)
      ? value.details.filter(item => typeof item === 'string').slice(0, 12).map(item => item.slice(0, 600))
      : [],
    expiresIn: Number.isFinite(value.expiresIn) ? Math.max(0, Math.trunc(value.expiresIn)) : 0,
  };
  if (typeof value.runId === 'string') {
    summary.runId = value.runId.slice(0, 64);
  }
  if (typeof value.diff === 'string') {
    summary.diff = value.diff.slice(0, 24000);
    summary.diffTruncated = Boolean(value.diffTruncated);
  }
  return summary;
}

async function verifyOwnerBrowserSession(request, { env, fetcher, sessionHandler, owner, cookies, json }) {
  let token = readCookies(request.headers.get('cookie')).dua_access;
  try {
    const authenticate = sessionHandler || (await import('./account.mjs')).handleAccount;
    const sessionHeaders = new Headers(request.headers);
    sessionHeaders.delete('authorization');
    const session = await authenticate(new Request(new URL('/api/account/session', request.url), {
      headers: sessionHeaders, signal: request.signal
    }), { url: env.SUPABASE_URL, key: env.SUPABASE_ANON_KEY, fetcher });
    for (const cookie of session.headers.getSetCookie()) {
      cookies.append('Set-Cookie', cookie);
      const match = /^dua_access=([^;]*)/.exec(cookie);
      if (match) token = match[1];
    }
    if (!session.ok) return { error: json({ error: 'Account verification failed. Sign in and retry.' }, session.status) };
    const details = await session.json();
    if (!details.configured) return { error: json({ error: 'Account verification is unavailable.' }, 503) };
    if (!details.user) return { error: json({ error: 'Sign in to review this action.' }, 401) };
    if (String(details.user.email).toLowerCase() !== owner) return { error: json({ error: 'Only the owner can review actions.' }, 403) };
    if (!token || token.length > 10000 || !/^[A-Za-z0-9._=-]+$/.test(token)) return { error: json({ error: 'Sign in to review this action.' }, 401) };
    return { token };
  } catch {
    return { error: json({ error: 'Account verification is unavailable.' }, 503) };
  }
}

/** Browser-only bridge for pending approvals inbox. Lists unexpired owner-scoped approvals without claiming them. */
export async function handleWebAgentActions(request, { env = process.env, fetcher = fetch, sessionHandler } = {}) {
  const cookies = new Headers();
  const json = makeJsonResponder(cookies);
  if (request.method !== 'GET') return json({ error: 'Method not allowed.' }, 405);
  const origin = new URL(request.url).origin;
  const reqOrigin = request.headers.get('origin');
  if ((reqOrigin && reqOrigin !== origin) || !['', 'same-origin'].includes(request.headers.get('sec-fetch-site') || ''))
    return json({ error: 'Request origin is not allowed.' }, 403);
  const switches = killSwitches(env);
  if (switches.maintenance.enabled) return json({ error: maintenanceMessage(env), maintenance: true }, 503);
  if (switches.agent) return json({ error: PAUSED.agent, paused: 'agent' }, 503);
  const owner = String(env.DUA_ALLOWED_EMAIL || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)) return json({ error: 'Owner account setup is required.' }, 503);
  const target = engineEndpoint(env, '/api/agent/actions');
  if (!target) return json({ error: 'Agent engine is not configured.' }, 503);
  const verified = await verifyOwnerBrowserSession(request, { env, fetcher, sessionHandler, owner, cookies, json });
  if (verified.error) return verified.error;
  let headers;
  try { headers = await resolveEngineHeaders(env, verified.token, { accept: 'application/json', fetcher, incoming: request.headers }); }
  catch (error) { return json({ error: error instanceof EngineAuthError ? error.message : 'Agent engine authentication is unavailable. Try again.' }, 503); }
  try {
    const response = await fetcher(target, {
      method: 'GET', headers, redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)])
    });
    if (response.status >= 500) return json({ error: 'Pending approvals could not be loaded.' }, 502);
    const result = await readJsonLimited(response, 262144);
    if (!response.ok) return json({ error: typeof result?.error === 'string' ? result.error.slice(0, 600) : 'Pending approvals could not be loaded.' }, response.status);
    if (!Array.isArray(result?.actions)) return json({ error: 'Pending approvals could not be loaded.' }, 502);
    return json({ actions: result.actions.slice(0, 50) });
  } catch {
    return json({ error: 'Pending approvals could not be loaded.' }, 502);
  }
}

/** Browser-only bridge. The engine remains responsible for owner-bound, single-use execution. */
export async function handleWebAgentAction(request, { env = process.env, fetcher = fetch, sessionHandler } = {}) {
  const cookies = new Headers();
  const json = makeJsonResponder(cookies);
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const origin = new URL(request.url).origin;
  if (request.headers.get('origin') !== origin || !['', 'same-origin'].includes(request.headers.get('sec-fetch-site') || ''))
    return json({ error: 'Request origin is not allowed.' }, 403);
  const switches = killSwitches(env);
  if (switches.maintenance.enabled) return json({ error: maintenanceMessage(env), maintenance: true }, 503);
  if (switches.agent) return json({ error: PAUSED.agent, paused: 'agent' }, 503);
  const owner = String(env.DUA_ALLOWED_EMAIL || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(owner)) return json({ error: 'Owner account setup is required.' }, 503);
  if (!(request.headers.get('content-type') || '').toLowerCase().startsWith('application/json'))
    return json({ error: 'Use JSON.' }, 415);
  let data;
  try { data = await readJsonLimited(request, 4096); }
  catch (error) { return json({ error: 'Invalid approval request.' }, error.status === 413 ? 413 : 400); }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.id !== 'string' || !ID.test(data.id) ||
      !['approve', 'reject'].includes(data.decision) || Object.keys(data).some(k => !ALLOWED_ACTION_KEYS.has(k)) ||
      (data.feedback !== undefined && (typeof data.feedback !== 'string' || data.feedback.length > MAX_FEEDBACK_CHARS)) ||
      (data.resume !== undefined && typeof data.resume !== 'boolean'))
    return json({ error: 'Invalid approval request.' }, 400);
  const target = engineEndpoint(env, '/api/agent/action');
  if (!target) return json({ error: 'Agent engine is not configured.' }, 503);
  // Verify the browser cookie session, allowing the existing Auth handler to renew it.
  const verified = await verifyOwnerBrowserSession(request, { env, fetcher, sessionHandler, owner, cookies, json });
  if (verified.error) return verified.error;
  // No retries: the stored action may already have executed if its response is lost.
  const unknown = () => json({ code: 'ACTION_OUTCOME_UNKNOWN', error: 'The action result could not be confirmed. Check the destination before asking the agent again.' }, 502);
  // DUA_ENGINE_IAM_AUTH on: no identity token means the action is never sent, so its outcome is known (not run).
  const wantsSse = (request.headers.get('accept') || '').toLowerCase().includes('text/event-stream');
  let headers;
  try { headers = await resolveEngineHeaders(env, verified.token, { accept: wantsSse ? 'text/event-stream, application/json' : null, fetcher, incoming: request.headers }); }
  catch (error) { return json({ error: error instanceof EngineAuthError ? error.message : 'Agent engine authentication is unavailable. Try again.' }, 503); }
  const outgoing = { id: data.id, decision: data.decision };
  if (data.decision === 'reject' && typeof data.feedback === 'string' && data.feedback.trim()) outgoing.feedback = data.feedback;
  if (typeof data.resume === 'boolean') outgoing.resume = data.resume;
  try {
    const response = await fetcher(target, {
      method: 'POST', headers, body: JSON.stringify(outgoing), redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(120000)])
    });
    if (response.status >= 500) return unknown();
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if (wantsSse && response.ok && contentType.includes('text/event-stream') && response.body) {
      const sseHeaders = new Headers(cookies);
      sseHeaders.set('Content-Type', 'text/event-stream; charset=utf-8');
      sseHeaders.set('Cache-Control', 'no-store');
      sseHeaders.set('X-Accel-Buffering', 'no');
      sseHeaders.set('X-Content-Type-Options', 'nosniff');
      return new Response(response.body, { status: response.status, headers: sseHeaders });
    }
    const result = await readJsonLimited(response, 131072);
    if (!response.ok) return json({ error: typeof result?.error === 'string' ? result.error.slice(0, 600) : 'This approval is unavailable.' }, response.status);
    if (!['done', 'rejected', 'failed'].includes(result?.status) || typeof result.text !== 'string') return unknown();
    const payload = { status: result.status, text: result.text.slice(0, 16000) };
    if (result.status === 'failed') {
      if (typeof result.retryable === 'boolean') payload.retryable = result.retryable;
      if (typeof result.outcomeUncertain === 'boolean') payload.outcomeUncertain = result.outcomeUncertain;
      const retryApproval = sanitizeRetryApproval(result.retryApproval);
      if (retryApproval) payload.retryApproval = retryApproval;
    }
    if (typeof result.runId === 'string') payload.runId = result.runId.slice(0, 64);
    if (typeof result.resumedText === 'string') payload.resumedText = result.resumedText.slice(0, 32000);
    if (Array.isArray(result.pendingActions)) payload.pendingActions = result.pendingActions.slice(0, 10);
    return json(payload);
  } catch { return unknown(); }
}
