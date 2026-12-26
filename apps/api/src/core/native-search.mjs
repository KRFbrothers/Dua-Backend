// Provider-native web search (Phase 2) and the citations it returns. Request building lives in
// adapters.mjs; this module decides which search runs and turns citations into Dua sources.
//
// Official tool names (verified against provider docs, Oct 2026):
//   Gemini generateContent: tools: [{ google_search: {} }]  -> candidates[].groundingMetadata.groundingChunks[].web {uri,title}
//   xAI Responses:          tools: [{ type: 'web_search' }, { type: 'x_search' }] -> output_text annotations (url_citation) + response.citations
//   OpenAI Responses:       tools: [{ type: 'web_search' }] -> output_text annotations (url_citation {url,title})
import { isStrictOff, isStrictOn } from './env-config.mjs';
import { searchConfiguration } from './search.mjs';

/** Native search per provider; Claude and Kimi use the Brave fallback. */
export const NATIVE_SEARCH = Object.freeze({ Dua: 'google_search', Gemini: 'google_search', ChatGPT: 'web_search', Grok: 'web_search' });
export const MAX_SOURCES = 10;
export const MAX_QUERIES = 5;
export const MAX_CITATIONS = 50;
export const MAX_CITATION_TEXT_CHARS = 300;
export const MAX_SNIPPET_CHARS = 400;
export const MAX_STORED_SOURCES_BYTES = 65536;

/** Providers that can search natively with this configuration (DUA_NATIVE_SEARCH=0 turns all off, <PREFIX>_NATIVE_SEARCH=0 one). */
export function nativeSearchProviders(env = {}, definitions = []) {
  if (isStrictOff(env.DUA_NATIVE_SEARCH)) return [];
  return definitions.filter(provider => NATIVE_SEARCH[provider.name] && !isStrictOff(env[provider.prefix + '_NATIVE_SEARCH'])).map(provider => provider.name);
}
/** X search (Grok only) is opt-in per message; DUA_X_SEARCH=0 removes it entirely. */
export const xSearchAvailable = (env = {}) => !isStrictOff(env.DUA_X_SEARCH);
export const preferBrave = (env = {}) => isStrictOn(env.DUA_SEARCH_PREFER_BRAVE) && searchConfiguration(env).configured;

/**
 * Which search a chat request uses: {native, brave, x}. `native` adds the provider's own search tool,
 * `brave` keeps the Phase 1 path (Brave results as untrusted context), `x` adds xAI x_search.
 */
export function searchPlan(provider, data, env = {}, definitions = []) {
  const x = data.xSearch === true && provider.name === 'Grok' && xSearchAvailable(env);
  if (data.web !== 'search') return { native: false, brave: false, x };
  const native = nativeSearchProviders(env, definitions).includes(provider.name) && !preferBrave(env);
  return { native, brave: !native, x };
}

function safeUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || !url.hostname.includes('.')) return null;
    return url.href;
  } catch { return null; }
}
const clean = (value, limit) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit) : '';
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const host = url => new URL(url).hostname.replace(/^www\./, '');

function addQuery(state, query) {
  const text = clean(query, 200);
  if (!text) return;
  state.queries ||= [];
  if (!state.queries.includes(text) && state.queries.length < MAX_QUERIES) state.queries.push(text);
}

function addCitationSpan(state, start, end, urls, text = '') {
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end < start) return;
  const normalizedUrls = [...new Set((urls || []).map(safeUrl).filter(Boolean))];
  if (!normalizedUrls.length) return;
  state.citationSpans ||= [];
  const existing = state.citationSpans.find(span => span.start === start && span.end === end);
  if (existing) {
    for (const url of normalizedUrls) {
      if (!existing.urls.includes(url)) existing.urls.push(url);
    }
    if (!existing.text && text) existing.text = text;
    return;
  }
  if (state.citationSpans.length >= MAX_CITATIONS * 2) return;
  state.citationSpans.push({ start, end, urls: normalizedUrls, ...(text ? { text } : {}) });
}

