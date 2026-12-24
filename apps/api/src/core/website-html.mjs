import { normalizeHtmlMetadata, sanitizeWebsiteHtml } from './slides-html.mjs';

export const WEBSITE_HTML_MAX_BYTES = 100 * 1024;
export const WEBSITE_HTML_TOO_LARGE_ERROR = 'The page exceeds the 100 KB limit. Shorten the page and try again. Nothing was saved.';

function unwrapHtmlFence(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/^```(?:html)?\s*([\s\S]*?)\s*```$/i);
  return fenced ? fenced[1].trim() : trimmed;
}

/** Fence off, sanitize, normalize metadata, and reject over WEBSITE_HTML_MAX_BYTES. Returns { html, oversized }. */
export function prepareWebsiteHtmlResult(raw, options = {}) {
  const cleaned = sanitizeWebsiteHtml(unwrapHtmlFence(raw)).trim();
  if (!/<!doctype\s+html\b|<html[\s>]|<body[\s>]/i.test(cleaned)) return { html: '', oversized: false };
  const normalized = normalizeHtmlMetadata(cleaned, {
    title: options?.title,
    defaultLang: options?.defaultLang,
    fallbackTitle: 'Untitled page',
  }).trim();
  if (Buffer.byteLength(normalized, 'utf8') > WEBSITE_HTML_MAX_BYTES) return { html: '', oversized: true };
  return { html: normalized, oversized: false };
}

/** Validates and sanitizes website HTML, returning `{ html }` or `{ html: '', error, oversized? }`. */
export function validateWebsiteHtml(raw, options = {}) {
  const prepared = prepareWebsiteHtmlResult(raw, options);
  if (prepared.oversized) return { html: '', error: WEBSITE_HTML_TOO_LARGE_ERROR, oversized: true };
  if (!prepared.html) {
    return { html: '', error: 'Website HTML must include <!DOCTYPE html>, <html>, or <body> document tags.' };
  }
  return { html: prepared.html };
}

/** Fence off, sanitize, normalize metadata, and reject over WEBSITE_HTML_MAX_BYTES. Empty when it is not an HTML page or too large. */
export function prepareWebsiteHtml(raw, options = {}) {
  return prepareWebsiteHtmlResult(raw, options).html;
}