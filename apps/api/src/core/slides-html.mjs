// Slides artifact: clean the model's HTML before it is saved (kind "slides", Make sheet "Slides" tile).
//
// The engine asks for one self-contained page: 5 to 10 <section> slides, CSS scroll-snap, no JavaScript and no
// outside file. The model output is untrusted, so this file removes what the prompt only asked it not to do:
//   - every <script> element (inline or not) and every inline event handler (onclick, onerror, ...);
//   - <iframe>, <object>, <embed>, <link>, <base>, <form> and <meta http-equiv>;
//   - every URL attribute that is not an in-page "#anchor" or an inline "data:image/" value;
//   - in CSS (<style> and style=""): @import, backslash escapes and url(...) that is not "#id" or "data:image/";
//   - any remaining http(s):// address, anywhere in the text.
// It rebuilds each tag from parsed attributes, repeats until the text stops changing, and returns '' (nothing is
// saved) when it cannot settle or when the result is not a 5 to 10 section HTML page. Pure function, no I/O.

export const SLIDES_HTML_MAX_BYTES = 100 * 1024;
export const SLIDES_MIN = 5;
export const SLIDES_MAX = 10;

const DROP_WITH_CONTENT = new Set(['script']);
const DROP_TAG = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'base', 'form', 'noscript']);
const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'srcset', 'data', 'xlink:href', 'background', 'ping', 'cite', 'longdesc', 'manifest', 'codebase']);
const SAFE_URL = /^(#[\w-]*|data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,])/i;

function cleanCss(css, website = false) {
  let out = String(css || '').replace(/\\/g, '');
  out = out.replace(/@import\b[^;]*;?/gi, '');
  if (website) out = out.replace(/expression\s*\([^)]*\)/gi, '');
  out = out.replace(/url\s*\(\s*(["']?)([^)"']*)\1\s*\)/gi, (match, _q, value) => (SAFE_URL.test(value.trim()) ? match : 'none'));
  out = out.replace(/(?:image-set|src|expression|-moz-binding|behavior)\s*\(/gi, 'none(');
  return out;
}

function parseTag(raw) {
  // raw is "<name ...>" or "<name .../>". Returns { name, attrs, closing }.
  const closing = raw.startsWith('</');
  let i = closing ? 2 : 1;
  let name = '';
  while (i < raw.length && /[A-Za-z0-9:-]/.test(raw[i])) name += raw[i++];
  const attrs = [];
  while (i < raw.length) {
    while (i < raw.length && /[\s/]/.test(raw[i])) i += 1;
    if (i >= raw.length || raw[i] === '>') break;
    let attr = '';
    while (i < raw.length && !/[\s/=>]/.test(raw[i])) attr += raw[i++];
    if (!attr) { i += 1; continue; }
    while (i < raw.length && /\s/.test(raw[i])) i += 1;
    let value = '';
    if (raw[i] === '=') {
      i += 1;
      while (i < raw.length && /\s/.test(raw[i])) i += 1;
      const quote = raw[i];
      if (quote === '"' || quote === "'") {
        const end = raw.indexOf(quote, i + 1);
        value = raw.slice(i + 1, end < 0 ? raw.length : end);
        i = end < 0 ? raw.length : end + 1;
      } else {
        while (i < raw.length && !/[\s>]/.test(raw[i])) value += raw[i++];
      }
    }
    attrs.push([attr, value]);
  }
  return { name: name.toLowerCase(), attrs, closing };
}

function cleanViewportContent(value) {
  const kept = [];
  for (const rawToken of String(value || '').split(/[,;]/)) {
    const token = rawToken.trim();
    if (!token) continue;
    const eq = token.indexOf('=');
    const key = (eq < 0 ? token : token.slice(0, eq)).trim().toLowerCase();
    const rawVal = eq < 0 ? '' : token.slice(eq + 1).trim();
    const lowerVal = rawVal.toLowerCase();
    if (key === 'user-scalable') {
      if (lowerVal === '' || lowerVal === 'no' || lowerVal === 'false') continue;
      const num = Number(rawVal);
      if (Number.isFinite(num) && num < 1) continue;
    } else if (key === 'maximum-scale') {
      const num = rawVal === '' ? NaN : Number(rawVal);
      if (!Number.isFinite(num) || num < 2) continue;
    }
    kept.push(token);
  }
  return kept.join(', ');
}

function rebuildTag(tag, website = false) {
  const kept = [];
  const seen = new Set();
  const isViewportMeta = tag.name === 'meta'
    && tag.attrs.some(([n, v]) => n.toLowerCase() === 'name' && v.trim().toLowerCase() === 'viewport');
  let safeAnchorHref = false;
  for (const [attrName, value] of tag.attrs) {
    const lower = attrName.toLowerCase();
    if (!/^[a-z_:][a-z0-9_:.-]*$/.test(lower)) continue;
    if (lower.startsWith('on') || lower === 'srcdoc' || lower === 'xmlns' || lower.startsWith('xmlns:')) continue;
    if (website && tag.name === 'a' && (lower === 'rel' || lower === 'target')) continue;
    if (website && tag.name === 'a' && lower === 'href') {
      const href = value.trim();
      if (!(/^#[\w-]*$/.test(href) || /^https:\/\//i.test(href)) || seen.has(lower)) continue;
      seen.add(lower);
      safeAnchorHref = true;
      kept.push([lower, value]);
      continue;
    }
    if (URL_ATTRS.has(lower) && !SAFE_URL.test(value.trim())) continue;
    if (website && tag.name === 'a') {
      if (seen.has(lower)) continue;
      seen.add(lower);
    }
    if (isViewportMeta && lower === 'content') {
      const cleaned = cleanViewportContent(value);
      if (cleaned) kept.push([lower, cleaned]);
    } else if (lower === 'style') {
      kept.push([lower, cleanCss(value, website)]);
    } else {
      kept.push([lower, value]);
    }
  }
  if (website && tag.name === 'a' && safeAnchorHref) kept.push(['rel', 'noopener noreferrer'], ['target', '_blank']);
  const text = kept.map(([n, v]) => ` ${n}="${v.replace(/"/g, '&quot;')}"`).join('');
  return `<${tag.name}${text}>`;
}

/** Closing index (just after '>') of the tag that starts at `start`, honouring quotes. -1 when it never closes. */
function tagEnd(source, start) {
  let quote = '';
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') return i + 1;
  }
  return -1;
}

function sanitizeOnce(source, website = false) {
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    const lt = source.indexOf('<', i);
    if (lt < 0) { out += source.slice(i); break; }
    out += source.slice(i, lt);
    const next = source[lt + 1] || '';
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      i = end < 0 ? source.length : end + 3;
      continue;
    }
    if (next === '!' || next === '?') {
      // <!doctype html> is kept in one fixed form; any other declaration is dropped.
      const end = tagEnd(source, lt);
      if (end < 0) break;
      if (/^<!doctype\s+html\s*>$/i.test(source.slice(lt, end))) out += '<!DOCTYPE html>';
      i = end;
      continue;
    }
    if (!/[A-Za-z/]/.test(next) || (next === '/' && !/[A-Za-z]/.test(source[lt + 2] || ''))) {
      out += '&lt;';
      i = lt + 1;
      continue;
    }
    const end = tagEnd(source, lt);
    if (end < 0) break; // a tag that never closes is dropped with the rest of the text
    const tag = parseTag(source.slice(lt, end));
    i = end;
    if (!tag.name) continue;
    if (tag.closing) {
      if (!DROP_WITH_CONTENT.has(tag.name) && !DROP_TAG.has(tag.name)) out += `</${tag.name}>`;
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag.name)) {
      const close = lower.indexOf(`</${tag.name}`, i);
      if (close < 0) { i = source.length; break; }
      const closeEnd = source.indexOf('>', close);
      i = closeEnd < 0 ? source.length : closeEnd + 1;
      continue;
    }
    if (DROP_TAG.has(tag.name)) continue;
    if (tag.name === 'meta' && tag.attrs.some(([n]) => n.toLowerCase() === 'http-equiv')) continue;
    out += rebuildTag(tag, website);
    if (tag.name === 'style') {
      const close = lower.indexOf('</style', i);
      const cssEnd = close < 0 ? source.length : close;
      out += cleanCss(source.slice(i, cssEnd), website);
      i = cssEnd;
    }
  }
  return out;
}

/** Sanitizer only: the cleaned text, repeated until stable. '' when it never settles. */
export function sanitizeSlidesHtml(html) {
  let source = String(html || '');
  for (let pass = 0; pass < 8; pass += 1) {
    const next = sanitizeOnce(source).replace(/https?:\/\/[^\s"'<>)]*/gi, '');
    if (next === source) return /<script|https?:\/\//i.test(next) ? '' : next;
    source = next;
  }
  return '';
}

/** Sanitizer only: scripts, active attributes, unsafe URLs and embedded content are removed. */
export function sanitizeWebsiteHtml(html) {
  let source = String(html || '');
  for (let pass = 0; pass < 8; pass += 1) {
    const next = sanitizeOnce(source, true);
    if (next === source) return next;
    source = next;
  }
  return '';
}

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** Validates and sanitizes slides HTML, returning `{ html }` or `{ html: '', error }`. */
export function validateSlidesHtml(raw) {
  const cleaned = sanitizeSlidesHtml(unwrapHtmlFence(raw)).trim();
  if (!/<html[\s>]|<body[\s>]/i.test(cleaned)) {
    return { html: '', error: 'Slides HTML must include <html> or <body> document tags.' };
  }
  if (Buffer.byteLength(cleaned, 'utf8') > SLIDES_HTML_MAX_BYTES) {
    return { html: '', error: `Slides HTML exceeds the ${Math.round(SLIDES_HTML_MAX_BYTES / 1024)} KB size limit.` };
  }
  const slides = (cleaned.match(/<section[\s>]/gi) || []).length;
  if (slides < SLIDES_MIN || slides > SLIDES_MAX) {
    return { html: '', error: `Slides HTML must contain between ${SLIDES_MIN} and ${SLIDES_MAX} <section> slides (found ${slides}).` };
  }
  return { html: cleaned };
}

/** Fence off, cleaned, 5 to 10 slides, at most SLIDES_HTML_MAX_BYTES. '' means nothing may be saved. */
export function prepareSlidesHtml(raw) {
  return validateSlidesHtml(raw).html;
}
