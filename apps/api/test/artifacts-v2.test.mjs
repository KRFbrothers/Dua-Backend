import test from 'node:test';
import assert from 'node:assert/strict';
import { handleService } from '../src/server/service-handler.mjs';
import { detectArtifact, kindFromType, triggerArtifactAutoSave, ARTIFACT_KINDS, artifactPreview, saveFileArtifacts, PREVIEW_MAX } from '../src/core/artifact-autosave.mjs';
import { filesEnv, router, SUPA, UID, OTHER } from './files-helpers.mjs';

const env = filesEnv;
const CONV = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function call(method, path, body, { token = 'user-token' } = {}) {
  return new Request('https://dua.test' + path, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

/** dua_artifacts fake: owner filter, saved/kind/conversation_id/title filters, upsert, PATCH. */
function artifactsTable(seed = []) {
  const rows = seed.map(row => ({ ...row }));
  const routes = [[url => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`), (url, init) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const q = new URL(url).searchParams;
    const owner = q.get('owner_id')?.replace('eq.', '');
    if (method === 'GET') {
      // RLS stand-in: the fake only ever answers the caller's rows.
      let list = rows.filter(row => row.owner_id === UID);
      if (q.get('artifact_id')) list = list.filter(row => row.artifact_id === q.get('artifact_id').replace('eq.', ''));
      if (q.get('saved')) list = list.filter(row => String(row.saved === true) === q.get('saved').replace('is.', ''));
      if (q.get('kind')) list = list.filter(row => row.kind === q.get('kind').replace('eq.', ''));
      if (q.get('conversation_id')) list = list.filter(row => row.conversation_id === q.get('conversation_id').replace('eq.', ''));
      if (q.get('title')) {
        const needle = q.get('title').replace('ilike.', '').replace(/\*/g, '').toLowerCase();
        list = list.filter(row => row.title.toLowerCase().includes(needle));
      }
      return Response.json(list);
    }
    if (method === 'POST') {
      const at = rows.findIndex(row => row.owner_id === body.owner_id && row.artifact_id === body.artifact_id);
      if (at >= 0) rows[at] = body; else rows.push(body);
      return Response.json([body], { status: 201 });
    }
    if (method === 'PATCH') {
      const id = q.get('artifact_id')?.replace('eq.', '');
      const at = rows.findIndex(row => row.artifact_id === id && row.owner_id === owner && owner === UID);
      if (at < 0) return Response.json([]);
      rows[at] = { ...rows[at], ...body };
      return Response.json([rows[at]]);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  }]];
  return { rows, routes };
}

const row = (id, extra = {}) => ({
  owner_id: UID, artifact_id: id, title: id, type: 'Document', timestamp: '', size_bytes: 10, url: null,
  created_at_ms: 1, updated_at_ms: 1, kind: 'document', saved: false, source: 'manual', conversation_id: null, agent_id: null, ...extra,
});

test('v2: POST stores kind, saved, conversationId and agentId; kind defaults from type', async () => {
  const { rows, routes } = artifactsTable();
  const fetcher = router(routes);
  const res = await handleService(call('POST', '/api/artifacts', { id: 'art_a', title: 'Landing page', type: 'Webpage', saved: true, conversationId: CONV, agentId: 'ui-critic' }), { env, fetcher });
  assert.equal(res.status, 201);
  const { artifact } = await res.json();
  assert.equal(artifact.kind, 'website');
  assert.equal(artifact.saved, true);
  assert.equal(artifact.source, 'manual');
  assert.equal(artifact.conversationId, CONV);
  assert.equal(artifact.agentId, 'ui-critic');
  assert.equal(rows[0].conversation_id, CONV);
  assert.equal(rows[0].source, 'manual');

  const explicit = await handleService(call('POST', '/api/artifacts', { id: 'art_b', title: 'Notes', type: 'Webpage', kind: 'document' }), { env, fetcher });
  assert.equal((await explicit.json()).artifact.kind, 'document');
});

test('v2: POST refuses a bad kind, saved, conversationId or agentId before any database write', async () => {
  const { rows, routes } = artifactsTable();
  const fetcher = router(routes);
  for (const bad of [{ kind: 'video' }, { saved: 'yes' }, { conversationId: 'not-a-uuid' }, { agentId: 'Bad Agent' }]) {
    const res = await handleService(call('POST', '/api/artifacts', { id: 'art_x', title: 'x', type: 'Doc', ...bad }), { env, fetcher });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  assert.equal(rows.length, 0);
});

test('v2: PUT renames, bookmarks and re-kinds the caller\'s own artifact', async () => {
  const { rows, routes } = artifactsTable([row('art_a')]);
  const fetcher = router(routes);

  const renamed = await handleService(call('PUT', '/api/artifacts/art_a', { title: '  Q3 plan  ' }), { env, fetcher });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json()).artifact.title, 'Q3 plan');
  assert.ok(rows[0].updated_at_ms > 1, 'rename moves the artifact to the top');

  const before = rows[0].updated_at_ms;
  const saved = await handleService(call('PUT', '/api/artifacts/art_a', { saved: true }), { env, fetcher });
  assert.equal((await saved.json()).artifact.saved, true);
  assert.equal(rows[0].updated_at_ms, before, 'a bookmark does not reorder the list');

  const kinded = await handleService(call('PUT', '/api/artifacts/art_a', { kind: 'code' }), { env, fetcher });
  assert.equal((await kinded.json()).artifact.kind, 'code');

  const patch = fetcher.find(`${SUPA}/rest/v1/dua_artifacts`).filter(c => c.method === 'PATCH');
  assert.equal(patch.length, 3);
  for (const c of patch) {
    assert.match(c.url, new RegExp(`owner_id=eq.${UID}`));
    assert.equal(c.headers.get('authorization'), 'Bearer user-token');
  }
});

test('v2: PUT refuses an empty or invalid body and answers 404 for another account\'s artifact', async () => {
  const { rows, routes } = artifactsTable([row('art_mine'), row('art_theirs', { owner_id: OTHER })]);
  const fetcher = router(routes);
  for (const bad of [{}, { title: '' }, { title: 'x'.repeat(201) }, { saved: 1 }, { kind: 'movie' }]) {
    const res = await handleService(call('PUT', '/api/artifacts/art_mine', bad), { env, fetcher });
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
  const stranger = await handleService(call('PUT', '/api/artifacts/art_theirs', { title: 'mine now' }), { env, fetcher });
  assert.equal(stranger.status, 404);
  assert.equal(rows.find(r => r.artifact_id === 'art_theirs').title, 'art_theirs');
});

test('v2: GET filters by saved, kind, conversation and title, and refuses bad filters', async () => {
  const { routes } = artifactsTable([
    row('art_saved', { saved: true, title: 'Launch deck', kind: 'website' }),
    row('art_doc', { title: 'Weekly report', conversation_id: CONV }),
    row('art_other', { owner_id: OTHER, saved: true, title: 'Launch secret' }),
  ]);
  const fetcher = router(routes);
  const ids = async path => (await (await handleService(call('GET', path), { env, fetcher })).json()).artifacts.map(a => a.id);
  assert.deepEqual(await ids('/api/artifacts?saved=true'), ['art_saved']);
  assert.deepEqual(await ids('/api/artifacts?kind=document'), ['art_doc']);
  assert.deepEqual(await ids('/api/artifacts?kind=all'), ['art_saved', 'art_doc']);
  assert.deepEqual(await ids(`/api/artifacts?conversation_id=${CONV}`), ['art_doc']);
  assert.deepEqual(await ids('/api/artifacts?q=launch'), ['art_saved']);
  for (const bad of ['saved=maybe', 'kind=video', 'conversation_id=nope', 'q=' + 'x'.repeat(500)]) {
    assert.equal((await handleService(call('GET', '/api/artifacts?' + bad), { env, fetcher })).status, 400, bad);
  }
});

test('v2: an artifact row from before the migration still reads, with kind from type', async () => {
  const old = { owner_id: UID, artifact_id: 'art_old', title: 'Old', type: 'Image', timestamp: '', size_bytes: 1, url: null, created_at_ms: 1, updated_at_ms: 1 };
  const { routes } = artifactsTable([old]);
  const res = await handleService(call('GET', '/api/artifacts'), { env, fetcher: router(routes) });
  const [artifact] = (await res.json()).artifacts;
  assert.equal(artifact.kind, 'image');
  assert.equal(artifact.saved, false);
  assert.equal(artifact.source, 'manual');
});

test('kindFromType follows the migration backfill rules', () => {
  assert.equal(kindFromType('Webpage'), 'website');
  // 202612310001: a new deck or slide type is 'slides' (old rows are not backfilled).
  assert.equal(kindFromType('Slides'), 'slides');
  assert.equal(kindFromType('Pitch deck'), 'slides');
  assert.equal(kindFromType('PNG'), 'image');
  assert.equal(kindFromType('Kotlin'), 'code');
  assert.equal(kindFromType('CSV'), 'data');
  assert.equal(kindFromType('PDF'), 'document');
  assert.equal(kindFromType('zip'), 'other');
  assert.deepEqual(ARTIFACT_KINDS, ['website', 'slides', 'document', 'image', 'code', 'data', 'other']);
});

const page = `<!doctype html>\n<html><head><title>Bakery Landing</title></head><body><h1>Fresh bread</h1>${'<p>Daily loaves.</p>'.repeat(20)}</body></html>`;

test('detectArtifact finds a page, an SVG, one linked image, a markdown block and a long document', () => {
  const web = detectArtifact('Here you go:\n```html\n' + page + '\n```\nEnjoy.');
  assert.equal(web.kind, 'website');
  assert.equal(web.title, 'Bakery Landing');
  assert.equal(web.content, page);

  const svg = detectArtifact('```svg\n<svg xmlns="http://www.w3.org/2000/svg"><title>Logo</title><circle r="4"/></svg>\n```');
  assert.equal(svg.kind, 'image');
  assert.equal(svg.title, 'Logo');

  const img = detectArtifact('Done: ![Sunset over Goa](https://cdn.example.com/a.png)');
  assert.equal(img.kind, 'image');
  assert.equal(img.url, 'https://cdn.example.com/a.png');
  assert.equal(img.title, 'Sunset over Goa');

  const md = detectArtifact('```markdown\n# Trip plan\n' + 'Day plan line.\n'.repeat(40) + '```');
  assert.equal(md.kind, 'document');
  assert.equal(md.title, 'Trip plan');

  const long = '# Market report\n' + 'Intro text. '.repeat(60) + '\n## Findings\n' + 'Point. '.repeat(80) + '\n## Next steps\n' + 'Do it. '.repeat(40);
  const doc = detectArtifact(long);
  assert.equal(doc.kind, 'document');
  assert.equal(doc.title, 'Market report');
  assert.equal(doc.content, long);
});

test('detectArtifact ignores ordinary replies, short snippets, unsafe links and several images', () => {
  assert.equal(detectArtifact('Sure, Paris is the capital of France.'), null);
  assert.equal(detectArtifact('```html\n<b>hi</b>\n```'), null);
  assert.equal(detectArtifact('```js\nconsole.log(1)\n```'), null);
  assert.equal(detectArtifact('![x](javascript:alert(1))'), null);
  assert.equal(detectArtifact('![x](https://u:p@cdn.example.com/a.png)'), null);
  assert.equal(detectArtifact('![a](https://x.example/a.png) ![b](https://x.example/b.png)'), null);
  assert.equal(detectArtifact('# One heading\n' + 'word '.repeat(500)), null);
  assert.equal(detectArtifact(''), null);
  assert.equal(detectArtifact(null), null);
  // An unclosed fence is not a page.
  assert.equal(detectArtifact('```html\n' + page), null);
  // Over the size cap: nothing is saved.
  assert.equal(detectArtifact('```html\n<html><body>' + 'x'.repeat(200_001) + '</body></html>\n```'), null);
});

test('detectArtifact falls back to the user\'s first line for an untitled page', () => {
  const untitled = '<html><body>' + '<p>Menu item</p>'.repeat(30) + '</body></html>';
  const found = detectArtifact('```html\n' + untitled + '\n```', { userText: 'Make a cafe menu page\nwith prices' });
  assert.equal(found.title, 'Make a cafe menu page');
});

function autosaveFetcher() {
  const calls = [];
  let done;
  const finished = new Promise(resolve => { done = resolve; });
  const fetcher = async (url, init = {}) => {
    calls.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    if (String(url).endsWith('/dua_artifact_versions')) done();
    return new Response(null, { status: 201 });
  };
  return { calls, fetcher, finished };
}

test('auto-save writes one chat artifact plus version 1 with the owner token, never a service key', async () => {
  const { calls, fetcher, finished } = autosaveFetcher();
  triggerArtifactAutoSave({
    assistantText: '```html\n' + page + '\n```', userText: 'bakery page', conversationId: CONV, agentId: 'ui-critic',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await finished;
  assert.equal(calls.length, 2);
  const [artifact, version] = calls;
  assert.equal(artifact.url, `${SUPA}/rest/v1/dua_artifacts`);
  assert.equal(artifact.body.source, 'chat');
  assert.equal(artifact.body.kind, 'website');
  assert.equal(artifact.body.conversation_id, CONV);
  assert.equal(artifact.body.agent_id, 'ui-critic');
  assert.equal(artifact.body.owner_id, UID);
  const expectedPage = page
    .replace(/^<!doctype html>/i, '<!DOCTYPE html>')
    .replace('<html>', '<html lang="en">');
  assert.equal(artifact.body.size_bytes, Buffer.byteLength(expectedPage, 'utf8'));
  assert.match(artifact.body.artifact_id, /^art_[0-9a-f]{20}$/);
  assert.equal(version.body.artifact_id, artifact.body.artifact_id);
  assert.equal(version.body.version_num, 1);
  assert.equal(version.body.content, expectedPage);
  for (const c of calls) {
    assert.equal(c.headers.get('authorization'), 'Bearer user-token');
    assert.equal(c.headers.get('apikey'), env.SUPABASE_ANON_KEY);
  }
});

test('auto-save injects lang and detected title into an untitled website page', async () => {
  const { calls, fetcher, finished } = autosaveFetcher();
  const untitledPage = `<!doctype html><html><body><h1>Cafe Menu</h1>${'<p>Fresh coffee.</p>'.repeat(20)}</body></html>`;
  triggerArtifactAutoSave({
    assistantText: '```html\n' + untitledPage + '\n```',
    userText: 'Make a cafe menu',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await finished;
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.content, /<html lang="en"><head><title>Cafe Menu<\/title><\/head>/);
});

test('auto-save sanitizes a website page before storing the artifact and version', async () => {
  const { calls, fetcher, finished } = autosaveFetcher();
  const unsafePage = page.replace('</body>', '<script>alert(1)</script></body>');
  triggerArtifactAutoSave({
    assistantText: '```html\n' + unsafePage + '\n```',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await finished;

  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.kind, 'website');
  assert.equal(calls[0].body.size_bytes, Buffer.byteLength(calls[1].body.content, 'utf8'));
  assert.doesNotMatch(calls[1].body.content, /<script\b|alert\(1\)/i);
  assert.match(calls[1].body.content, /<h1>Fresh bread<\/h1>/);
});

test('auto-save writes nothing when website sanitization leaves no page', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(null, { status: 201 }); };
  const hiddenPage = '<script><html><body>' + 'hidden page content. '.repeat(20) + '</body></html></script>';
  triggerArtifactAutoSave({
    assistantText: '```html\n' + hiddenPage + '\n```',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, []);
});

test('auto-save sanitizes inline SVG blocks before storing the artifact and version', async () => {
  const { calls, fetcher, finished } = autosaveFetcher();
  const dirtySvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" onload="alert(1)">'
    + '<title>Logo</title><circle cx="50" cy="50" r="40" fill="url(#g1)"/>'
    + '<foreignObject><iframe srcdoc="inert-marker"></iframe></foreignObject>'
    + '<script>alert(1)</script><use href="https://evil.example/sprite.svg#a"/>'
    + '<set attributeName="href" to="javascript:alert(1)"/></svg>';
  triggerArtifactAutoSave({
    assistantText: 'Here is the logo:\n```svg\n' + dirtySvg + '\n```',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await finished;

  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.kind, 'image');
  assert.equal(calls[0].body.size_bytes, Buffer.byteLength(calls[1].body.content, 'utf8'));
  const saved = calls[1].body.content;
  assert.doesNotMatch(saved, /foreignObject|iframe|srcdoc|inert-marker|script|onload|evil\.example|javascript:/i);
  assert.match(saved, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 100 100">/);
  assert.match(saved, /<circle cx="50" cy="50" r="40" fill="url\(#g1\)"\/>/);
});

test('auto-save skips saving when inline SVG sanitization yields empty content', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(null, { status: 201 }); };
  const brokenSvg = '<svg><script>alert(1)</svg>';
  triggerArtifactAutoSave({
    assistantText: '```svg\n' + brokenSvg + '\n```',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, []);
});

test('auto-save silently skips oversized website HTML blocks over 100 KB', async () => {
  const calls = [];
  const fetcher = async (url, init) => { calls.push({ url: String(url), body: JSON.parse(init.body) }); return new Response(null, { status: 201 }); };
  const hugePage = '<!DOCTYPE html><html><body><h1>Too big</h1>' + 'x'.repeat(100 * 1024 + 50) + '</body></html>';
  triggerArtifactAutoSave({
    assistantText: '```html\n' + hugePage + '\n```',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(calls, []);
});

test('auto-save does nothing for a plain reply, when switched off, or without a signed-in owner', async () => {
  const seen = [];
  const fetcher = async url => { seen.push(url); return new Response(null, { status: 201 }); };
  const owner = { user: { id: UID }, token: 'user-token' };
  triggerArtifactAutoSave({ assistantText: 'Just text.', owner, env, fetcher });
  triggerArtifactAutoSave({ assistantText: '```html\n' + page + '\n```', owner, env: { ...env, DISABLE_ARTIFACT_AUTOSAVE: '1' }, fetcher });
  triggerArtifactAutoSave({ assistantText: '```html\n' + page + '\n```', owner: null, env, fetcher });
  triggerArtifactAutoSave({ assistantText: '```html\n' + page + '\n```', owner, env: { ...env, SUPABASE_ANON_KEY: 'sb_secret_x' }, fetcher });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen, []);
});

test('auto-save drops an invalid conversation or agent id instead of failing the save', async () => {
  const { calls, fetcher, finished } = autosaveFetcher();
  triggerArtifactAutoSave({
    assistantText: '```html\n' + page + '\n```', conversationId: 'nope', agentId: 'Bad Id',
    owner: { user: { id: UID }, token: 'user-token' }, env, fetcher,
  });
  await finished;
  assert.equal(calls[0].body.conversation_id, null);
  assert.equal(calls[0].body.agent_id, null);
});

test('auto-save skips version 1 when the artifact insert is refused, and never throws', async () => {
  const seen = [];
  const fetcher = async url => { seen.push(String(url)); return new Response('{}', { status: 400 }); };
  triggerArtifactAutoSave({ assistantText: '```html\n' + page + '\n```', owner: { user: { id: UID }, token: 'user-token' }, env, fetcher });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(seen, [`${SUPA}/rest/v1/dua_artifacts`]);
});

test('a stored chat reply with a page is auto-saved to the library, linked to its chat and agent', async () => {
  const { prepareConversationChat } = await import('../src/core/conversations.mjs');
  let versionWritten;
  const written = new Promise(resolve => { versionWritten = resolve; });
  const fetcher = router([
    [`${SUPA}/rest/v1/dua_conversations`, () => Response.json([{ id: CONV, agent_id: 'ui-critic', kind: 'chat' }])],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_messages`) && init.method === 'POST', (url, init) => Response.json([JSON.parse(init.body)], { status: 201 })],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_artifacts`) && init.method === 'POST', () => new Response(null, { status: 201 })],
    [(url, init) => url.startsWith(`${SUPA}/rest/v1/dua_artifact_versions`) && init.method === 'POST', () => { versionWritten(); return new Response(null, { status: 201 }); }],
    [(url, init) => (init.method || 'GET') === 'GET', () => Response.json([])],
  ]);
  const quietEnv = { ...env, DISABLE_MEMORY_EXTRACTION: '1' };
  const data = { conversation_id: CONV, messages: [{ role: 'user', content: 'Make a bakery landing page' }] };
  const chat = await prepareConversationChat(call('POST', '/api/chat', data), data, { env: quietEnv, fetcher });
  await chat.commitAssistantMessage({ text: 'Here:\n```html\n' + page + '\n```', model: 'test' });
  await written;
  const [saved] = fetcher.find(`${SUPA}/rest/v1/dua_artifacts`).filter(c => c.method === 'POST');
  assert.equal(saved.json.source, 'chat');
  assert.equal(saved.json.kind, 'website');
  assert.equal(saved.json.title, 'Bakery Landing');
  assert.equal(saved.json.conversation_id, CONV);
  assert.equal(saved.json.agent_id, 'ui-critic');
  assert.equal(saved.headers.get('authorization'), 'Bearer user-token');
});

// Artifact files and previews (202612110001).

const IMG = `${UID}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png`;
const PDF = `${UID}/bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee.pdf`;

test('artifactPreview keeps readable text only, capped at 280 characters', () => {
  assert.equal(artifactPreview('<html><style>a{color:red}</style><body><h1>Hi &amp; bye</h1><p>Para</p></body></html>'), 'Hi & bye Para');
  assert.equal(artifactPreview('# Title\n\n- **bold** [link](https://x.test) ![pic](https://y.test/a.png)'), 'Title bold link');
  assert.equal(artifactPreview('<svg><circle r="1"/></svg>'), '');
  assert.equal(artifactPreview('<p>a &amp;lt;b&amp;gt; c</p>'), 'a &lt;b&gt; c', 'decoded once, never twice');
  const long = artifactPreview('word '.repeat(200));
  assert.equal(long.length, PREVIEW_MAX);
  assert.ok(long.endsWith('…'));
});

test('a create with a stored file keeps it only in the caller\'s own folder', async () => {
  const table = artifactsTable();
  const fetcher = router(table.routes);
  const ok = await handleService(call('POST', '/api/artifacts', { id: 'art_pdf', title: 'Brief', type: 'Document', filePath: PDF, mimeType: 'application/pdf' }), { env, fetcher });
  assert.equal(ok.status, 201);
  const body = await ok.json();
  assert.equal(body.artifact.filePath, PDF);
  assert.equal(body.artifact.mimeType, 'application/pdf');
  assert.equal(table.rows[0].file_path, PDF);

  const foreign = await handleService(call('POST', '/api/artifacts', { id: 'art_x', title: 'X', type: 'Image', filePath: `${OTHER}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png`, mimeType: 'image/png' }), { env, fetcher });
  assert.equal(foreign.status, 400);
  const wrongType = await handleService(call('POST', '/api/artifacts', { id: 'art_y', title: 'Y', type: 'Image', filePath: IMG, mimeType: 'image/gif' }), { env, fetcher });
  assert.equal(wrongType.status, 400);
  const plain = await handleService(call('POST', '/api/artifacts', { id: 'art_z', title: 'Z', type: 'Document' }), { env, fetcher });
  assert.equal(plain.status, 201);
  assert.equal('file_path' in table.rows.at(-1), false, 'a create without a file sends no file columns');
});

test('the list signs stored images in one batch and uses an image link as its own thumbnail', async () => {
  const table = artifactsTable([
    { owner_id: UID, artifact_id: 'a_img', title: 'Cat', type: 'Image', kind: 'image', file_path: IMG, mime_type: 'image/png', updated_at_ms: 3 },
    { owner_id: UID, artifact_id: 'a_pdf', title: 'Brief', type: 'Document', kind: 'document', file_path: PDF, mime_type: 'application/pdf', preview: 'Short brief', updated_at_ms: 2 },
    { owner_id: UID, artifact_id: 'a_link', title: 'Dog', type: 'Image', kind: 'image', url: 'https://img.test/dog.png', updated_at_ms: 1 },
  ]);
  const fetcher = router([
    [(url, init) => url === `${SUPA}/storage/v1/object/sign/dua-files` && init.method === 'POST', (url, init) => Response.json(
      JSON.parse(init.body).paths.map(path => ({ path, signedURL: `/object/sign/dua-files/${path}?token=t-${path.length}` })))],
    ...table.routes,
  ]);
  const res = await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  assert.equal(res.status, 200);
  const list = (await res.json()).artifacts;
  const byId = Object.fromEntries(list.map(item => [item.id, item]));
  assert.ok(byId.a_img.thumbnailUrl.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/${IMG}?token=`));
  assert.equal(byId.a_pdf.thumbnailUrl, null, 'only images get a thumbnail');
  assert.equal(byId.a_pdf.preview, 'Short brief');
  assert.equal(byId.a_link.thumbnailUrl, 'https://img.test/dog.png');
  const signs = fetcher.find(`${SUPA}/storage/v1/object/sign`);
  assert.equal(signs.length, 1);
  assert.deepEqual(signs[0].json.paths, [IMG]);
  assert.equal(signs[0].headers.get('authorization'), 'Bearer user-token');
});

test('a Storage failure leaves thumbnails empty but the list still loads', async () => {
  const table = artifactsTable([{ owner_id: UID, artifact_id: 'a_img', title: 'Cat', type: 'Image', kind: 'image', file_path: IMG, mime_type: 'image/png', updated_at_ms: 1 }]);
  const fetcher = router([
    [`${SUPA}/storage/v1/object/sign`, () => Response.json({ error: 'boom' }, { status: 500 })],
    ...table.routes,
  ]);
  const res = await handleService(call('GET', '/api/artifacts'), { env, fetcher });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).artifacts[0].thumbnailUrl, null);
});

test('GET /api/artifacts/:id/file signs the stored file for ten minutes, and 404s without one', async () => {
  const table = artifactsTable([
    { owner_id: UID, artifact_id: 'a_pdf', title: 'Brief', type: 'Document', kind: 'document', file_path: PDF, mime_type: 'application/pdf', updated_at_ms: 1 },
    { owner_id: UID, artifact_id: 'a_doc', title: 'Notes', type: 'Document', kind: 'document', updated_at_ms: 1 },
  ]);
  const fetcher = router([
    [(url, init) => url.startsWith(`${SUPA}/storage/v1/object/sign/dua-files/`) && init.method === 'POST', url => Response.json({ signedURL: `/object/sign/dua-files/${PDF}?token=one` })],
    ...table.routes,
  ]);
  const res = await handleService(call('GET', '/api/artifacts/a_pdf/file'), { env, fetcher });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mimeType, 'application/pdf');
  assert.equal(body.expiresIn, 600);
  assert.ok(body.url.endsWith('?token=one'));
  assert.equal(fetcher.find(`${SUPA}/storage/v1/object/sign/dua-files/`)[0].json.expiresIn, 600);

  assert.equal((await handleService(call('GET', '/api/artifacts/a_doc/file'), { env, fetcher })).status, 404);
  assert.equal((await handleService(call('POST', '/api/artifacts/a_pdf/file'), { env, fetcher })).status, 405);
});

test('saveFileArtifacts writes one image artifact per stored image in the owner\'s folder', async () => {
  const fetcher = router([[`${SUPA}/rest/v1/dua_artifacts`, () => new Response(null, { status: 201 })]]);
  const saved = await saveFileArtifacts({
    files: [
      { path: IMG, mimeType: 'image/png', size: 1234 },
      { path: `${OTHER}/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.png`, mimeType: 'image/png', size: 1 },
      { path: `${UID}/cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee.mp4`, mimeType: 'video/mp4', size: 1 },
    ],
    title: '  A cat\n on a sofa ',
    owner: { user: { id: UID }, token: 'user-token' },
    env,
    fetcher,
  });
  assert.equal(saved, 1);
  const [post] = fetcher.find(`${SUPA}/rest/v1/dua_artifacts`);
  assert.equal(post.headers.get('authorization'), 'Bearer user-token');
  assert.equal(post.json.length, 1);
  assert.equal(post.json[0].file_path, IMG);
  assert.equal(post.json[0].mime_type, 'image/png');
  assert.equal(post.json[0].kind, 'image');
  assert.equal(post.json[0].title, 'A cat on a sofa');
  assert.equal(post.json[0].size_bytes, 1234);
});

test('saveFileArtifacts never throws when the database refuses', async () => {
  const fetcher = async () => { throw new Error('down'); };
  assert.equal(await saveFileArtifacts({ files: [{ path: IMG, mimeType: 'image/png' }], title: 'x', owner: { user: { id: UID }, token: 't' }, env, fetcher }), 0);
});

test('a chat auto-save stores a preview of the content', async () => {
  const seen = [];
  const fetcher = async (url, init) => { seen.push(JSON.parse(init.body)); return new Response(null, { status: 201 }); };
  triggerArtifactAutoSave({ assistantText: '```html\n' + page + '\n```', owner: { user: { id: UID }, token: 'user-token' }, env, fetcher });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(typeof seen[0].preview, 'string');
  assert.ok(seen[0].preview.length > 0 && seen[0].preview.length <= PREVIEW_MAX);
  assert.equal(seen[0].preview.includes('<'), false);
});
