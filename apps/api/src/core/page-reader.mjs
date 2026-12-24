import { fetchPublicHttps, PublicHttpsError } from './public-https.mjs';

export const PAGE_READER_LIMITS = Object.freeze({bytes:512*1024, timeoutMs:15000, redirects:3, title:200, text:12000});

export class PageReaderError extends Error {
 constructor(code, status, message) {
  super(message);
  this.name = 'PageReaderError';
  this.code = code;
  this.status = status;
 }
}

const unsafe = () => new PageReaderError('UNSAFE_URL',400,'Use a public HTTPS page without sign-in credentials.');
const unavailable = () => new PageReaderError('PAGE_UNAVAILABLE',422,'This page is unavailable or requires sign-in.');
const unsupported = () => new PageReaderError('UNSUPPORTED_PAGE',415,'Only UTF-8 HTML and plain-text pages can be read.');
const tooLarge = () => new PageReaderError('PAGE_TOO_LARGE',413,'This page is too large to read.');
const networkError = () => new PageReaderError('PAGE_NETWORK_ERROR',502,'The public page could not be read.');

const entities = Object.freeze({amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',ensp:' ',emsp:' ',thinsp:' ',ndash:'–',mdash:'—',hellip:'…',lsquo:'‘',rsquo:'’',ldquo:'“',rdquo:'”',copy:'©',reg:'®',trade:'™',bull:'•',middot:'·',euro:'€',pound:'£',yen:'¥',cent:'¢'});
function decodeEntities(text) {
 return text.replace(/&(#x[0-9a-f]{1,8}|#[0-9]{1,10}|[a-z][a-z0-9]{1,15});/gi,(whole,entity) => {
  if(entity[0] !== '#') return entities[entity.toLowerCase()] ?? whole;
  const point = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2),16) : Number(entity.slice(1));
  return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : ' ';
 });
}
function cleanText(text) {
 return decodeEntities(text).replace(/[\u0000-\u001f\u007f-\u009f]/g,' ').replace(/\s+/gu,' ').trim();
}
function boundedText(text,limit) {
 const clipped = text.slice(0,limit);
 return /[\ud800-\udbff]$/.test(clipped) ? clipped.slice(0,-1) : clipped;
}
function removeHtmlBlocks(body,names) {
 const fragments = [];
 let cursor = 0;
 let hidden;
 // Advance past each complete tag once. Malformed runs of '<' cannot cause
 // failed closing-tag searches to repeatedly scan the full response body.
 while(cursor < body.length) {
  if(hidden) {
   const closing = new RegExp('<\\/'+hidden+'\\s*>','ig');
   closing.lastIndex = cursor;
   const match = closing.exec(body);
   if(!match) break;
   cursor = match.index+match[0].length;
   hidden = undefined;
   fragments.push(' ');
   continue;
  }
  const start = body.indexOf('<',cursor);
  if(start < 0) { fragments.push(body.slice(cursor)); break; }
  fragments.push(body.slice(cursor,start));
  if(body.startsWith('<!--',start)) {
   const end = body.indexOf('-->',start+4);
   fragments.push(' ');
   if(end < 0) break;
   cursor = end+3;
   continue;
  }
  const end = body.indexOf('>',start+1);
  if(end < 0) break;
  const tag = /^\s*(\/)?([a-z][a-z0-9:-]*)\b/i.exec(body.slice(start+1,end));
  const name = tag?.[2].toLowerCase();
  if(tag && !tag[1] && names.has(name)) {
   hidden = name;
   fragments.push(' ');
  } else fragments.push(body.slice(start,end+1));
  cursor = end+1;
 }
 return fragments.join('');
}
function readablePage(body, type, url) {
 let title = url.hostname;
 let text = body;
 if(type === 'text/html') {
  // Bounded string processing only: no DOM, JavaScript, subrequests or crawling.
  const safeHtml = removeHtmlBlocks(body,new Set(['script','style','noscript','template','svg','iframe','object']));
  const titleOpen = /<title\b[^<>]*>/i.exec(safeHtml);
  if(titleOpen) {
   const start = titleOpen.index+titleOpen[0].length;
   const titleClose = /<\/title\s*>/i.exec(safeHtml.slice(start));
   if(titleClose) title = cleanText(safeHtml.slice(start,start+titleClose.index).replace(/<[^>]*(?:>|$)/g,' ')) || title;
  }
  const html = removeHtmlBlocks(safeHtml,new Set(['head','nav','footer']));
  text = html.replace(/<[^>]*(?:>|$)/g,' ');
  if(/<input\b[^<>]*\btype\s*=\s*(?:["']password["']|password\b)/i.test(html) && /\b(?:sign\s*in|log\s*in|login)\b/i.test(cleanText(text))) throw unavailable();
 }
 text = cleanText(text);
 if(!text) throw new PageReaderError('EMPTY_PAGE',422,'This page has no readable text.');
 return {title:boundedText(cleanText(title),PAGE_READER_LIMITS.title),url:url.href,text:boundedText(text,PAGE_READER_LIMITS.text)};
}

/** Read one public page. resolve/request are low-level test ports; no fetch fallback. */
export async function readPublicPage(value, {signal,resolve,request,timeoutMs=PAGE_READER_LIMITS.timeoutMs} = {}) {
 const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs,PAGE_READER_LIMITS.timeoutMs) : PAGE_READER_LIMITS.timeoutMs;
 let pageType;
 try {
  const result = await fetchPublicHttps(value,{
   signal,
   resolve,
   request,
   timeoutMs:duration,
   maxRedirects:PAGE_READER_LIMITS.redirects,
   maxBytes:PAGE_READER_LIMITS.bytes,
   blockSensitiveQuery:true,
   strictContentLength:true,
   headers:{Accept:'text/html, text/plain;q=0.9','Accept-Encoding':'identity','User-Agent':'DuaPublicPageReader/1.0'},
   validateResponse(response) {
    if(response.statusCode !== 200) throw unavailable();
    const contentType = response.headers['content-type'];
    if(typeof contentType !== 'string') throw unsupported();
    const type = contentType.split(';')[0].trim().toLowerCase();
    const charset = /;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(contentType);
    const encoding = response.headers['content-encoding'];
    if(!['text/html','text/plain'].includes(type) || (charset && !/^utf-?8$/i.test(charset[1] ?? charset[2] ?? charset[3])) || (encoding && String(encoding).trim().toLowerCase() !== 'identity')) throw unsupported();
    pageType = type;
   },
  });
  try {
   const body = new TextDecoder('utf-8',{fatal:true}).decode(result.body);
   return readablePage(body,pageType,result.url);
  } catch(error) { throw error instanceof PageReaderError ? error : unsupported(); }
 } catch(error) {
  if(error instanceof PageReaderError) throw error;
  if(error instanceof PublicHttpsError) {
   if(error.code === 'UNSAFE_URL') throw unsafe();
   if(error.code === 'INVALID_REDIRECT') throw unavailable();
   if(error.code === 'TOO_MANY_REDIRECTS') throw new PageReaderError('TOO_MANY_REDIRECTS',422,'This page redirects too many times.');
   if(error.code === 'TOO_LARGE') throw tooLarge();
   if(error.code === 'ABORTED') throw new PageReaderError('PAGE_ABORTED',499,'Reading the page was cancelled.');
   if(error.code === 'TIMEOUT') throw new PageReaderError('PAGE_TIMEOUT',504,'Reading the page timed out.');
  }
  throw networkError();
 }
}
