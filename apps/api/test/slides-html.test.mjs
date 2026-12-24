import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isInlineSvg,
  normalizeHtmlMetadata,
  prepareSlidesHtml,
  prepareSvgContent,
  sanitizeSlidesHtml,
  sanitizeSvg,
  sanitizeWebsiteHtml,
} from '../src/core/slides-html.mjs';
import { prepareWebsiteHtml, WEBSITE_HTML_MAX_BYTES } from '../src/core/website-html.mjs';

const wrap = (body, head = '') => `<!DOCTYPE html><html><head>${head}</head><body>${body}</body></html>`;
const deck = (extraBody = '', head = '') => wrap(`${'<section><p>slide</p></section>'.repeat(5)}${extraBody}`, head);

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
  assert.match(out, /<a href="https:\/\/example\.com" rel="noopener noreferrer" target="_blank">secure<\/a>/);
  assert.match(out, /<a href="#section">jump<\/a>/);
  assert.match(out, /Body text https:\/\/example\.com\/visible/);
  assert.doesNotMatch(out, /@import|url\s*\(|expression|alert\(1\)/i);
});

test('website HTML keeps hash anchors in-page while external https links open in a new tab', () => {
  const input = wrap(
    '<a href="#main">Skip to content</a>' +
    '<a href="#">Back to top</a>' +
    '<a href="#main" target="_blank" rel="opener">Stripped target</a>' +
    '<a href="  #details  " target="_blank">Trimmed hash</a>' +
    '<a href="HTTPS://example.com/docs">Uppercase external</a>' +
    '<a href="#first" href="https://example.com/ignored">Duplicate hash first</a>' +
    '<a href="https://example.com/kept" href="#ignored">Duplicate external first</a>',
  );

  const out = sanitizeWebsiteHtml(input);
  assert.match(out, /<a href="#main">Skip to content<\/a>/);
  assert.match(out, /<a href="#">Back to top<\/a>/);
  assert.match(out, /<a href="#main">Stripped target<\/a>/);
  assert.match(out, /<a href="  #details  ">Trimmed hash<\/a>/);
  assert.match(out, /<a href="HTTPS:\/\/example\.com\/docs" rel="noopener noreferrer" target="_blank">Uppercase external<\/a>/);
  assert.match(out, /<a href="#first">Duplicate hash first<\/a>/);
  assert.match(out, /<a href="https:\/\/example\.com\/kept" rel="noopener noreferrer" target="_blank">Duplicate external first<\/a>/);
  assert.equal(sanitizeWebsiteHtml(out), out);

  const prepared = prepareWebsiteHtml(input);
  assert.match(prepared, /<a href="#main">Skip to content<\/a>/);
  assert.match(prepared, /<a href="HTTPS:\/\/example\.com\/docs" rel="noopener noreferrer" target="_blank">Uppercase external<\/a>/);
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

test('SVG sanitizer strips active tags, handlers, external use, unsafe animate/set, and unsafe URLs while keeping benign graphics', () => {
  const dirty = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 120" onload="alert(1)">'
    + '<defs><linearGradient id="g1"><stop offset="0%" stop-color="#087C45"/></linearGradient></defs>'
    + '<circle cx="60" cy="60" r="50" fill="url(#g1)" stroke="url(https://evil.example/a.svg#s)"/>'
    + '<use href="#g1"/><use xlink:href="https://evil.example/sprite.svg#x"/>'
    + '<animate attributeName="opacity" from="0" to="1" dur="1s"/>'
    + '<animate attributeName="href" to="javascript:alert(1)"/>'
    + '<set attributeName="onmouseover" to="alert(1)"/>'
    + '<foreignObject><iframe srcdoc="inert-marker"></iframe></foreignObject>'
    + '<script>alert(1)</script><iframe src="https://evil.example"></iframe><object data="https://evil.example"></object><embed src="https://evil.example"/>'
    + '<a xlink:href="javascript:alert(1)"><text>bad</text></a>'
    + '<style>@import url("https://evil.example/a.css");circle{fill:url(#g1);background:url(https://evil.example/b.png)}</style>'
    + '</svg>';

  const out = prepareSvgContent(dirty);
  assert.doesNotMatch(out, /foreignObject|iframe|srcdoc|inert-marker|<script|<object|<embed|onload|evil\.example|javascript:|@import|onmouseover/i);
  assert.match(out, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink" viewBox="0 0 120 120">/);
  assert.match(out, /<linearGradient id="g1">/);
  assert.match(out, /fill="url\(#g1\)"/);
  assert.match(out, /<use href="#g1"\/>/);
  assert.match(out, /<animate attributeName="opacity" from="0" to="1" dur="1s"\/>/);
  assert.equal(isInlineSvg('<svg><circle r="1"/></svg>'), true);
  assert.equal(isInlineSvg('![Sunset](https://cdn.example/a.png)'), false);
  assert.equal(prepareSvgContent('<script>alert(1)</script>'), '');
  assert.equal(sanitizeSvg('<svg><foreignObject><iframe srcdoc="x"></iframe></foreignObject></svg>'), '<svg></svg>');
});

test('RCDATA title and textarea breakouts are neutralized in website and slides HTML', () => {
  const rcdata = '<!DOCTYPE html><html><head><title><a title="</title><div data-marker=1>"></title></head><body><p>ok</p></body></html>';
  const websiteOut = prepareWebsiteHtml(rcdata);
  assert.notEqual(websiteOut, '');
  assert.equal(websiteOut.includes('</title><div data-marker=1>'), false);

  const scriptBreakoutHead = '<title><a title="</title><script>alert(1)</script>"></title>';
  const textareaBreakout = '<textarea><a title="</textarea><script>alert(2)</script>"></textarea>';
  const webScriptOut = prepareWebsiteHtml(wrap(textareaBreakout, scriptBreakoutHead));
  assert.notEqual(webScriptOut, '');
  assert.equal(/<script\b/i.test(webScriptOut), false);
  assert.equal(webScriptOut.includes('alert('), false);
  assert.match(webScriptOut, /<title>&lt;a title="<\/title>/);
  assert.match(webScriptOut, /<textarea>&lt;a title="<\/textarea>/);

  const slidesOut = prepareSlidesHtml(deck(textareaBreakout, scriptBreakoutHead));
  assert.notEqual(slidesOut, '');
  assert.equal(/<script\b/i.test(slidesOut), false);
  assert.equal(slidesOut.includes('alert('), false);
  assert.match(slidesOut, /<title>&lt;a title="<\/title>/);
  assert.match(slidesOut, /<textarea>&lt;a title="<\/textarea>/);
});

test('rawtext elements xmp, noembed, noframes, plaintext, and iframe are dropped with content', () => {
  const payload = '<xmp><img src=x onerror=alert(1)></xmp><noembed><script>a()</script></noembed><noframes><script>b()</script></noframes><iframe><script>c()</script></iframe><p>safe</p><plaintext><script>d()</script>';
  for (const out of [prepareWebsiteHtml(wrap(payload)), prepareSlidesHtml(deck(payload))]) {
    assert.notEqual(out, '');
    assert.equal(/<(xmp|noembed|noframes|iframe|plaintext|script)\b/i.test(out), false);
    assert.equal(out.includes('alert('), false);
    assert.match(out, /<p>safe<\/p>/);
  }
});

test('attribute values escape <, >, ", and bare & while settling cleanly', () => {
  const html = wrap('<p title="</title><div data-marker=1> &amp; a & b">ok</p>');
  const webOut = prepareWebsiteHtml(html);
  assert.match(webOut, /title="&lt;\/title&gt;&lt;div data-marker=1&gt; &amp; a &amp; b"/);
  assert.equal(webOut.includes('</title><div data-marker=1>'), false);

  const slidesOut = prepareSlidesHtml(deck('<p title="1 < 2 > 0 &amp; ok">x</p>'));
  assert.match(slidesOut, /title="1 &lt; 2 &gt; 0 &amp; ok"/);
});

test('SVG data URLs and SVG animation/foreign-content elements are blocked', () => {
  const svgSmil = '<!DOCTYPE html><html><head></head><body><svg><set attributeName="href" to="data:image/svg+xml,inert-marker"></set></svg><img src="data:image/svg+xml,inert-marker"></body></html>';
  assert.equal(/<set\b|data:image\/svg\+xml/i.test(prepareWebsiteHtml(svgSmil)), false);

  const fullSvg = '<svg>' +
    '<animate attributeName="href" to="javascript:alert(1)"/>' +
    '<animateMotion path="M0,0 L1,1"/>' +
    '<animateTransform attributeName="transform" type="rotate"/>' +
    '<set attributeName="onmouseover" to="alert(1)"></set>' +
    '<mpath xlink:href="#p"/>' +
    '<foreignObject><script>alert(1)</script></foreignObject>' +
    '<use href="data:image/svg+xml;base64,AAAA#x"/>' +
    '<handler>alert(1)</handler>' +
    '<circle cx="10" cy="10" r="5"></circle>' +
    '</svg>' +
    '<img src="data:image/svg+xml;base64,PHN2Zz4=">' +
    '<img src="data:image/png;base64,AAAA">';
  const cssSvg = '<style>.a{background:url(data:image/svg+xml;base64,PHN2Zz4=)}.b{background:url(data:image/webp;base64,BBBB)}</style>';

  for (const out of [prepareWebsiteHtml(wrap(fullSvg, cssSvg)), prepareSlidesHtml(deck(fullSvg, cssSvg))]) {
    assert.notEqual(out, '');
    assert.equal(/<(svg|circle|animate|animatemotion|animatetransform|set|mpath|foreignobject|use|handler|script)\b/i.test(out), false);
    assert.equal(/data:image\/svg\+xml/i.test(out), false);
    assert.match(out, /src="data:image\/png;base64,AAAA"/);
    assert.match(out, /url\(data:image\/webp;base64,BBBB\)/);
  }
});

test('valid title and style are preserved while nested closing tags and SVG style injection are neutralized', () => {
  const cleanHead = '<title>My Cafe &amp; Menu</title><style>ul > li { color: red; }</style>';
  const cleanWeb = prepareWebsiteHtml(wrap('<ul><li>Coffee</li></ul>', cleanHead));
  assert.match(cleanWeb, /<title>My Cafe &amp; Menu<\/title>/);
  assert.match(cleanWeb, /<style>ul > li \{ color: red; \}<\/style>/);

  const trickyHead = '<style>body{content:"</sty\\le><img onerror=alert(1)>"}</style>';
  const trickyBody = '<svg><style><img src=x onerror=alert(1)></style></svg><div style="background:&#117;rl(https://evil.example/a.png)">x</div>';
  const webOut = prepareWebsiteHtml(wrap(trickyBody, trickyHead));
  assert.notEqual(webOut, '');
  assert.equal(/<(svg|img)\b/i.test(webOut), false);
  assert.equal((webOut.match(/<\/style>/gi) || []).length, 1);
  assert.equal(webOut.includes('evil.example'), false);
  assert.equal(webOut.includes('<img'), false);
});

test('prepareWebsiteHtml rejects oversized title or style blocks without slicing them open', () => {
  const hugeStyle = `<!DOCTYPE html><html><head><style>ul > li { color: red; } /* ${'a'.repeat(WEBSITE_HTML_MAX_BYTES)} */</style></head><body><p>ok</p></body></html>`;
  assert.equal(prepareWebsiteHtml(hugeStyle), '');

  const hugeTitle = `<!DOCTYPE html><html><head><title>${'T'.repeat(WEBSITE_HTML_MAX_BYTES)}</title></head><body><p>ok</p></body></html>`;
  assert.equal(prepareWebsiteHtml(hugeTitle), '');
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

test('foreign-namespace and active container tags are stripped with their contents in slides and website HTML', () => {
  const payload = '<section><p>before</p></section>'
    + '<svg><circle r="5"/><text>svg-inner</text></svg>'
    + '<math><mtext><style><img src=x onerror=alert(1)></style>math-inner</mtext></math>'
    + '<foreignobject><p>foreign-inner</p></foreignobject>'
    + '<template><script>alert(1)</script><p>template-inner</p></template>'
    + '<noscript><img src=x onerror=alert(1)>noscript-inner</noscript>'
    + '<noembed>noembed-inner</noembed>'
    + '<noframes>noframes-inner</noframes>'
    + '<iframe src="https://evil.example">iframe-inner</iframe>'
    + '<object data="https://evil.example"><param name="a" value="b">object-inner</object>'
    + '<embed src="https://evil.example">embed-inner</embed>'
    + '<embed src="https://evil.example/void">'
    + '<applet code="Evil.class">applet-inner</applet>'
    + '<section><p>after</p></section>';

  for (const out of [sanitizeSlidesHtml(wrap(payload)), sanitizeWebsiteHtml(wrap(payload))]) {
    assert.notEqual(out, '');
    assert.equal(
      /<(svg|math|foreignobject|template|noscript|noembed|noframes|iframe|object|embed|applet|script|img|param)\b/i.test(out),
      false,
    );
    for (const leaked of [
      'svg-inner', 'math-inner', 'foreign-inner', 'template-inner',
      'noscript-inner', 'noembed-inner', 'noframes-inner', 'iframe-inner',
      'object-inner', 'embed-inner', 'applet-inner', 'alert(1)',
    ]) {
      assert.equal(out.includes(leaked), false, `expected ${leaked} to be stripped`);
    }
    assert.match(out, /<section><p>before<\/p><\/section>/);
    assert.match(out, /<section><p>after<\/p><\/section>/);
  }
});

test('nested blocked container tags drop cleanly without leaking inner markup or fail closed when unclosed', () => {
  const nested = '<svg><svg></svg><script>x</script>svg-leak</svg>'
    + '<svg><svg/><script>y</script>svg-self-leak</svg>'
    + '<math><math></math>math-leak</math>'
    + '<template><template></template><p>template-leak</p></template>'
    + '<p>kept</p>';

  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    const out = sanitize(wrap(nested));
    assert.notEqual(out, '');
    assert.equal(/<(svg|math|template|script)\b/i.test(out), false);
    assert.equal(out.includes('leak'), false);
    assert.match(out, /<p>kept<\/p>/);
    assert.equal(sanitize(out), out);
  }

  const unclosedNested = wrap('<p>head</p><svg><svg>unclosed</svg><script>alert(1)</script><p>tail</p>');
  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    const out = sanitize(unclosedNested);
    assert.equal(/<(svg|script)\b/i.test(out), false);
    assert.equal(out.includes('alert(1)'), false);
    assert.equal(out.includes('tail'), false);
    assert.match(out, /<p>head<\/p>/);
  }
});

test('CSS < characters are stripped inside style bodies and style attributes to block tag breakouts', () => {
  const styleHead = '<style>body{content:"< /style><script>alert(1)</script>";color:navy}.x{content:"<img src=x>"}</style>';
  const styleBody = '<p style="content:\'<script>alert(2)</script>\';color:green">ok</p>';
  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    const out = sanitize(wrap(styleBody, styleHead));
    assert.notEqual(out, '');
    const styleMatch = out.match(/<style>([\s\S]*?)<\/style>/i);
    assert.ok(styleMatch);
    assert.equal(styleMatch[1].includes('<'), false);
    assert.equal(/<script\b|<img\b/i.test(out), false);
    assert.match(out, /color:navy/);
    assert.match(out, /color:green/);
    assert.equal(sanitize(out), out);
  }
});

test('data:image/svg+xml URLs are blocked in attributes and CSS while raster data URLs and safe anchors pass', () => {
  const head = '<style>.bad{background:url(data:image/svg+xml;utf8,<svg/>)}.good{background:url(data:image/gif;base64,R0lGODlh)}</style>';
  const body = '<a href="data:image/svg+xml;base64,PHN2Zz4=">bad</a>'
    + '<img src="data:image/svg+xml;base64,PHN2Zz4=" alt="Blocked SVG">'
    + '<img src="data:image/jpeg;base64,/9j/4AAQ" alt="Photo">'
    + '<a href="#slide-2">Next</a>';

  for (const sanitize of [sanitizeSlidesHtml, sanitizeWebsiteHtml]) {
    const out = sanitize(wrap(body, head));
    assert.equal(/data:image\/svg\+xml/i.test(out), false);
    assert.match(out, /url\(data:image\/gif;base64,R0lGODlh\)/);
    assert.match(out, /src="data:image\/jpeg;base64,\/9j\/4AAQ"/);
    assert.match(out, /href="#slide-2"/);
    assert.match(out, /Blocked SVG/);
    assert.equal(sanitize(out), out);
  }
});

test('standalone SVG sanitizer preserves benign svg while dropping math, template, object, embed, and applet with content', () => {
  const dirty = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">'
    + '<circle cx="5" cy="5" r="4"/>'
    + '<math><mtext>bad-math</mtext></math>'
    + '<template><script>alert(1)</script>bad-template</template>'
    + '<object data="https://evil.example">bad-object</object>'
    + '<embed src="https://evil.example"/>'
    + '<applet code="Evil.class">bad-applet</applet>'
    + '</svg>';
  const out = prepareSvgContent(dirty);
  assert.match(out, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 10 10">/);
  assert.match(out, /<circle cx="5" cy="5" r="4"\/>/);
  assert.doesNotMatch(out, /<(math|template|object|embed|applet|script)\b|bad-math|bad-template|bad-object|bad-applet/i);
});
