import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHtmlMetadata, sanitizeSlidesHtml, sanitizeWebsiteHtml } from '../src/core/slides-html.mjs';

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

test('sourceless img tags are dropped with escaped alt fallback while safe inline data:image/ images are kept', () => {
  const sample = wrap(
    '<img src="https://evil.example/a.png" alt="Cafe interior">' +
    '<img src="https://evil.example/b.png" alt="Menu & <Specials> &quot;Today&quot; \'Hot\'">' +
    '<img src="https://evil.example/c.png" alt="   ">' +
    '<img src="https://evil.example/d.png">' +
    '<img alt="Orphan label">' +
    '<img src="data:image/png;base64,AAAA" alt="Logo">',
  );

  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    const out = sanitize(sample);
    const imgTags = out.match(/<img\b[^>]*>/gi) || [];
    assert.equal(imgTags.length, 1);
    assert.equal(imgTags[0], '<img src="data:image/png;base64,AAAA" alt="Logo">');
    assert.match(out, /Cafe interior/);
    assert.match(out, /Menu &amp; &lt;Specials&gt;/);
    assert.match(out, /&#39;Hot&#39;/);
    assert.match(out, /Orphan label/);
    assert.equal(out.includes('evil.example'), false);
    assert.equal(sanitize(out), out);
  }
});

test('normalizeHtmlMetadata ensures valid lang and non-empty escaped title and is idempotent', () => {
  const basic = normalizeHtmlMetadata('<!DOCTYPE html><html><body><h1>Cafe</h1></body></html>', { title: 'Cafe & "Menu" <2026> \'A\'' });
  assert.equal(
    basic,
    '<!DOCTYPE html><html lang="en"><head><title>Cafe &amp; &quot;Menu&quot; &lt;2026&gt; &#39;A&#39;</title></head><body><h1>Cafe</h1></body></html>',
  );
  assert.equal(normalizeHtmlMetadata(basic, { title: 'Ignored' }), basic);

  const preserved = normalizeHtmlMetadata('<!DOCTYPE html><html lang="es"><head><title>Hola</title></head><body><h1>Hola</h1></body></html>', { title: 'Fallback', defaultLang: 'fr' });
  assert.equal(preserved, '<!DOCTYPE html><html lang="es"><head><title>Hola</title></head><body><h1>Hola</h1></body></html>');

  const emptyTitleAndInvalidLang = normalizeHtmlMetadata(
    '<!DOCTYPE html><html lang="not valid!"><head><meta charset="utf-8"><title>   </title></head><body><p>Hi</p></body></html>',
    { title: 'Q4 Plan', defaultLang: 'pt-BR' },
  );
  assert.equal(
    emptyTitleAndInvalidLang,
    '<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Q4 Plan</title></head><body><p>Hi</p></body></html>',
  );

  const invalidDefaultLang = normalizeHtmlMetadata('<!DOCTYPE html><html><head></head><body><p>Hi</p></body></html>', { defaultLang: 'en" onclick="x()' });
  assert.match(invalidDefaultLang, /<html lang="en">/);
  assert.match(invalidDefaultLang, /<head><title>Untitled page<\/title><\/head>/);

  const noHtmlTag = normalizeHtmlMetadata('<!DOCTYPE html><body><svg><title>Icon</title></svg></body>', { title: 'Doc Title' });
  assert.equal(noHtmlTag, '<!DOCTYPE html><html lang="en"><head><title>Doc Title</title></head><body><svg><title>Icon</title></svg></body></html>');
});

test('viewport meta strips zoom-locking directives in slides and website HTML', () => {
  const cases = [
    [
      '<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no, maximum-scale=1">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    ],
    [
      '<meta name="viewport" content="width=device-width; initial-scale=1; user-scalable=0; maximum-scale=1.5">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    ],
    [
      '<meta NAME="Viewport" CONTENT="WIDTH=device-width, USER-SCALABLE=NO, Maximum-Scale=1, user-scalable=false, user-scalable=0.5, maximum-scale=abc, viewport-fit=cover">',
      '<meta name="Viewport" content="WIDTH=device-width, viewport-fit=cover">',
    ],
    [
      '<meta content="user-scalable=no, width=device-width, maximum-scale=1.99" name="viewport">',
      '<meta content="width=device-width" name="viewport">',
    ],
    [
      '<meta name="viewport" content="user-scalable=no, maximum-scale=1">',
      '<meta name="viewport">',
    ],
    [
      '<meta name="viewport" content="user-scalable=no" content="width=device-width, maximum-scale=1">',
      '<meta name="viewport" content="width=device-width">',
    ],
  ];

  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    for (const [inputHead, expectedHead] of cases) {
      const out = sanitize(wrap('<section>ok</section>', inputHead));
      assert.equal(out, wrap('<section>ok</section>', expectedHead));
      assert.equal(sanitize(out), out);
    }
  }
});

test('safe viewport directives and non-viewport meta tags pass through intact', () => {
  const head = '<meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=2, user-scalable=yes, viewport-fit=cover">'
    + '<meta name="description" content="maximum-scale=1, user-scalable=no">';
  const html = wrap('<section>ok</section>', head);

  assert.equal(sanitizeSlidesHtml(html), html);
  assert.equal(sanitizeWebsiteHtml(html), html);
});

