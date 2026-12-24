import { sanitizeWebsiteHtml } from './slides-html.mjs';

export const WEBSITE_HTML_MAX_BYTES = 100 * 1024;
export const WEBSITE_HTML_TOO_LARGE_ERROR = 'The page exceeds the 100 KB limit. Shorten the page and try again. Nothing was saved.';

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** Fence off, sanitize, and reject over WEBSITE_HTML_MAX_BYTES. Returns { html, oversized }. */
export function prepareWebsiteHtmlResult(raw) {
  const cleaned = sanitizeWebsiteHtml(unwrapHtmlFence(raw)).trim();
  if (!/<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(cleaned)) return { html: '', oversized: false };
  if (Buffer.byteLength(cleaned, 'utf8') > WEBSITE_HTML_MAX_BYTES) return { html: '', oversized: true };
  return { html: cleaned, oversized: false };
}

/** Fence off, sanitize, and reject over WEBSITE_HTML_MAX_BYTES. Empty when it is not an HTML page or too large. */
export function prepareWebsiteHtml(raw) {
  return prepareWebsiteHtmlResult(raw).html;
}