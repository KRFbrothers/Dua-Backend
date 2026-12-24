// Website/slides artifact generation via the page engine.
import { ARTIFACT_KINDS, kindFromType } from './artifact-autosave.mjs';
import { prepareSlidesHtml } from './slides-html.mjs';
import {
  prepareWebsiteHtml,
  prepareWebsiteHtmlResult,
  WEBSITE_HTML_MAX_BYTES,
  WEBSITE_HTML_TOO_LARGE_ERROR,
} from './website-html.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { noStore } from './memory-safety.mjs';

export {
  prepareWebsiteHtml,
  prepareWebsiteHtmlResult,
  WEBSITE_HTML_MAX_BYTES,
  WEBSITE_HTML_TOO_LARGE_ERROR,
};

const PAGE_ERROR = 'The page could not be made. Nothing was saved.';

export function artifactKind(row) {
  return ARTIFACT_KINDS.includes(row?.kind) ? row.kind : kindFromType(row?.type);
}

export function withAccessHeaders(response, access) {
  if (!access?.headers) return response;
  for (const [name, value] of access.headers) {
    if (!['set-cookie', 'content-type', 'cache-control'].includes(name)) response.headers.set(name, value);
  }
  for (const cookie of access.headers.getSetCookie?.() || []) response.headers.append('Set-Cookie', cookie);
  return response;
}

/**
 * One engine call for the first version of a website or slides artifact (`kind`, the same POST /api/page).
 * A failure returns an error response and the caller saves nothing. There is no second call and no Gemini fallback.
 */
export async function generateWebsitePage(topic, ownerToken, { env, fetcher, signal, incoming, kind = 'website', title = '' }) {
  const target = engineEndpoint(env, '/api/page');
  if (!target) return { error: noStore('The page engine is not configured on this server.', 503) };
  let headers;
  try {
    headers = await resolveEngineHeaders(env, ownerToken, { native: true, fetcher, incoming });
  } catch (error) {
    const message = error instanceof EngineAuthError ? error.message : 'The page engine is not configured on this server.';
    return { error: noStore(message, 503) };
  }
  let response;
  try {
    response = await fetcher(target, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: JSON.stringify(kind === 'slides' ? { topic, kind } : { topic }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    });
  } catch {
    return { error: noStore(PAGE_ERROR, 502) };
  }
  const body = await response.json().catch(() => null);
  if (response.status === 429 && body?.code === 'token_limit') {
    const message = typeof body.error === 'string' && body.error.trim() ? body.error : 'Daily agent token limit reached.';
    return { error: noStore(message, 429) };
  }
  let html = '';
  let oversized = false;
  if (response.ok && typeof body?.html === 'string') {
    if (kind === 'slides') {
      html = prepareSlidesHtml(body.html, { title: title || topic });
    } else {
      const prepared = prepareWebsiteHtmlResult(body.html, { title: title || topic });
      html = prepared.html;
      oversized = prepared.oversized;
    }
  }
  if (!response.ok || !html) {
    if (oversized) return { error: noStore(WEBSITE_HTML_TOO_LARGE_ERROR, 502) };
    if (response.status === 503 && typeof body?.error === 'string' && body.error.trim() && body.error.length <= 300) {
      return { error: noStore(body.error, 503) };
    }
    return { error: noStore(PAGE_ERROR, 502) };
  }
  return { html };
}