/** Adds one provider citation to `state.citations` (deduplicated by URL, capped). Returns the normalized URL or null. */
export function addCitation(state, url, title) {
  const href = safeUrl(url);
  if (!href) return null;
  state.citations ||= [];
  if (!state.citations.some(item => item.url === href) && state.citations.length < MAX_SOURCES * 3) {
    state.citations.push({ url: href, title: clean(title, 200) });
  }
  return href;
}

/** Records one OpenAI/xAI `url_citation` annotation (URL, title, and optional start_index/end_index span). */
export function addUrlCitation(state, annotation) {
  if (annotation?.type !== 'url_citation') return;
  const href = addCitation(state, annotation.url, annotation.title);
  if (!href) return;
  if (Number.isSafeInteger(annotation.start_index) && Number.isSafeInteger(annotation.end_index)) {
    addCitationSpan(state, annotation.start_index, annotation.end_index, [href]);
  }
}

/** Collects url_citation annotations and search queries from a Responses output array (OpenAI and xAI). */
export function addOutputCitations(state, output) {
  for (const item of Array.isArray(output) ? output : []) {
    if (item?.type === 'web_search_call') {
      addQuery(state, item?.action?.query || item?.query);
      continue;
    }
    if (item?.type !== 'message') continue;
    for (const part of Array.isArray(item.content) ? item.content : []) {
      for (const annotation of Array.isArray(part?.annotations) ? part.annotations : []) {
        addUrlCitation(state, annotation);
      }
    }
  }
}

export function addGroundingCitations(state, metadata) {
  if (!metadata || typeof metadata !== 'object') return;
  const chunkUrls = [];
  for (const chunk of Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : []) {
    chunkUrls.push(addCitation(state, chunk?.web?.uri, chunk?.web?.title));
  }
  if (Array.isArray(metadata.webSearchQueries)) {
    for (const query of metadata.webSearchQueries) addQuery(state, query);
  }
  if (Array.isArray(metadata.groundingSupports)) {
    for (const support of metadata.groundingSupports) {
      const segment = support?.segment;
      const end = segment?.endIndex;
      const start = segment?.startIndex ?? 0;
      if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end) || end < start) continue;
      const indices = Array.isArray(support?.groundingChunkIndices) ? support.groundingChunkIndices : [];
      const urls = indices.map(index => Number.isSafeInteger(index) ? chunkUrls[index] : null).filter(Boolean);
      if (!urls.length) continue;
      addCitationSpan(state, start, end, urls, clean(segment?.text, MAX_CITATION_TEXT_CHARS));
    }
  }
}

/** Records the engine's `sources` event ({sources, queries, citations} with source ids) as provider citations. */
export function addEngineSources(state, event) {
  const urls = new Map();
  for (const source of Array.isArray(event?.sources) ? event.sources : []) {
    const href = addCitation(state, source?.url, source?.title);
    if (href) urls.set(source.id, href);
  }
  for (const query of Array.isArray(event?.queries) ? event.queries : []) addQuery(state, query);
  for (const span of Array.isArray(event?.citations) ? event.citations : []) {
    const ids = Array.isArray(span?.sourceIds) ? span.sourceIds : [];
    addCitationSpan(state, span?.start, span?.end, ids.map(id => urls.get(id)), clean(span?.text, MAX_CITATION_TEXT_CHARS));
  }
}

/**
 * Provider citations -> Dua sources [{id,title,url,domain}]. Gemini returns Google redirect URLs
 * whose title is the site's domain; xAI titles are citation numbers, so the host is used instead.
 */
