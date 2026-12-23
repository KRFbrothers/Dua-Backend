// HTML script stripping and website/slides artifact generation via the page engine.
import { ARTIFACT_KINDS, kindFromType } from './artifact-autosave.mjs';
import { prepareSlidesHtml } from './slides-html.mjs';
import { prepareWebsiteHtml, WEBSITE_HTML_MAX_BYTES } from './website-html.mjs';
import { EngineAuthError, engineEndpoint, resolveEngineHeaders } from './engine-client.mjs';
import { noStore } from './memory-safety.mjs';

export { prepareWebsiteHtml, WEBSITE_HTML_MAX_BYTES };

const PAGE_ERROR = 'The page could not be made. Nothing was saved.';

/** True when this opening tag loads a file (`src=`), not an inline script. */
function scriptTagLoadsFile(openTag) {
  return /\bsrc\s*=/i.test(openTag);
}

/**
 * One pass: copy the page, skipping every `<script` that has `src=`.
 * A closed tag drops through `</script>`. A tag that never closes drops the opening tag only.
 * Inline scripts stay. This does not use `replace`, because deleting the letters `<script`
 * in one substitution can assemble a new script tag from the pieces around it.
 */
function stripOutsideScriptsOnce(source) {
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    const start = lower.indexOf('<script', i);
    if (start < 0) return out + source.slice(i);
    out += source.slice(i, start);
    const openEnd = source.indexOf('>', start);
    if (openEnd < 0) {
      if (scriptTagLoadsFile(source.slice(start))) return out;
      return out + source.slice(start);
    }
    const openTag = source.slice(start, openEnd + 1);
    if (!scriptTagLoadsFile(openTag)) {
      out += openTag;
      i = openEnd + 1;
      continue;
    }
    const close = lower.indexOf('</script', openEnd + 1);
    if (close < 0) {
      i = openEnd + 1;
      continue;
    }
    const closeEnd = source.indexOf('>', close);
    i = closeEnd < 0 ? source.length : closeEnd + 1;
  }
  return out;
}

/**
 * Drop every script tag that loads a file.
 * Repeat until the text stops changing: `<scrip` + a removed tag + `t src="…">` is a new
 * script tag, and one pass would leave it behind. A page that is still changing after
 * 32 passes is refused (empty), so a leftover outside script is never saved.
 */
export function stripOutsideScripts(html) {
  let source = String(html || '');
  for (let pass = 0; pass < 32; pass += 1) {
    const next = stripOutsideScriptsOnce(source);
    if (next === source) return source;
    source = next;
  }
  return '';
}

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
export async function generateWebsitePage(topic, ownerToken, { env, fetcher, signal, incoming, kind = 'website' }) {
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
  const prepare = kind === 'slides' ? prepareSlidesHtml : prepareWebsiteHtml;
  const html = response.ok && typeof body?.html === 'string' ? prepare(body.html) : '';
  if (!response.ok || !html) {
    if (response.status === 503 && typeof body?.error === 'string' && body.error.trim() && body.error.length <= 300) {
      return { error: noStore(body.error, 503) };
    }
    return { error: noStore(PAGE_ERROR, 502) };
  }
  return { html };
}
