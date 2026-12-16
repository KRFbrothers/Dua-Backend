import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSlidesHtml, sanitizeWebsiteHtml } from '../src/core/slides-html.mjs';

const wrap = (body, head = '') => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;

test('every script element is removed, inline or not, even when assembled from pieces', () => {
  const out = sanitizeSlidesHtml(wrap('<section>a</section><script>alert(1)</script><SCRIPT src="https://evil.example/a.js"></SCRIPT><scrip<script></script>t>b()</script>'));
  assert.equal(/<script/i.test(out), false);
  assert.equal(out.includes('alert'), false);
  assert.equal(out.includes('evil.example'), false);
  assert.match(out, /<section>a<\/section>/);
});

test('inline event handlers are removed in every spelling', () => {
  const out = sanitizeSlidesHtml(wrap('<section onclick="x()" ONMOUSEOVER=y() class="s"><img/onerror=z() src="#a"><p onfocus = \'q\'>t</p></section>'));
  assert.equal(/\son\w+\s*=/i.test(out), false);
  assert.match(out, /class="s"/);
  assert.match(out, /<p>t<\/p>/);
});

test('outside URLs are removed from attributes, text and CSS', () => {
  const css = '@import url("https://evil.example/a.css");@font-face{src:url(//evil.example/f.woff)}section{background:url(https://evil.example/b.png);color:red}.k{background:url(data:image/png;base64,AAAA)}';
  const out = sanitizeSlidesHtml(wrap(
    '<section style="background:url(https://evil.example/c.png);margin:0">See https://evil.example/page now <a href="https://evil.example">x</a><a href="javascript:alert(1)">y</a><a href="#next">ok</a><img src="//evil.example/i.png"><iframe src="https://evil.example"></iframe></section>',
    `<link rel="stylesheet" href="https://evil.example/s.css"><style>${css}</style>`,
  ));
  assert.equal(out.includes('evil.example'), false);
  assert.equal(/https?:\/\//i.test(out), false);
  assert.equal(/@import/i.test(out), false);
  assert.equal(/javascript:/i.test(out), false);
  assert.equal(/<(link|iframe)\b/i.test(out), false);
  assert.match(out, /href="#next"/);
  assert.match(out, /margin:0/);
  assert.match(out, /color:red/);
  assert.match(out, /url\(data:image\/png;base64,AAAA\)/);
});

test('a clean deck passes through unchanged in meaning and text is kept', () => {
  const html = wrap('<section><h1>Hello &amp; welcome</h1><p>1 &lt; 2</p></section>', '<meta charset="utf-8"><style>section{min-height:100vh;scroll-snap-align:start}</style>');
  const out = sanitizeSlidesHtml(html);
  assert.equal(out, html);
});

test('website HTML drops active content and keeps only safe anchor links', () => {
  const out = sanitizeWebsiteHtml(wrap(
    '<script>alert(1)</script><img onerror="alert(1)" src="https://evil.example/pixel.png">' +
    '<a href="javascript:alert(1)">bad</a><a href="https://example.com">secure</a><a href="#section">jump</a>' +
    '<iframe src="https://evil.example/frame">frame</iframe><form action="https://evil.example"><input></form>' +
    '<meta http-equiv="refresh" content="0;url=https://evil.example">' +
    '<scr<script>discarded</script>ipt> Body text https://example.com/visible',
    '<style>@import url("https://evil.example/a.css");body{background:url(https://evil.example/b.png);width:expression(alert(1))}</style>',
  ));

  assert.equal(/<script\b/i.test(out), false);
  assert.equal(/\sonerror\s*=/i.test(out), false);
  assert.equal(/\ssrc\s*=/i.test(out), false);
  assert.equal(/href="javascript:/i.test(out), false);
  assert.equal(/<(iframe|form|meta)\b/i.test(out), false);
  assert.match(out, /href="https:\/\/example\.com" rel="noopener noreferrer" target="_blank"/);
  assert.match(out, /href="#section" rel="noopener noreferrer" target="_blank"/);
  assert.match(out, /Body text https:\/\/example\.com\/visible/);
  assert.doesNotMatch(out, /@import|url\s*\(|expression|alert\(1\)/i);
});
