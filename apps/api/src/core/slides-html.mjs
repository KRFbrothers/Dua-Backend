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
export const SVG_MAX_BYTES = 200_000;

const SVG_DROP_WITH_CONTENT = new Set([
  'script', 'math', 'foreignobject', 'template', 'noscript', 'noembed', 'noframes',
  'iframe', 'object', 'embed', 'applet', 'xmp', 'plaintext',
]);
const DROP_WITH_CONTENT = new Set(['svg', ...SVG_DROP_WITH_CONTENT]);
const NESTABLE_DROP_TAGS = new Set(['svg', 'math', 'foreignobject', 'template', 'object', 'applet']);
const BLOCKED_HTML_TAG = /<(script|svg|math|foreignobject|template|noscript|noembed|noframes|iframe|object|embed|applet|xmp|plaintext)\b/i;
const BLOCKED_SVG_TAG = /<(script|math|foreignobject|template|noscript|noembed|noframes|iframe|object|embed|applet|xmp|plaintext)\b|\bsrcdoc\b/i;
const RCDATA_TAGS = new Set(['title', 'textarea']);
const DROP_TAG = new Set([
  'frame', 'frameset', 'link', 'base', 'form',
  'animate', 'animatemotion', 'animatetransform', 'set', 'mpath', 'use', 'handler', 'listener',
]);
const SVG_DROP_TAG = new Set(['frame', 'frameset', 'link', 'base', 'form', 'meta', 'handler', 'listener', 'mpath']);
const SVG_ANIMATION_TAGS = new Set(['animate', 'set', 'animatetransform', 'animatemotion', 'animatecolor']);
const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'poster', 'srcset', 'data', 'xlink:href', 'background', 'ping', 'cite', 'longdesc', 'manifest', 'codebase']);
const SAFE_URL = /^(#[\w-]*|data:image\/(png|jpe?g|gif|webp)[;,])/i;
const BCP47_LANG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/;

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeLang(value, fallback = 'en') {
  const trimmed = String(value || '').trim();
  return BCP47_LANG.test(trimmed) ? trimmed : fallback;
}
const SAFE_SVG_URL = /^(#[\w-]+|data:image\/(png|jpe?g|gif|webp)[;,])/i;
const SAFE_SVG_FRAGMENT = /^#[\w-]+$/;
const UNSAFE_SVG_ANIM_VALUE = /(?:javascript:|vbscript:|data:|https?:|\/\/|url\s*\(|expression\s*\()/i;
const SVG_XMLNS_ALLOWED = new Map([
  ['xmlns', 'http://www.w3.org/2000/svg'],
  ['xmlns:xlink', 'http://www.w3.org/1999/xlink'],
]);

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

function cleanCss(css, { website = false, svg = false } = {}) {
  const safeUrl = svg ? SAFE_SVG_URL : SAFE_URL;
  let out = String(css || '').replace(/\\/g, '');
  out = out.replace(/<\/\s*style\b/gi, '');
  out = out.replace(/</g, '');
  out = out.replace(/@import\b[^;]*;?/gi, '');
  if (website || svg) out = out.replace(/expression\s*\([^)]*\)/gi, '');
  out = out.replace(/url\s*\(\s*(["']?)([^)"']*)\1\s*\)/gi, (match, _q, value) => (safeUrl.test(value.trim()) ? match : 'none'));
  out = out.replace(/(?:image-set|src|expression|-moz-binding|behavior)\s*\(/gi, 'none(');
  return out;
}

function parseTag(raw) {
  // raw is "<name ...>" or "<name .../>". Returns { name, rawName, attrs, closing, selfClosing }.
  const closing = raw.startsWith('</');
  const selfClosing = !closing && /\/\s*>$/.test(raw);
  let i = closing ? 2 : 1;
  let rawName = '';
  while (i < raw.length && /[A-Za-z0-9:-]/.test(raw[i])) rawName += raw[i++];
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
  return { name: rawName.toLowerCase(), rawName, attrs, closing, selfClosing };
}

function isUnsafeSvgUse(tag) {
  if (tag.name !== 'use') return false;
  for (const [attrName, value] of tag.attrs) {
    const lower = attrName.toLowerCase();
    if ((lower === 'href' || lower === 'xlink:href') && !SAFE_SVG_FRAGMENT.test(value.trim())) return true;
  }
  return false;
}

function isUnsafeSvgAnimation(tag) {
  if (!SVG_ANIMATION_TAGS.has(tag.name)) return false;
  let hasAttrName = false;
  for (const [attrName, value] of tag.attrs) {
    const lower = attrName.toLowerCase();
    const trimmed = value.trim();
    if (lower === 'attributename') {
      hasAttrName = true;
      const target = trimmed.toLowerCase();
      if (!target || !/^[a-z][a-z0-9:_-]*$/.test(target)) return true;
      if (target.startsWith('on') || target === 'style' || target === 'srcdoc' || target === 'xmlns' || target.startsWith('xmlns:') || URL_ATTRS.has(target) || target.endsWith(':href')) {
        return true;
      }
    }
    if ((lower === 'from' || lower === 'to' || lower === 'by' || lower === 'values' || lower === 'path') && UNSAFE_SVG_ANIM_VALUE.test(trimmed)) {
      return true;
    }
  }
  if ((tag.name === 'animate' || tag.name === 'set') && !hasAttrName) return true;
  return false;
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

function rebuildTag(tag, { website = false, svg = false } = {}) {
  const kept = [];
  const seen = new Set();
  const isViewportMeta = tag.name === 'meta'
    && tag.attrs.some(([n, v]) => n.toLowerCase() === 'name' && v.trim().toLowerCase() === 'viewport');
  let externalAnchorHref = false;
  const safeUrl = svg ? SAFE_SVG_URL : SAFE_URL;
  for (const [attrName, value] of tag.attrs) {
    const lower = attrName.toLowerCase();
    if (!/^[a-z_:][a-z0-9_:.-]*$/.test(lower)) continue;
    if (lower.startsWith('on') || lower === 'srcdoc') continue;
    if (lower === 'xmlns' || lower.startsWith('xmlns:')) {
      if (svg && tag.name === 'svg' && SVG_XMLNS_ALLOWED.get(lower) === value.trim() && !seen.has(lower)) {
        seen.add(lower);
        kept.push([lower, value.trim()]);
      }
      continue;
    }
    if (website && tag.name === 'a' && (lower === 'rel' || lower === 'target')) continue;
    if (website && tag.name === 'a' && lower === 'href') {
      const href = value.trim();
      const isHashHref = /^#[\w-]*$/.test(href);
      const isExternalHref = /^https:\/\//i.test(href);
      if ((!isHashHref && !isExternalHref) || seen.has(lower)) continue;
      seen.add(lower);
      if (isExternalHref) externalAnchorHref = true;
      kept.push([lower, value]);
      continue;
    }
    if (URL_ATTRS.has(lower) && !safeUrl.test(value.trim())) continue;
    if (website && tag.name === 'a') {
      if (seen.has(lower)) continue;
      seen.add(lower);
    }
    const outName = svg ? attrName : lower;
    if (isViewportMeta && lower === 'content') {
      const cleaned = cleanViewportContent(value);
      if (cleaned) kept.push([lower, cleaned]);
    } else if (lower === 'style') {
      kept.push([outName, cleanCss(decodeBasicEntities(value), { website, svg })]);
    } else if (svg && /url\s*\(/i.test(decodeBasicEntities(value))) {
      kept.push([outName, cleanCss(decodeBasicEntities(value), { svg: true })]);
    } else {
      kept.push([outName, value]);
    }
  }
  if (!svg && tag.name === 'img' && !kept.some(([n]) => n === 'src')) {
    const alt = kept.find(([n]) => n === 'alt')?.[1]?.trim() || '';
    return alt ? escapeHtml(alt) : '';
  }
  if (website && tag.name === 'a' && externalAnchorHref) kept.push(['rel', 'noopener noreferrer'], ['target', '_blank']);
  const text = kept.map(([n, v]) => ` ${n}="${escapeAttr(v)}"`).join('');
  const tagName = svg ? tag.rawName : tag.name;
  const suffix = svg && tag.selfClosing ? '/>' : '>';
  return `<${tagName}${text}${suffix}`;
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

/** Start index of the matching closing tag `</tagName` for nestable container tags, or -1 if unclosed. */
function findNestedClose(lower, tagName, fromIndex) {
  const openNeedle = `<${tagName}`;
  let depth = 1;
  let pos = fromIndex;
  while (pos < lower.length) {
    let openIdx = lower.indexOf(openNeedle, pos);
    while (openIdx >= 0) {
      const after = lower[openIdx + openNeedle.length] || '';
      if (!after || /[\t\n\f\r />]/.test(after)) break;
      openIdx = lower.indexOf(openNeedle, openIdx + openNeedle.length);
    }
    const closeIdx = findRawClose(lower, tagName, pos);
    if (closeIdx < 0) return -1;
    if (openIdx >= 0 && openIdx < closeIdx) {
      const openEnd = tagEnd(lower, openIdx);
      if (openEnd < 0) return -1;
      if (!/\/\s*>$/.test(lower.slice(openIdx, openEnd))) depth += 1;
      pos = openEnd;
      continue;
    }
    depth -= 1;
    if (depth === 0) return closeIdx;
    pos = rawCloseEnd(lower, closeIdx);
  }
  return -1;
}

function sanitizeOnce(source, { website = false, svg = false } = {}) {
  const lower = source.toLowerCase();
  const dropWithContent = svg ? SVG_DROP_WITH_CONTENT : DROP_WITH_CONTENT;
  const dropTag = svg ? SVG_DROP_TAG : DROP_TAG;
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
      // <!doctype html> is kept in one fixed form for HTML; any other declaration is dropped.
      const end = tagEnd(source, lt);
      if (end < 0) break;
      if (!svg && /^<!doctype\s+html\s*>$/i.test(source.slice(lt, end))) out += '<!DOCTYPE html>';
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
      if (!dropWithContent.has(tag.name) && !dropTag.has(tag.name) && !RCDATA_TAGS.has(tag.name) && tag.name !== 'style') {
        out += `</${svg ? tag.rawName : tag.name}>`;
      }
      continue;
    }
    if (dropWithContent.has(tag.name)) {
      if (tag.name === 'plaintext') { i = source.length; break; }
      if (svg && tag.selfClosing) continue;
      const close = NESTABLE_DROP_TAGS.has(tag.name)
        ? findNestedClose(lower, tag.name, i)
        : findRawClose(lower, tag.name, i);
      if (close < 0) {
        if (tag.name === 'embed') continue;
        i = source.length;
        break;
      }
      i = rawCloseEnd(source, close);
      continue;
    }
    if (dropTag.has(tag.name)) continue;
    if (!svg && tag.name === 'meta' && tag.attrs.some(([n]) => n.toLowerCase() === 'http-equiv')) continue;
    if (svg && (isUnsafeSvgUse(tag) || isUnsafeSvgAnimation(tag))) {
      if (!tag.selfClosing) {
        const close = findRawClose(lower, tag.name, i);
        if (close >= 0) i = rawCloseEnd(source, close);
      }
      continue;
    }
    out += rebuildTag(tag, { website, svg });
    if (RCDATA_TAGS.has(tag.name) && !(svg && tag.selfClosing)) {
      const close = findRawClose(lower, tag.name, i);
      const textEnd = close < 0 ? source.length : close;
      out += source.slice(i, textEnd).replace(/</g, '&lt;').replace(/>/g, '&gt;');
      out += `</${svg ? tag.rawName : tag.name}>`;
      i = close < 0 ? source.length : rawCloseEnd(source, close);
      continue;
    }
    if (tag.name === 'style' && !(svg && tag.selfClosing)) {
      const close = findRawClose(lower, 'style', i);
      const cssEnd = close < 0 ? source.length : close;
      out += cleanCss(source.slice(i, cssEnd), { website, svg });
      out += `</${svg ? tag.rawName : 'style'}>`;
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
    if (next === source) return BLOCKED_HTML_TAG.test(next) || /https?:\/\//i.test(next) ? '' : next;
    source = next;
  }
  return '';
}

/** Sanitizer only: scripts, active attributes, unsafe URLs and embedded content are removed. */
export function sanitizeWebsiteHtml(html) {
  let source = String(html || '');
  for (let pass = 0; pass < 8; pass += 1) {
    const next = sanitizeOnce(source, { website: true });
    if (next === source) return BLOCKED_HTML_TAG.test(next) ? '' : next;
    source = next;
  }
  return '';
}

/** Sanitizer only for inline SVG markup: repeated until stable, '' when it never settles. */
export function sanitizeSvg(svg) {
  let source = String(svg || '');
  for (let pass = 0; pass < 8; pass += 1) {
    const next = sanitizeOnce(source, { svg: true });
    if (next === source) {
      return BLOCKED_SVG_TAG.test(next) ? '' : next;
    }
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
export function validateSlidesHtml(raw, options = {}) {
  const cleaned = sanitizeSlidesHtml(unwrapHtmlFence(raw)).trim();
  if (!/<html[\s>]|<body[\s>]/i.test(cleaned)) {
    return { html: '', error: 'Slides HTML must include <html> or <body> document tags.' };
  }
  const safeTitle = typeof options?.title === 'string'
    ? options.title.replace(/https?:\/\/[^\s"'<>)]*/gi, '')
    : '';
  const normalized = normalizeHtmlMetadata(cleaned, {
    title: safeTitle,
    defaultLang: options?.defaultLang,
    fallbackTitle: 'Untitled presentation',
  }).trim();
  if (Buffer.byteLength(normalized, 'utf8') > SLIDES_HTML_MAX_BYTES) {
    return { html: '', error: `Slides HTML exceeds the ${Math.round(SLIDES_HTML_MAX_BYTES / 1024)} KB size limit.` };
  }
  const slides = (normalized.match(/<section[\s>]/gi) || []).length;
  if (slides < SLIDES_MIN || slides > SLIDES_MAX) {
    return { html: '', error: `Slides HTML must contain between ${SLIDES_MIN} and ${SLIDES_MAX} <section> slides (found ${slides}).` };
  }
  return { html: normalized };
}
function findStartTag(html, tagName, fromIndex = 0) {
  const re = new RegExp(`<${tagName}(?=[\\s/>])`, 'gi');
  re.lastIndex = fromIndex;
  const match = re.exec(html);
  if (!match) return null;
  const end = tagEnd(html, match.index);
  if (end < 0) return null;
  return { start: match.index, end, raw: html.slice(match.index, end) };
}

/**
 * Ensures the HTML document has a valid <html lang="..."> attribute (WCAG 2.2 SC 3.1.1 / H57)
 * and a non-empty <title> inside <head> (WCAG 2.2 SC 2.4.2 / G88). Preserves valid existing values.
 */
export function normalizeHtmlMetadata(html, { title = '', defaultLang = 'en', fallbackTitle = 'Untitled page' } = {}) {
  let out = String(html || '');
  const lang = safeLang(defaultLang, 'en');
  const rawTitle = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim() : '';
  const escapedTitle = escapeHtml(rawTitle || fallbackTitle);

  let htmlTag = findStartTag(out, 'html');
  if (htmlTag) {
    const parsed = parseTag(htmlTag.raw);
    const existingLang = parsed.attrs.find(([n]) => n.toLowerCase() === 'lang')?.[1]?.trim() || '';
    if (!BCP47_LANG.test(existingLang)) {
      const attrs = parsed.attrs.filter(([n]) => n.toLowerCase() !== 'lang');
      attrs.push(['lang', lang]);
      const rebuilt = `<html${attrs.map(([n, v]) => ` ${n.toLowerCase()}="${escapeAttr(v)}"`).join('')}>`;
      out = out.slice(0, htmlTag.start) + rebuilt + out.slice(htmlTag.end);
      htmlTag = { start: htmlTag.start, end: htmlTag.start + rebuilt.length, raw: rebuilt };
    }
  } else {
    const doctype = out.match(/^\s*<!doctype\s+html\s*>/i);
    const open = `<html lang="${lang}">`;
    if (doctype) {
      const prefix = out.slice(0, doctype[0].length);
      const rest = out.slice(doctype[0].length);
      out = `${prefix}${open}${rest}</html>`;
      htmlTag = { start: prefix.length, end: prefix.length + open.length, raw: open };
    } else {
      out = `${open}${out}</html>`;
      htmlTag = { start: 0, end: open.length, raw: open };
    }
  }

  const headTag = findStartTag(out, 'head', htmlTag.end);
  if (headTag) {
    const closeHead = out.toLowerCase().indexOf('</head', headTag.end);
    const bodyTag = findStartTag(out, 'body', headTag.end);
    const headLimit = closeHead >= 0 ? closeHead : (bodyTag ? bodyTag.start : out.length);
    const headInner = out.slice(headTag.end, headLimit);
    const titleMatch = headInner.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      if (!titleMatch[1].trim()) {
        const titleStart = headTag.end + titleMatch.index;
        const titleEnd = titleStart + titleMatch[0].length;
        out = `${out.slice(0, titleStart)}<title>${escapedTitle}</title>${out.slice(titleEnd)}`;
      }
    } else if (closeHead >= 0) {
      out = `${out.slice(0, closeHead)}<title>${escapedTitle}</title>${out.slice(closeHead)}`;
    } else {
      out = `${out.slice(0, headTag.end)}<title>${escapedTitle}</title>${out.slice(headTag.end)}`;
    }
  } else {
    const bodyTag = findStartTag(out, 'body', htmlTag.end);
    const beforeBodyEnd = bodyTag ? bodyTag.start : out.length;
    const beforeBody = out.slice(htmlTag.end, beforeBodyEnd);
    const titleMatch = beforeBody.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i);
    if (titleMatch) {
      const titleStart = htmlTag.end + titleMatch.index;
      const titleEnd = titleStart + titleMatch[0].length;
      const titleElement = titleMatch[1].trim() ? titleMatch[0] : `<title>${escapedTitle}</title>`;
      out = `${out.slice(0, titleStart)}<head>${titleElement}</head>${out.slice(titleEnd)}`;
    } else {
      out = `${out.slice(0, htmlTag.end)}<head><title>${escapedTitle}</title></head>${out.slice(htmlTag.end)}`;
    }
  }

  return out;
}

function unwrapSvgFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:svg|xml)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** True when an image artifact's content looks like inline SVG / XML markup rather than a markdown link. */
export function isInlineSvg(raw) {
  const unwrapped = unwrapSvgFence(raw);
  return unwrapped.startsWith('<') || /<svg[\s>]/i.test(unwrapped);
}

/** Fence off, sanitized, bounded, and containing a valid <svg>...</svg> root. '' means nothing may be saved. */
export function prepareSvgContent(raw) {
  const cleaned = sanitizeSvg(unwrapSvgFence(raw)).trim();
  if (!cleaned) return '';
  if (Buffer.byteLength(cleaned, 'utf8') > SVG_MAX_BYTES) return '';
  if (!/^<svg[\s>]/i.test(cleaned) || (!/<\/svg>$/i.test(cleaned) && !/^<svg\b[^>]*\/>$/i.test(cleaned))) return '';
  return cleaned;
}

/** Fence off, cleaned, normalized metadata, 5 to 10 slides, at most SLIDES_HTML_MAX_BYTES. '' means nothing may be saved. */
export function prepareSlidesHtml(raw, options = {}) {
  return validateSlidesHtml(raw, options).html;
}
