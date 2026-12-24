import { normalizeHtmlMetadata, sanitizeWebsiteHtml } from './slides-html.mjs';

export const WEBSITE_HTML_MAX_BYTES = 60 * 1024;

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function capUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  const cut = text.slice(0, low);
  const last = cut.lastIndexOf('>');
  return last > 0 ? cut.slice(0, last + 1) : cut;
}

/** Fence off, sanitize, normalize metadata, then cap at WEBSITE_HTML_MAX_BYTES. Empty when it is not an HTML page. */
export function prepareWebsiteHtml(raw, options = {}) {
  const cleaned = sanitizeWebsiteHtml(unwrapHtmlFence(raw)).trim();
  if (!/<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(cleaned)) return '';
  const normalized = normalizeHtmlMetadata(cleaned, {
    title: options?.title,
    defaultLang: options?.defaultLang,
    fallbackTitle: 'Untitled page',
  }).trim();
  const capped = capUtf8(normalized, WEBSITE_HTML_MAX_BYTES).trim();
  return /<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(capped) ? capped : '';
}