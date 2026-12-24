import { sanitizeWebsiteHtml } from './slides-html.mjs';

export const WEBSITE_HTML_MAX_BYTES = 60 * 1024;

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function sliceUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0) {
    const code = text.charCodeAt(low - 1);
    if (code >= 0xd800 && code <= 0xdbff) low -= 1;
  }
  return text.slice(0, low);
}

function lastMatchIndex(text, pattern) {
  let last = -1;
  for (const match of text.matchAll(pattern)) last = match.index;
  return last;
}

function closeUnclosedBlocks(html, maxBytes) {
  let out = html;
  for (const name of ['title', 'textarea', 'style']) {
    const lastOpen = lastMatchIndex(out, new RegExp(`<${name}(?=[\\s>])`, 'gi'));
    if (lastOpen < 0) continue;
    const lastClose = lastMatchIndex(out, new RegExp(`</${name}>`, 'gi'));
    if (lastOpen <= lastClose) continue;
    const closeTag = `</${name}>`;
    const openEnd = out.indexOf('>', lastOpen);
    if (openEnd < 0) {
      out = out.slice(0, lastOpen);
      continue;
    }
    const budget = maxBytes - Buffer.byteLength(closeTag, 'utf8');
    const trimmed = sliceUtf8(out, budget);
    out = trimmed.length <= openEnd ? out.slice(0, lastOpen) : trimmed + closeTag;
  }
  return out;
}

function capUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const cut = sliceUtf8(text, maxBytes);
  const last = cut.lastIndexOf('>');
  const bounded = last > 0 ? cut.slice(0, last + 1) : cut;
  return closeUnclosedBlocks(bounded, maxBytes);
}

/** Fence off, sanitize, then cap at WEBSITE_HTML_MAX_BYTES. Empty when it is not an HTML page. */
export function prepareWebsiteHtml(raw) {
  const cleaned = sanitizeWebsiteHtml(unwrapHtmlFence(raw)).trim();
  if (!/<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(cleaned)) return '';
  const capped = capUtf8(cleaned, WEBSITE_HTML_MAX_BYTES).trim();
  return /<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(capped) ? capped : '';
}