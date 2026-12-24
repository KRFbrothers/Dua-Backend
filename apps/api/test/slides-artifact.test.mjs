// Slides artifacts: the same revise path as a website (POST /api/artifacts/:id/revise), kind "slides".
// A separate file so these calls use their own per-minute request counter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { prepareSlidesHtml, SLIDES_HTML_MAX_BYTES } from '../src/core/slides-html.mjs';
import { filesEnv as env, router, SUPA, UID } from './files-helpers.mjs';

function call(method, path, body) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { authorization: 'Bearer user-token', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

function studioStore() {
  const artifacts = [];
  const versions = [];
  const routes = [
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const owner = query.get('owner_id')?.replace('eq.', '');
      const artId = query.get('artifact_id')?.replace('eq.', '');
      if (method === 'GET') return Response.json(artifacts.filter(r => (!owner || r.owner_id === owner) && (!artId || r.artifact_id === artId)));
      if (method === 'POST') {
        const body = JSON.parse(init.body);
        artifacts.push(body);
        return Response.json([body], { status: 201 });
      }
      if (method === 'PATCH') {
        const idx = artifacts.findIndex(r => r.artifact_id === artId && (!owner || r.owner_id === owner));
        if (idx < 0) return Response.json([]);
        artifacts[idx] = { ...artifacts[idx], ...JSON.parse(init.body) };
        return Response.json([artifacts[idx]]);
      }
      return Response.json([]);
    }],
    [url => url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`), (url, init) => {
      const method = init.method || 'GET';
      const query = new URL(url).searchParams;
      const owner = query.get('owner_id')?.replace('eq.', '');
      const artId = query.get('artifact_id')?.replace('eq.', '');
      if (method === 'GET') {
        let list = versions.filter(r => (!owner || r.owner_id === owner) && (!artId || r.artifact_id === artId));
        list.sort((a, b) => b.version_num - a.version_num);
        if (query.get('limit') === '1') list = list.slice(0, 1);
        return Response.json(list);
      }
      if (method === 'POST') {
        const row = { id: crypto.randomUUID(), created_at: '2026-12-15T00:00:00Z', ...JSON.parse(init.body) };
        versions.push(row);
        return Response.json([row], { status: 201 });
      }
      return Response.json([]);
    }],
  ];
  return { artifacts, versions, routes };
}

const PAGE_URL = 'https://engine.test/api/page';
const websiteEnv = { ...env, DUA_ENGINE_URL: 'https://engine.test' };

function pageCalls(fetcher) {
  return fetcher.calls.filter(item => item.method === 'POST' && item.url === PAGE_URL);
}

function deck(count, extra = '') {
  const sections = Array.from({ length: count }, (_, n) => `<section><h1>Slide ${n + 1}</h1></section>`).join('');
  return `<!DOCTYPE html><html><head><style>body{scroll-snap-type:y mandatory}section{min-height:100vh;scroll-snap-align:start}</style></head><body>${sections}${extra}</body></html>`;
}

function slidesArtifact(id = 'sld_cafe') {
  return { owner_id: UID, artifact_id: id, title: 'Cafe deck', type: 'Slides', kind: 'slides', timestamp: 'Today', size_bytes: 0, url: null, created_at_ms: 1000, updated_at_ms: 1000 };
}

function slidesCalls(fetcher) {
  return pageCalls(fetcher).filter(item => JSON.parse(item.body || '{}').kind === 'slides');
}

test('a slides artifact is created private and keeps kind "slides"', async () => {
  const { artifacts, routes } = studioStore();
  const fetcher = router(routes);
  const res = await handleService(call('POST', '/api/artifacts', { id: 'sld_new', title: 'Cafe deck', type: 'Slides', kind: 'slides' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 201);
  const { artifact } = await res.json();
  assert.equal(artifact.kind, 'slides');
  assert.equal(artifact.saved, false);
  assert.equal(artifact.source, 'manual');
  assert.equal(artifacts[0].owner_id, UID);
  assert.equal(artifacts[0].kind, 'slides');
  assert.equal(Object.hasOwn(artifacts[0], 'visibility'), false);
});

test('a slides artifact saves one cleaned deck from one engine call with kind "slides"', async () => {
  const { artifacts, versions, routes } = studioStore();
  const html = deck(6, '<script>steal()</script><script src="https://evil.example/t.js"></script>');
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html })]]);
  artifacts.push(slidesArtifact());

  const res = await handleService(call('POST', '/api/artifacts/sld_cafe/revise', { instruction: 'A cafe pitch deck' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 201);
  const json = await res.json();
  assert.equal(json.artifact.kind, 'slides');
  assert.equal(json.version.versionNum, 1);
  assert.equal((json.version.content.match(/<section>/g) || []).length, 6);
  assert.match(json.version.content, /scroll-snap-type/);
  assert.equal(/<script\b/i.test(json.version.content), false);
  assert.equal(json.version.content.includes('evil.example'), false);
  assert.equal(versions.length, 1);
  assert.equal(pageCalls(fetcher).length, 1);
  assert.equal(slidesCalls(fetcher).length, 1);
  assert.deepEqual(JSON.parse(pageCalls(fetcher)[0].body), { topic: 'A cafe pitch deck', kind: 'slides' });
  assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
  assert.equal(Buffer.byteLength(json.version.content, 'utf8') <= SLIDES_HTML_MAX_BYTES, true);
});

test('a website artifact still sends no kind to the engine', async () => {
  const { artifacts, routes } = studioStore();
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html: '<!DOCTYPE html><html><body><h1>Cafe</h1></body></html>' })]]);
  artifacts.push({ owner_id: UID, artifact_id: 'web_plain', title: 'Cafe page', type: 'Website', kind: 'website', timestamp: 'Today', size_bytes: 0, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  const res = await handleService(call('POST', '/api/artifacts/web_plain/revise', { instruction: 'A small cafe page' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 201);
  assert.deepEqual(JSON.parse(pageCalls(fetcher)[0].body), { topic: 'A small cafe page' });
});

test('an empty slides topic is rejected and makes no model call', async () => {
  for (const instruction of ['', '   ']) {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [PAGE_URL, () => { throw new Error('page must not be called'); }]]);
    artifacts.push(slidesArtifact('sld_empty'));
    const res = await handleService(call('POST', '/api/artifacts/sld_empty/revise', { instruction }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'Invalid instruction.');
    assert.equal(versions.length, 0);
    assert.equal(pageCalls(fetcher).length, 0);
  }
});

test('slides scripts, event handlers and outside URLs are removed before the deck is saved', async () => {
  const { artifacts, versions, routes } = studioStore();
  const dirty = deck(5, '<script>alert(1)</script>')
    .replace('<section><h1>Slide 1</h1>', '<section onclick="x()"><h1 onmouseover="y()">Slide 1</h1><a href="https://evil.example/go">go</a><img src="https://evil.example/i.png" onerror="z()">')
    .replace('</style>', 'body{background:url(https://evil.example/b.png)}@import url(https://evil.example/c.css);</style>');
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html: dirty })]]);
  artifacts.push(slidesArtifact('sld_dirty'));
  const res = await handleService(call('POST', '/api/artifacts/sld_dirty/revise', { instruction: 'A cafe deck' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 201);
  const saved = (await res.json()).version.content;
  assert.equal(/<script\b/i.test(saved), false);
  assert.equal(/\son\w+\s*=/i.test(saved), false);
  assert.equal(saved.includes('evil.example'), false);
  assert.equal(/https?:\/\//i.test(saved), false);
  assert.equal(/@import/i.test(saved), false);
  assert.match(saved, /Slide 1/);
  assert.equal(versions[0].content, saved);
});

test('a slides page that is not 5 to 10 sections is not saved and the model is not called again', async () => {
  for (const html of [deck(3), deck(11), '<script src="https://evil.example/t.js"></script>', '   ']) {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, [PAGE_URL, () => Response.json({ html })]]);
    artifacts.push(slidesArtifact('sld_bad'));
    const res = await handleService(call('POST', '/api/artifacts/sld_bad/revise', { instruction: 'A cafe deck' }), { env: websiteEnv, fetcher });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).error, 'The page could not be made. Nothing was saved.');
    assert.equal(versions.length, 0);
    assert.equal(pageCalls(fetcher).length, 1);
    assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
  }
});

test('a slides deck stopped by the daily token limit saves nothing and makes no second call', async () => {
  const { artifacts, versions, routes } = studioStore();
  const fetcher = router([...routes, [PAGE_URL, () => Response.json({ error: 'Daily agent token limit reached.', code: 'token_limit' }, { status: 429 })]]);
  artifacts.push(slidesArtifact('sld_limit'));
  const res = await handleService(call('POST', '/api/artifacts/sld_limit/revise', { instruction: 'A cafe deck' }), { env: websiteEnv, fetcher });
  assert.equal(res.status, 429);
  assert.equal((await res.json()).error, 'Daily agent token limit reached.');
  assert.equal(versions.length, 0);
  assert.equal(slidesCalls(fetcher).length, 1);
  assert.equal(fetcher.calls.some(item => item.url.includes(':generateContent')), false);
});

test('prepareSlidesHtml keeps a clean 5 to 10 slide deck and refuses anything else', () => {
  assert.notEqual(prepareSlidesHtml(deck(5)), '');
  assert.notEqual(prepareSlidesHtml(deck(10)), '');
  assert.notEqual(prepareSlidesHtml('```html\n' + deck(7) + '\n```'), '');
  assert.equal(prepareSlidesHtml(deck(4)), '');
  assert.equal(prepareSlidesHtml(deck(11)), '');
  assert.equal(prepareSlidesHtml('<p>no page</p>'), '');
});

test('prepareSlidesHtml normalizes missing lang and title, preserves existing values, and enforces byte limit', () => {
  const defaultOut = prepareSlidesHtml(deck(5));
  assert.match(defaultOut, /<html lang="en">/);
  assert.match(defaultOut, /<head>[\s\S]*<title>Untitled presentation<\/title>[\s\S]*<\/head>/);
  assert.equal(prepareSlidesHtml(defaultOut), defaultOut);

  const titledOut = prepareSlidesHtml(deck(5), { title: 'Q4 Plan & <Review>' });
  assert.match(titledOut, /<html lang="en">/);
  assert.match(titledOut, /<title>Q4 Plan &amp; &lt;Review&gt;<\/title>/);
  assert.equal(prepareSlidesHtml(titledOut, { title: 'Other' }), titledOut);

  const existingMeta = deck(5)
    .replace('<html>', '<html lang="es">')
    .replace('<head>', '<head><title>Plan Anual</title>');
  const kept = prepareSlidesHtml(existingMeta, { title: 'Ignored' });
  assert.match(kept, /<html lang="es">/);
  assert.match(kept, /<title>Plan Anual<\/title>/);

  const emptyTitle = deck(5).replace('<head>', '<head><title>   </title>');
  const filled = prepareSlidesHtml(emptyTitle, { title: 'Q4 Plan' });
  assert.match(filled, /<title>Q4 Plan<\/title>/);

  const base = deck(5);
  const padLen = SLIDES_HTML_MAX_BYTES - Buffer.byteLength(base, 'utf8') - 5;
  const nearCap = base.replace('</body>', `${'a'.repeat(padLen)}</body>`);
  assert.equal(Buffer.byteLength(nearCap, 'utf8') <= SLIDES_HTML_MAX_BYTES, true);
  assert.equal(prepareSlidesHtml(nearCap, { title: 'Too Big After Metadata' }), '');
});

test('slides revise injects artifact title and lang for both initial generation and AI revision', async () => {
  const { artifacts, versions, routes } = studioStore();
  const initialHtml = deck(5, '<img src="https://evil.example/a.png" alt="Espresso bar">');
  const revisedHtml = deck(5, '<img src="data:image/png;base64,AAAA" alt="Logo">');
  const fetcher = router([
    ...routes,
    [PAGE_URL, () => Response.json({ html: initialHtml })],
    [url => url.includes(':generateContent'), () => Response.json({ candidates: [{ content: { parts: [{ text: revisedHtml }] } }] })],
  ]);
  artifacts.push(slidesArtifact('sld_meta'));

  const res1 = await handleService(call('POST', '/api/artifacts/sld_meta/revise', { instruction: 'Make a cafe deck' }), { env: websiteEnv, fetcher });
  assert.equal(res1.status, 201);
  const v1 = (await res1.json()).version.content;
  assert.match(v1, /<html lang="en">/);
  assert.match(v1, /<title>Cafe deck<\/title>/);
  assert.equal(/<img\b/i.test(v1), false);
  assert.match(v1, /Espresso bar/);

  const res2 = await handleService(call('POST', '/api/artifacts/sld_meta/revise', { instruction: 'Add logo' }), { env: websiteEnv, fetcher });
  assert.equal(res2.status, 201);
  const v2 = (await res2.json()).version.content;
  assert.match(v2, /<html lang="en">/);
  assert.match(v2, /<title>Cafe deck<\/title>/);
  assert.match(v2, /<img src="data:image\/png;base64,AAAA" alt="Logo">/);
  assert.equal(versions.length, 2);
});

test('POST /api/artifacts/:id/edit and /restore sanitize slides HTML and reject invalid decks with 400', async () => {
  const { artifacts, versions, routes } = studioStore();
  artifacts.push(slidesArtifact('sld_test'));
  const v1Id = '11111111-0000-4000-8000-000000000201';
  const legacyDirtyDeck = deck(5, '<iframe srcdoc="inert-marker"></iframe><script>alert(1)</script>');
  versions.push({ id: v1Id, owner_id: UID, artifact_id: 'sld_test', version_num: 1, content: legacyDirtyDeck, prompt_note: 'Legacy', created_at: '2026-12-15T00:00:00Z' });
  const fetcher = router(routes);

  const editRes = await handleService(call('POST', '/api/artifacts/sld_test/edit', { content: legacyDirtyDeck }), { env: websiteEnv, fetcher });
  assert.equal(editRes.status, 201);
  const edited = (await editRes.json()).version.content;
  assert.doesNotMatch(edited, /<iframe|srcdoc|inert-marker|<script/i);
  assert.equal((edited.match(/<section>/g) || []).length, 5);

  const badEdit = await handleService(call('POST', '/api/artifacts/sld_test/edit', { content: deck(2, '<iframe srcdoc="x"></iframe>') }), { env: websiteEnv, fetcher });
  assert.equal(badEdit.status, 400);
  assert.equal((await badEdit.json()).error, 'This slides deck could not be saved.');

  const restoreRes = await handleService(call('POST', '/api/artifacts/sld_test/restore', { versionId: v1Id }), { env: websiteEnv, fetcher });
  assert.equal(restoreRes.status, 201);
  const restored = (await restoreRes.json()).version.content;
  assert.doesNotMatch(restored, /<iframe|srcdoc|inert-marker|<script/i);
  assert.equal((restored.match(/<section>/g) || []).length, 5);
});

test('POST /api/artifacts/:id/edit and /restore sanitize inline SVG image artifacts and reject broken SVG', async () => {
  const { artifacts, versions, routes } = studioStore();
  artifacts.push({ owner_id: UID, artifact_id: 'img_svg', title: 'Diagram', type: 'Image', kind: 'image', timestamp: 'Today', size_bytes: 0, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  const v1Id = '11111111-0000-4000-8000-000000000202';
  const dirtySvg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="10"/><foreignObject><iframe srcdoc="inert-marker"></iframe></foreignObject><script>x()</script></svg>';
  versions.push({ id: v1Id, owner_id: UID, artifact_id: 'img_svg', version_num: 1, content: dirtySvg, prompt_note: 'Legacy', created_at: '2026-12-15T00:00:00Z' });
  const fetcher = router(routes);

  const editRes = await handleService(call('POST', '/api/artifacts/img_svg/edit', { content: dirtySvg }), { env: websiteEnv, fetcher });
  assert.equal(editRes.status, 201);
  const edited = (await editRes.json()).version.content;
  assert.doesNotMatch(edited, /foreignObject|iframe|srcdoc|inert-marker|script/i);
  assert.match(edited, /<circle r="10"\/>/);

  const badEdit = await handleService(call('POST', '/api/artifacts/img_svg/edit', { content: '<script>alert(1)</script>' }), { env: websiteEnv, fetcher });
  assert.equal(badEdit.status, 400);

  const restoreRes = await handleService(call('POST', '/api/artifacts/img_svg/restore', { versionId: v1Id }), { env: websiteEnv, fetcher });
  assert.equal(restoreRes.status, 201);
  const restored = (await restoreRes.json()).version.content;
  assert.doesNotMatch(restored, /foreignObject|iframe|srcdoc|inert-marker|script/i);
});

test('PUT and PATCH /api/artifacts/:id validate and sanitize stored versions on kind change', async () => {
  const { artifacts, versions, routes } = studioStore();
  // Extend studioStore versions route to support PATCH on dua_artifact_versions.
  const patchableRoutes = routes.map(([match, handler]) => [match, (url, init) => {
    if (url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`) && init.method === 'PATCH') {
      const q = new URL(url).searchParams;
      const vid = q.get('id')?.replace('eq.', '');
      const idx = versions.findIndex(v => String(v.id) === vid);
      if (idx >= 0) versions[idx] = { ...versions[idx], ...JSON.parse(init.body) };
      return new Response(null, { status: 204 });
    }
    return handler(url, init);
  }]);
  const fetcher = router(patchableRoutes);

  // 1. Code artifact with non-HTML content cannot be re-kinded to website or slides.
  artifacts.push({ owner_id: UID, artifact_id: 'code_1', title: 'Snippet', type: 'Code', kind: 'code', timestamp: 'Today', size_bytes: 20, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  versions.push({ id: '11111111-0000-4000-8000-000000000301', owner_id: UID, artifact_id: 'code_1', version_num: 1, content: '<script>alert(1)</script>', prompt_note: 'Code', created_at: '2026-12-15T00:00:00Z' });

  const badPut = await handleService(call('PUT', '/api/artifacts/code_1', { kind: 'website' }), { env: websiteEnv, fetcher });
  assert.equal(badPut.status, 400);
  assert.equal(artifacts[0].kind, 'code');

  const badPatch = await handleService(call('PATCH', '/api/artifacts/code_1', { kind: 'slides' }), { env: websiteEnv, fetcher });
  assert.equal(badPatch.status, 400);
  assert.equal(artifacts[0].kind, 'code');

  const badImgPatch = await handleService(call('PATCH', '/api/artifacts/code_1', { kind: 'image' }), { env: websiteEnv, fetcher });
  assert.equal(badImgPatch.status, 400);
  assert.equal(artifacts[0].kind, 'code');

  // 2. Other artifact with dirty HTML page sanitizes stored versions when re-kinded to website.
  artifacts.push({ owner_id: UID, artifact_id: 'oth_1', title: 'Draft', type: 'File', kind: 'other', timestamp: 'Today', size_bytes: 100, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
  versions.push({ id: '11111111-0000-4000-8000-000000000302', owner_id: UID, artifact_id: 'oth_1', version_num: 1, content: '<!DOCTYPE html><html><body><h1>Hi</h1><iframe srcdoc="inert-marker"></iframe></body></html>', prompt_note: 'Draft', created_at: '2026-12-15T00:00:00Z' });

  const okPatch = await handleService(call('PATCH', '/api/artifacts/oth_1', { kind: 'website' }), { env: websiteEnv, fetcher });
  assert.equal(okPatch.status, 200);
  assert.equal((await okPatch.json()).artifact.kind, 'website');
  const storedV = versions.find(v => v.artifact_id === 'oth_1');
  assert.doesNotMatch(storedV.content, /iframe|srcdoc|inert-marker/i);
  assert.match(storedV.content, /<h1>Hi<\/h1>/);
});

function assertHasWcagBaseline(prompt) {
  assert.match(prompt, /lang/i);
  assert.match(prompt, /<title>/i);
  assert.match(prompt, /<main>/i);
  assert.match(prompt, /<h1>/i);
  assert.match(prompt, /4\.5:1/);
  assert.match(prompt, /3:1/);
  assert.match(prompt, /:focus-visible/);
  assert.match(prompt, /alt=""/);
  assert.match(prompt, /aria-hidden="true"/);
}

test('subsequent website and slides revisions include WCAG 2.2 rules in the Gemini prompt, while non-HTML artifacts omit them', async () => {
  const reviseEnv = { ...websiteEnv, GEMINI_API_KEY: 'test-gemini-key' };
  const geminiRoute = responseText => [
    url => url.includes(':generateContent'),
    () => Response.json({ candidates: [{ content: { parts: [{ text: responseText }] } }] }),
  ];

  // 1. Website subsequent revision (v1 already exists)
  {
    const { artifacts, versions, routes } = studioStore();
    const revisedHtml = '<!DOCTYPE html><html lang="en"><head><title>Cafe</title></head><body><main><h1>Updated Cafe</h1></main></body></html>';
    const fetcher = router([...routes, geminiRoute(revisedHtml)]);
    artifacts.push({ owner_id: UID, artifact_id: 'web_rev', title: 'Cafe page', type: 'Website', kind: 'website', timestamp: 'Today', size_bytes: 50, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
    versions.push({ id: 'v1-web', artifact_id: 'web_rev', owner_id: UID, version_num: 1, content: '<!DOCTYPE html><html><body><h1>Cafe</h1></body></html>', prompt_note: 'Initial', created_at: '2026-12-15T00:00:00Z' });

    const res = await handleService(call('POST', '/api/artifacts/web_rev/revise', { instruction: 'Use warmer colors' }), { env: reviseEnv, fetcher });
    assert.equal(res.status, 201);
    const geminiCalls = fetcher.calls.filter(item => item.url.includes(':generateContent'));
    assert.equal(geminiCalls.length, 1);
    const prompt = geminiCalls[0].json.contents[0].parts[0].text;
    assertHasWcagBaseline(prompt);
    assert.equal(prompt.includes('prefers-reduced-motion'), false);
  }

  // 2. Slides subsequent revision (v1 already exists)
  {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, geminiRoute(deck(5))]);
    artifacts.push(slidesArtifact('sld_rev'));
    versions.push({ id: 'v1-sld', artifact_id: 'sld_rev', owner_id: UID, version_num: 1, content: deck(5), prompt_note: 'Initial', created_at: '2026-12-15T00:00:00Z' });

    const res = await handleService(call('POST', '/api/artifacts/sld_rev/revise', { instruction: 'Shorten slide titles' }), { env: reviseEnv, fetcher });
    assert.equal(res.status, 201);
    const geminiCalls = fetcher.calls.filter(item => item.url.includes(':generateContent'));
    assert.equal(geminiCalls.length, 1);
    const prompt = geminiCalls[0].json.contents[0].parts[0].text;
    assertHasWcagBaseline(prompt);
    assert.match(prompt, /prefers-reduced-motion:\s*reduce/);
    assert.match(prompt, /scroll-snap-type:\s*none/);
  }

  // 3. Non-HTML document revision omits HTML WCAG 2.2 and reduced-motion rules
  {
    const { artifacts, versions, routes } = studioStore();
    const fetcher = router([...routes, geminiRoute('# Updated Notes\n\nShort summary.')]);
    artifacts.push({ owner_id: UID, artifact_id: 'doc_rev', title: 'Notes', type: 'Document', kind: 'document', timestamp: 'Today', size_bytes: 20, url: null, created_at_ms: 1000, updated_at_ms: 1000 });
    versions.push({ id: 'v1-doc', artifact_id: 'doc_rev', owner_id: UID, version_num: 1, content: '# Notes\n\nInitial draft.', prompt_note: 'Initial', created_at: '2026-12-15T00:00:00Z' });

    const res = await handleService(call('POST', '/api/artifacts/doc_rev/revise', { instruction: 'Make it concise' }), { env: reviseEnv, fetcher });
    assert.equal(res.status, 201);
    const geminiCalls = fetcher.calls.filter(item => item.url.includes(':generateContent'));
    assert.equal(geminiCalls.length, 1);
    const prompt = geminiCalls[0].json.contents[0].parts[0].text;
    assert.equal(prompt.includes('WCAG 2.2'), false);
    assert.equal(prompt.includes(':focus-visible'), false);
    assert.equal(prompt.includes('prefers-reduced-motion'), false);
  }
});
