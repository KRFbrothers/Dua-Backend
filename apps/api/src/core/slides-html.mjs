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

const DROP_WITH_CONTENT = new Set(['script', 'iframe', 'noembed', 'noframes', 'xmp', 'plaintext', 'noscript']);
const RCDATA_TAGS = new Set(['title', 'textarea']);
const DROP_TAG = new Set([
  'frame', 'frameset', 'object', 'embed', 'applet', 'link', 'base', 'form',
  'animate', 'animatemotion', 'animatetransform', 'set', 'mpath', 'foreignobject', 'use', 'handler',
]);
const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'srcset', 'data', 'xlink:href', 'background', 'ping', 'cite', 'longdesc', 'manifest', 'codebase']);
const SAFE_URL = /^(#[\w-]*|data:image\/(png|jpe?g|gif|webp)[;,])/i;

function decodeBasicEntities(value) {
  return String(value || '')
    .replace(/&#(\d+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&(quot|apos|lt|gt|amp);/gi, (m, name) => ({
      quot: '"',
      apos: "'",
      lt: '<',
      gt: '>',
      amp: '&',
    }[name.toLowerCase()] || m));
}

function escapeAttr(value) {
  return String(value)
    .replace(/&(?!#(?:\d+|x[0-9a-f]+);|[a-z][a-z0-9]+;)/gi, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function cleanCss(css, website = false) {
  let out = String(css || '').replace(/\\/g, '');
  out = out.replace(/<\/\s*style\b/gi, '');
  out = out.replace(/<(?=[a-z/!?])/gi, '&lt;');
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
      kept.push([lower, cleanCss(decodeBasicEntities(value), website)]);
    } else {
      kept.push([lower, value]);
    }
  }
  if (website && tag.name === 'a' && safeAnchorHref) kept.push(['rel', 'noopener noreferrer'], ['target', '_blank']);
  const text = kept.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join('');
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

/** Start index of the next HTML5 closing tag `</tagName` followed by whitespace, '/', '>', or EOF. */
function findRawClose(lower, tagName, fromIndex) {
  const needle = `</${tagName}`;
  let pos = fromIndex;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) return -1;
    const after = lower[idx + needle.length] || '';
    if (!after || /[\t\n\f\r />]/.test(after)) return idx;
    pos = idx + needle.length;
  }
  return -1;
}

function rawCloseEnd(source, close) {
  const end = tagEnd(source, close);
  return end < 0 ? source.length : end;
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
      if (!DROP_WITH_CONTENT.has(tag.name) && !DROP_TAG.has(tag.name) && !RCDATA_TAGS.has(tag.name) && tag.name !== 'style') {
        out += `</${tag.name}>`;
      }
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag.name)) {
      if (tag.name === 'plaintext') { i = source.length; break; }
      const close = findRawClose(lower, tag.name, i);
      if (close < 0) { i = source.length; break; }
      i = rawCloseEnd(source, close);
      continue;
    }
    if (DROP_TAG.has(tag.name)) continue;
    if (tag.name === 'meta' && tag.attrs.some(([n]) => n.toLowerCase() === 'http-equiv')) continue;
    out += rebuildTag(tag, website);
    if (RCDATA_TAGS.has(tag.name)) {
      const close = findRawClose(lower, tag.name, i);
      const textEnd = close < 0 ? source.length : close;
      out += source.slice(i, textEnd).replace(/</g, '&lt;').replace(/>/g, '&gt;');
      out += `</${tag.name}>`;
      i = close < 0 ? source.length : rawCloseEnd(source, close);
      continue;
    }
    if (tag.name === 'style') {
      const close = findRawClose(lower, 'style', i);
      const cssEnd = close < 0 ? source.length : close;
      out += cleanCss(source.slice(i, cssEnd), website);
      out += '</style>';
      i = close < 0 ? source.length : rawCloseEnd(source, close);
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

/** Fence off, cleaned, 5 to 10 slides, at most SLIDES_HTML_MAX_BYTES. '' means nothing may be saved. */
export function prepareSlidesHtml(raw) {
  const cleaned = sanitizeSlidesHtml(unwrapHtmlFence(raw)).trim();
  if (!/<html[\s>]|<body[\s>]/i.test(cleaned)) return '';
  if (Buffer.byteLength(cleaned, 'utf8') > SLIDES_HTML_MAX_BYTES) return '';
  const slides = (cleaned.match(/<section[\s>]/gi) || []).length;
  return slides >= SLIDES_MIN && slides <= SLIDES_MAX ? cleaned : '';
}