export function citationSources(citations = []) {
  return citations.slice(0, MAX_SOURCES).map((citation, index) => {
    const urlHost = host(citation.url);
    const titleDomain = DOMAIN.test(citation.title) ? citation.title.toLowerCase().replace(/^www\./, '') : null;
    const redirect = urlHost === 'vertexaisearch.cloud.google.com';
    const domain = redirect && titleDomain ? titleDomain : urlHost;
    const numeric = /^\d{1,3}$/.test(citation.title);
    const xPost = /^(?:x|twitter)\.com$/.test(urlHost);
    const title = !citation.title || numeric ? (xPost ? 'Post on X' : domain) : citation.title;
    return { id: index + 1, title, url: citation.url, domain };
  });
}

/** Resolves accumulated provider state into normalized `{ sources, queries, citations }`. */
export function resolveCitations(state = {}) {
  const sources = citationSources(state.citations || []);
  const urlToId = new Map(sources.map(source => [source.url, source.id]));
  const queries = Array.isArray(state.queries) ? state.queries.slice(0, MAX_QUERIES) : [];
  const citations = [];
  for (const span of Array.isArray(state.citationSpans) ? state.citationSpans : []) {
    if (citations.length >= MAX_CITATIONS) break;
    const sourceIds = [...new Set((span.urls || []).map(url => urlToId.get(url)).filter(Boolean))].sort((a, b) => a - b);
    if (!sourceIds.length) continue;
    citations.push({ start: span.start, end: span.end, sourceIds, ...(span.text ? { text: span.text } : {}) });
  }
  return { sources, queries, citations };
}

/** Normalizes and size-caps structured `{ sources, queries, citations }` for `dua_messages.sources` JSONB storage. */
export function normalizeStoredSources(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (!Array.isArray(payload.sources) || !payload.sources.length) return null;
  const sources = payload.sources.slice(0, MAX_SOURCES).map((item, index) => {
    const url = safeUrl(item?.url);
    if (!url) return null;
    const domain = clean(item?.domain, 253) || sourceDomain(url);
    const title = clean(item?.title, 200) || domain || 'Source';
    const snippet = clean(item?.snippet, MAX_SNIPPET_CHARS);
    return { id: Number.isSafeInteger(item?.id) && item.id > 0 ? item.id : index + 1, title, url, domain, ...(snippet ? { snippet } : {}) };
  }).filter(Boolean);
  if (!sources.length) return null;
  const validIds = new Set(sources.map(source => source.id));
  const queries = [...new Set((Array.isArray(payload.queries) ? payload.queries : []).map(q => clean(q, 200)).filter(Boolean))].slice(0, MAX_QUERIES);
  const citations = [];
  for (const span of Array.isArray(payload.citations) ? payload.citations : []) {
    if (citations.length >= MAX_CITATIONS) break;
    if (!Number.isSafeInteger(span?.start) || span.start < 0 || !Number.isSafeInteger(span?.end) || span.end < span.start) continue;
    const sourceIds = [...new Set((Array.isArray(span?.sourceIds) ? span.sourceIds : []).filter(id => validIds.has(id)))].sort((a, b) => a - b);
    if (!sourceIds.length) continue;
    const text = clean(span?.text, MAX_CITATION_TEXT_CHARS);
    citations.push({ start: span.start, end: span.end, sourceIds, ...(text ? { text } : {}) });
  }
  const result = { sources, queries, citations };
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= MAX_STORED_SOURCES_BYTES) return result;
  const withoutSpans = { sources, queries, citations: [] };
  if (Buffer.byteLength(JSON.stringify(withoutSpans), 'utf8') <= MAX_STORED_SOURCES_BYTES) return withoutSpans;
  const compactSources = sources.map(({ snippet: _snippet, ...rest }) => rest);
  const compact = { sources: compactSources, queries, citations: [] };
  return Buffer.byteLength(JSON.stringify(compact), 'utf8') <= MAX_STORED_SOURCES_BYTES ? compact : null;
}

export const sourceDomain = url => { try { return host(url); } catch { return ''; } };
