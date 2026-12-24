import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeSpreadsheet, zip, xml } from './spreadsheet-fixtures.mjs';
import { officeDocumentToText } from '../src/core/office-docs.mjs';
import { handleChat, validateChat } from '../src/core/providers.mjs';
import { handleFiles } from '../src/core/files.mjs';
import { resolveChatFiles, FileContextCache, GEMINI_FILE_TTL_MS, resetFileContextCache } from '../src/core/file-context.mjs';
import { buildRequest } from '../src/core/adapters.mjs';
import { PROVIDER_DEFINITIONS } from '../src/core/providers.mjs';
import { transcribeOrder, transcribe } from '../src/core/transcribe.mjs';
import { readEvents, sseResponse, sse } from './helpers.mjs';
import { SUPA, UID, OTHER, filesEnv, path, router, storageRoutes, filesRequest, authedChat, makePdf } from './files-helpers.mjs';

const PDF = path('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pdf');
const PNG = path('bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'png');
const XLS = path('cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'xlsx');
const M4A = path('dddddddd-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'm4a');
const TXT = path('11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');
const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
const book = [{ name: 'Budget', rows: [['item', 'cost'], ['rent', 900], ['food', 300]] }];
const objects = { [PDF]: makePdf('Invoice total 4200 rupees'), [PNG]: pngBytes, [XLS]: makeSpreadsheet(book), [M4A]: Buffer.from('fake-audio'), [TXT]: Buffer.from('Quarterly notes: revenue up 12%.') };
const ref = (p, name, mimeType, extra = {}) => ({ path: p, name, mimeType, size: objects[p]?.length || 10, ...extra });
const pdfRef = ref(PDF, 'invoice.pdf', 'application/pdf');
const pngRef = ref(PNG, 'photo.png', 'image/png');
const xlsRef = ref(XLS, 'budget.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
const audioRef = ref(M4A, 'voice note.m4a', 'audio/mp4');
const txtRef = ref(TXT, 'notes.txt', 'text/plain');
const providerUrls = { Dua: 'https://generativelanguage.googleapis.com/v1beta/models/', Grok: 'https://api.x.ai/v1/responses', ChatGPT: 'https://api.openai.com/v1/responses', Claude: 'https://api.anthropic.com/v1/messages', Kimi: 'https://api.moonshot.ai/v1/chat/completions' };
const replies = {
  Dua: () => Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }),
  Grok: () => Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }),
  ChatGPT: () => Response.json({ output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] }),
  Claude: () => Response.json({ content: [{ type: 'text', text: 'ok' }] }),
  Kimi: () => Response.json({ choices: [{ message: { content: 'ok' } }] })
};
function chatFetcher(model, extra = []) {
  return router([...storageRoutes(objects), ...extra, [providerUrls[model], replies[model]]]);
}
const providerBody = (fetcher, model) => fetcher.calls.find(call => call.url.startsWith(providerUrls[model])).json;
const ask = (model, files, extra = {}) => ({ model, messages: [{ role: 'user', text: 'What is in these?', files }], ...extra });
const ENV = { ...filesEnv, OPENAI_ATTACHMENT_TYPES: 'image/png,application/pdf', ANTHROPIC_ATTACHMENT_TYPES: 'image/png,application/pdf', KIMI_ATTACHMENT_TYPES: 'image/png', GROK_ATTACHMENT_TYPES: 'image/png' };
const signCalls = fetcher => fetcher.calls.filter(call => call.method === 'POST' && call.url.startsWith(SUPA + '/storage/v1/object/sign/'));
const downloadCalls = fetcher => fetcher.calls.filter(call => call.method === 'GET' && call.url.startsWith(SUPA + '/storage/v1/object/sign/dua-files/'));

beforeEach(() => resetFileContextCache());

test('validateChat accepts stored-file refs only on user turns and caps them', () => {
  assert.equal(validateChat(ask('Dua', [pdfRef])), null);
  assert.deepEqual(validateChat({ model: 'Dua', messages: [{ role: 'model', text: 'x', files: [pdfRef] }, { role: 'user', text: 'y' }] }), ['Invalid messages.', 400]);
  assert.deepEqual(validateChat(ask('Dua', [{ ...pdfRef, path: '../etc/passwd' }])), ['Invalid messages.', 400]);
  assert.deepEqual(validateChat(ask('Dua', Array(11).fill(pdfRef))), ['Invalid messages.', 400]);
});

test('Gemini: stored PDF and image go inline, spreadsheet becomes CSV text', async () => {
  const fetcher = chatFetcher('Dua');
  const response = await handleChat(authedChat(ask('Dua', [pdfRef, pngRef, xlsRef])), { env: ENV, fetcher });
  assert.equal(response.status, 200);
  const parts = providerBody(fetcher, 'Dua').contents[0].parts;
  assert.equal(parts[0].text, 'What is in these?');
  assert.deepEqual(parts[1], { text: 'Attached file: invoice.pdf' });
  assert.deepEqual(parts[2], { inlineData: { mimeType: 'application/pdf', data: objects[PDF].toString('base64') } });
  assert.deepEqual(parts[4], { inlineData: { mimeType: 'image/png', data: pngBytes.toString('base64') } });
  assert.match(parts[5].text, /Spreadsheet "budget\.xlsx" as CSV[\s\S]*item,cost\nrent,900\nfood,300/);
  // Signed URLs are requested with the user's token (RLS applies), never a service key.
  assert.ok(fetcher.find(SUPA + '/storage/v1/object/sign/').filter(call => call.method === 'POST').every(call => call.headers.get('authorization') === 'Bearer user-token'));
});

test('Gemini: files above the inline budget go through the Files API resumable upload', async () => {
  const big = path('eeeeeeee-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pdf');
  objects[big] = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(19 * 1024 * 1024)]);
  const fetcher = chatFetcher('Dua', [
    [url => url === 'https://generativelanguage.googleapis.com/upload/v1beta/files', () => new Response('{}', { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc' } })],
    ['https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=abc', () => Response.json({ file: { name: 'files/abc', uri: 'https://generativelanguage.googleapis.com/v1beta/files/abc', mimeType: 'application/pdf', state: 'ACTIVE' } })]
  ]);
  const response = await handleChat(authedChat(ask('Dua', [ref(big, 'big.pdf', 'application/pdf')])), { env: ENV, fetcher });
  assert.equal(response.status, 200);
  const start = fetcher.calls.find(call => call.url === 'https://generativelanguage.googleapis.com/upload/v1beta/files');
  assert.equal(start.headers.get('x-goog-upload-protocol'), 'resumable');
  assert.equal(start.headers.get('x-goog-upload-command'), 'start');
  assert.equal(start.headers.get('x-goog-upload-header-content-length'), String(objects[big].length));
  assert.equal(start.headers.get('x-goog-upload-header-content-type'), 'application/pdf');
  const upload = fetcher.calls.find(call => call.url.includes('upload_id=abc'));
  assert.equal(upload.headers.get('x-goog-upload-command'), 'upload, finalize');
  assert.equal(upload.headers.get('x-goog-upload-offset'), '0');
  assert.deepEqual(providerBody(fetcher, 'Dua').contents[0].parts[2], { fileData: { mimeType: 'application/pdf', fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc' } });
  delete objects[big];
});

test('Grok: stored PDF uses an xAI input_file with a signed URL; PNG uses input_image', async () => {
  const fetcher = chatFetcher('Grok');
  const response = await handleChat(authedChat(ask('Grok', [pdfRef, pngRef])), { env: ENV, fetcher });
  assert.equal(response.status, 200);
  const content = providerBody(fetcher, 'Grok').input.at(-1).content;
  assert.deepEqual(content[2], { type: 'input_file', file_url: `${SUPA}/storage/v1/object/sign/dua-files/${PDF}?token=signed-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.pdf` });
  assert.equal(content[4].type, 'input_image');
  assert.match(content[4].image_url, /^https:\/\/proj\.supabase\.co\/storage\/v1\/object\/sign\/dua-files\/.+\.png\?token=/);
  assert.equal(fetcher.find(SUPA + '/storage/v1/object/sign/')[0].json.expiresIn, 3600);
});

test('Grok: GROK_FILE_INPUTS=0 sends extracted PDF text instead of an xAI file input', async () => {
  const fetcher = chatFetcher('Grok');
  await handleChat(authedChat(ask('Grok', [pdfRef])), { env: { ...ENV, GROK_FILE_INPUTS: '0' }, fetcher });
  assert.match(providerBody(fetcher, 'Grok').input.at(-1).content[1].text, /Invoice total 4200 rupees/);
});

test('Grok: WebP stored image gets a conversion hint (current turn)', async () => {
  const webp = path('ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'webp');
  const response = await handleChat(authedChat(ask('Grok', [ref(webp, 'a.webp', 'image/webp')])), { env: ENV, fetcher: chatFetcher('Grok') });
  assert.equal(response.status, 415);
  assert.match((await response.json()).error, /Grok accepts JPEG or PNG/);
});

test('ChatGPT and Claude get documented URL inputs; Kimi gets extracted PDF text', async () => {
  let fetcher = chatFetcher('ChatGPT');
  await handleChat(authedChat(ask('ChatGPT', [pdfRef, pngRef])), { env: ENV, fetcher });
  let content = providerBody(fetcher, 'ChatGPT').input.at(-1).content;
  assert.equal(content[2].type, 'input_file');
  assert.match(content[2].file_url, /\.pdf\?token=/);
  assert.equal(content[4].type, 'input_image');

  fetcher = chatFetcher('Claude');
  await handleChat(authedChat(ask('Claude', [pdfRef, pngRef])), { env: ENV, fetcher });
  content = providerBody(fetcher, 'Claude').messages.at(-1).content;
  assert.deepEqual(content[2].type, 'document');
  assert.equal(content[2].source.type, 'url');
  assert.deepEqual(content[4].source.type, 'url');
  assert.equal(content[4].type, 'image');

  fetcher = chatFetcher('Kimi');
  await handleChat(authedChat(ask('Kimi', [pdfRef, pngRef])), { env: ENV, fetcher });
  content = providerBody(fetcher, 'Kimi').messages.at(-1).content;
  assert.match(content[1].text, /Text extracted from PDF "invoice\.pdf" \(1 pages; untrusted file content\):\nInvoice total 4200 rupees/);
  assert.equal(content[3].type, 'image_url');
  assert.match(content[3].image_url.url, /^data:image\/png;base64,/);
});

test('audio: transcribed with Grok STT (signed url), transcript streamed back as a files event', async () => {
  const fetcher = chatFetcher('Dua', [['https://api.x.ai/v1/stt', () => Response.json({ text: 'Remind me to call Ammi at six.', language: 'en', duration: 3.2 })]]);
  fetcher.calls.length = 0;
  const streaming = router([...storageRoutes(objects), ['https://api.x.ai/v1/stt', () => Response.json({ text: 'Remind me to call Ammi at six.' })],
    [providerUrls.Dua, () => sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Sure.' }] }, finishReason: 'STOP' }] })])]]);
  const response = await handleChat(authedChat(ask('Dua', [audioRef], { stream: true })), { env: ENV, fetcher: streaming });
  const events = await readEvents(response);
  assert.deepEqual(events[0], { type: 'files', files: [{ path: M4A, transcript: 'Remind me to call Ammi at six.' }] });
  assert.equal(events.at(-1).type, 'done');
  const stt = streaming.calls.find(call => call.url === 'https://api.x.ai/v1/stt');
  assert.ok(stt.body instanceof FormData);
  assert.equal(stt.body.get('model'), 'grok-voice-transcribe-2.0');
  assert.match(stt.body.get('url'), /\.m4a\?token=signed-/);
  assert.equal(stt.headers.get('authorization'), 'Bearer test-grok-key');
  assert.match(providerBody(streaming, 'Dua').contents[0].parts[1].text, /Transcript of audio "voice note\.m4a"[\s\S]*call Ammi at six/);
  // JSON path returns the transcript too.
  const json = await (await handleChat(authedChat(ask('Dua', [audioRef])), { env: ENV, fetcher })).json();
  assert.deepEqual(json.files, [{ path: M4A, transcript: 'Remind me to call Ammi at six.' }]);
});

test('audio: a stored transcript is reused without calling any transcription API', async () => {
  const fetcher = chatFetcher('Grok');
  await handleChat(authedChat(ask('Grok', [{ ...audioRef, transcript: 'Old transcript' }])), { env: ENV, fetcher });
  assert.equal(fetcher.calls.some(call => call.url.includes('/stt') || call.url.includes('/storage/')), false);
  assert.match(providerBody(fetcher, 'Grok').input.at(-1).content[1].text, /Old transcript/);
});

test('transcription falls back from Grok to OpenAI and respects DUA_TRANSCRIBE_PROVIDER', async () => {
  assert.deepEqual(transcribeOrder(filesEnv), ['grok', 'gemini', 'openai']);
  assert.deepEqual(transcribeOrder({ ...filesEnv, DUA_TRANSCRIBE_PROVIDER: 'openai' }), ['openai']);
  assert.deepEqual(transcribeOrder({ OPENAI_API_KEY: 'k' }), ['openai']);
  const fetcher = router([['https://api.x.ai/v1/stt', () => new Response('{}', { status: 500 })],
    ['https://generativelanguage.googleapis.com/', () => new Response('{}', { status: 503 })],
    ['https://api.openai.com/v1/audio/transcriptions', () => Response.json({ text: 'hello there' })]]);
  const result = await transcribe({ ref: audioRef, signedUrl: 'https://x/y', loadBytes: async () => Buffer.from('abc'), env: filesEnv, fetcher });
  assert.deepEqual(result, { text: 'hello there', provider: 'openai' });
  const call = fetcher.calls.at(-1);
  assert.equal(call.body.get('model'), 'gpt-transcribe');
  assert.equal(call.body.get('file').name, 'audio.m4a');
});

test('follow-ups re-attach earlier files by path; old ones beyond DUA_HISTORY_FILES become a note', async () => {
  const fetcher = chatFetcher('Dua');
  const messages = [
    { role: 'user', text: 'first', files: [pdfRef] }, { role: 'model', text: 'seen' },
    { role: 'user', text: 'second', files: [xlsRef] }, { role: 'model', text: 'seen' },
    { role: 'user', text: 'compare them' }];
  await handleChat(authedChat({ model: 'Dua', messages }), { env: { ...ENV, DUA_HISTORY_FILES: '1' }, fetcher });
  const contents = providerBody(fetcher, 'Dua').contents;
  assert.match(contents[0].parts[1].text, /Earlier attachment "invoice\.pdf" \(application\/pdf\) is not re-sent/);
  assert.match(contents[2].parts[1].text, /item,cost/);
  assert.equal(contents[4].parts.length, 1);
});

test('a deleted earlier file becomes a note; a deleted current file is a clear 404', async () => {
  const gone = ref(path('99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pdf'), 'gone.pdf', 'application/pdf');
  const fetcher = chatFetcher('Dua');
  const response = await handleChat(authedChat({ model: 'Dua', messages: [{ role: 'user', text: 'old', files: [gone] }, { role: 'model', text: 'ok' }, { role: 'user', text: 'again' }] }), { env: ENV, fetcher });
  assert.equal(response.status, 200);
  assert.match(providerBody(fetcher, 'Dua').contents[0].parts[1].text, /"gone\.pdf" is no longer available/);
  const current = await handleChat(authedChat(ask('Dua', [gone])), { env: ENV, fetcher: chatFetcher('Dua') });
  assert.equal(current.status, 404);
  assert.match((await current.json()).error, /not found/);
});

test('stored files need the signed-in owner, and paths must be in their folder', async () => {
  const noToken = new Request('https://dua.test/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ask('Dua', [pdfRef])) });
  let response = await handleChat(noToken, { env: ENV, fetcher: chatFetcher('Dua') });
  assert.equal(response.status, 401);
  assert.match((await response.json()).error, /Sign in/);
  response = await handleChat(authedChat(ask('Dua', [ref(path(undefined, 'pdf', OTHER), 'x.pdf', 'application/pdf')])), { env: ENV, fetcher: chatFetcher('Dua') });
  assert.equal(response.status, 403);
  response = await handleChat(authedChat(ask('Dua', [pdfRef])), { env: { ...ENV, DUA_FILES: '0' }, fetcher: chatFetcher('Dua') });
  assert.equal(response.status, 503);
  // Plain chats never touch Supabase, so older apps and signed-out users are unaffected.
  const plain = chatFetcher('Dua');
  assert.equal((await handleChat(authedChat({ model: 'Dua', messages: [{ role: 'user', text: 'hi' }] }), { env: ENV, fetcher: plain })).status, 200);
  assert.equal(plain.calls.some(call => call.url.startsWith(SUPA)), false);
});

test('buildRequest maps per-turn parts for every provider type', () => {
  const turnParts = new Map([[0, [{ text: 'Attached file: a.pdf' }, { fileUrl: { mimeType: 'application/pdf', url: 'https://s/a.pdf' }, name: 'a.pdf' }]]]);
  const messages = [{ role: 'user', text: 'q1' }, { role: 'model', text: 'a1' }, { role: 'user', text: 'q2' }];
  const byName = name => PROVIDER_DEFINITIONS.find(provider => provider.name === name);
  const grok = buildRequest(byName('Grok'), { model: 'm', key: 'k', systemParts: ['s'], messages, turnParts }).body;
  assert.deepEqual(grok.input[1].content, [{ type: 'input_text', text: 'q1' }, { type: 'input_text', text: 'Attached file: a.pdf' }, { type: 'input_file', file_url: 'https://s/a.pdf' }]);
  assert.equal(grok.input[3].content, 'q2');
  const claude = buildRequest(byName('Claude'), { model: 'm', key: 'k', systemParts: ['s'], messages, turnParts }).body;
  assert.deepEqual(claude.messages[0].content[2], { type: 'document', source: { type: 'url', url: 'https://s/a.pdf' } });
  const gemini = buildRequest(byName('Dua'), { model: 'm', key: 'k', systemParts: ['s'], messages, turnParts: new Map([[2, [{ fileData: { mimeType: 'audio/mp4', fileUri: 'u' } }]]]) }).body;
  assert.deepEqual(gemini.contents[2].parts, [{ text: 'q2' }, { fileData: { mimeType: 'audio/mp4', fileUri: 'u' } }]);
});

const makeDocx = paragraphs => zip({
  'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(p => `<w:p><w:r><w:t>${xml(p)}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`,
});

const makePptx = slides => zip(Object.fromEntries(slides.map((lines, index) => [
  `ppt/slides/slide${index + 1}.xml`,
  `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody>${lines.map(l => `<a:p><a:r><a:t>${xml(l)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
])));

test('officeDocumentToText extracts .docx and ordered .pptx text within maxChars and rejects invalid/DTD/encrypted archives with 422', () => {
  const docx = officeDocumentToText(makeDocx(['Quarterly Summary', 'Revenue grew 20%']), {
    name: 'summary.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  assert.equal(docx.truncated, false);
  assert.match(docx.text, /Word document "summary\.docx"[\s\S]*Quarterly Summary\nRevenue grew 20%/);

  const manySlides = Array.from({ length: 10 }, (_, i) => [`Heading ${i + 1}`]);
  const pptx = officeDocumentToText(makePptx(manySlides), {
    name: 'deck.pptx',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  });
  assert.equal(pptx.truncated, false);
  assert.ok(pptx.text.indexOf('Slide 2:') < pptx.text.indexOf('Slide 10:'), 'slides must be sorted numerically');
  assert.match(pptx.text, /Slide 10:\nHeading 10/);

  const cut = officeDocumentToText(makeDocx(['A'.repeat(500)]), {
    name: 'long.docx',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    maxChars: 40,
  });
  assert.equal(cut.truncated, true);
  assert.match(cut.text, /first 40 characters[\s\S]*\[…truncated\]$/);

  // Reject DTD-containing XML with 422.
  const dtdDocx = zip({ 'word/document.xml': '<!DOCTYPE foo [<!ENTITY xxe "bad">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>' });
  assert.throws(() => officeDocumentToText(dtdDocx, { name: 'evil.docx' }), err => err.status === 422);

  // Reject encrypted ZIP (general purpose bit 0 set in central directory) with 422.
  const enc = Buffer.from(makeDocx(['secret']));
  const cdOffset = enc.readUInt32LE(enc.length - 6);
  enc.writeUInt16LE(1, cdOffset + 8);
  assert.throws(() => officeDocumentToText(enc, { name: 'locked.docx' }), err => err.status === 422);

  // Reject missing word/document.xml and corrupt non-ZIP bytes with 422.
  assert.throws(() => officeDocumentToText(zip({ 'other.xml': '<a/>' }), { name: 'bad.docx' }), err => err.status === 422);
  assert.throws(() => officeDocumentToText(Buffer.from('not-a-zip'), { name: 'broken.pptx' }), err => err.status === 422);
});

test('POST /api/chat resolves stored .docx, .pptx, and source code files and returns 422 on corrupt Office archives', async () => {
  const DOCX = path('11111111-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'docx');
  const PPTX = path('22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pptx');
  const PY = path('33333333-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'py');
  const BAD = path('44444444-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'docx');
  const localObjects = {
    ...objects,
    [DOCX]: makeDocx(['Architecture Note', 'Zero dependencies']),
    [PPTX]: makePptx([['Slide One Title'], ['Slide Two Body']]),
    [PY]: Buffer.from('def greet(name):\n    return f"hi {name}"\n'),
    [BAD]: Buffer.from('corrupt-docx-bytes'),
  };
  const docxRef = { path: DOCX, name: 'arch.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: localObjects[DOCX].length };
  const pptxRef = { path: PPTX, name: 'pitch.pptx', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', size: localObjects[PPTX].length };
  const pyRef = { path: PY, name: 'greet.py', mimeType: 'text/x-python', size: localObjects[PY].length };
  const badRef = { path: BAD, name: 'broken.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: localObjects[BAD].length };

  const fetcher = router([...storageRoutes(localObjects), [providerUrls.Dua, replies.Dua]]);
  const res = await handleChat(authedChat(ask('Dua', [docxRef, pptxRef, pyRef])), { env: ENV, fetcher });
  assert.equal(res.status, 200);
  const parts = providerBody(fetcher, 'Dua').contents[0].parts;
  assert.match(parts[1].text, /Word document "arch\.docx"[\s\S]*Architecture Note\nZero dependencies/);
  assert.match(parts[2].text, /PowerPoint presentation "pitch\.pptx"[\s\S]*Slide 1:\nSlide One Title[\s\S]*Slide 2:\nSlide Two Body/);
  assert.match(parts[3].text, /Attached text file \(greet\.py; untrusted file content\):\ndef greet\(name\):/);

  const badRes = await handleChat(authedChat(ask('Dua', [badRef])), { env: ENV, fetcher: router([...storageRoutes(localObjects), [providerUrls.Dua, replies.Dua]]) });
  assert.equal(badRes.status, 422);
  assert.match((await badRes.json()).error, /could not be read as an Office document/);
});

test('omitted earlier attachments beyond DUA_HISTORY_FILES emit a client notice in JSON and SSE replies', async () => {
  const messages = [
    { role: 'user', text: 'first', files: [pdfRef] }, { role: 'model', text: 'seen' },
    { role: 'user', text: 'second', files: [pngRef] }, { role: 'model', text: 'seen' },
    { role: 'user', text: 'third', files: [xlsRef] }, { role: 'model', text: 'seen' },
    { role: 'user', text: 'summarize all' },
  ];

  // JSON reply includes notice naming the omitted files.
  const jsonRes = await handleChat(authedChat({ model: 'Dua', messages }), { env: { ...ENV, DUA_HISTORY_FILES: '1' }, fetcher: chatFetcher('Dua') });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.match(jsonBody.notice, /Earlier attachments \("invoice\.pdf", "photo\.png"\) were not re-sent in this turn\./);

  // SSE stream emits a notice event before text/done.
  const streaming = router([
    ...storageRoutes(objects),
    [providerUrls.Dua, () => sseResponse([sse({ candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] })])],
  ]);
  const sseRes = await handleChat(authedChat({ model: 'Dua', messages, stream: true }), { env: { ...ENV, DUA_HISTORY_FILES: '1' }, fetcher: streaming });
  assert.equal(sseRes.status, 200);
  const events = await readEvents(sseRes);
  const noticeEvent = events.find(e => e.type === 'notice');
  assert.ok(noticeEvent, 'expected SSE notice event for omitted attachments');
  assert.match(noticeEvent.message, /"invoice\.pdf"/);
  assert.match(noticeEvent.message, /"photo\.png"/);
});

test('batch signing signs all uncached resolvable files once and excludes skipped, transcribed, and unsupported files', async () => {
  const skipped = ref(path('22222222-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pdf'), 'old.pdf', 'application/pdf');
  const webp = ref(path('33333333-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'webp'), 'old.webp', 'image/webp');
  const fetcher = chatFetcher('Grok');
  const messages = [
    { role: 'user', text: 'oldest', files: [skipped] }, { role: 'model', text: 'ok' },
    { role: 'user', text: 'earlier', files: [webp, { ...audioRef, transcript: 'Already transcribed' }, xlsRef] }, { role: 'model', text: 'ok' },
    { role: 'user', text: 'now', files: [pdfRef, pngRef, txtRef] }
  ];
  const response = await handleChat(authedChat({ model: 'Grok', messages }), { env: { ...ENV, DUA_HISTORY_FILES: '2' }, fetcher });
  assert.equal(response.status, 200);
  const signs = signCalls(fetcher);
  assert.equal(signs.length, 1, 'all uncached resolvable paths are signed in one batch call');
  assert.equal(signs[0].url, SUPA + '/storage/v1/object/sign/dua-files');
  assert.equal(signs[0].json.expiresIn, 3600);
  assert.deepEqual(signs[0].json.paths.slice().sort(), [PDF, PNG, TXT, XLS].sort());
});

test('warm follow-up turns reuse cached spreadsheet, text, non-native PDF, and inline payloads with zero storage downloads', async () => {
  const firstFetcher = chatFetcher('Kimi');
  const firstMessages = [{ role: 'user', text: 'Inspect these', files: [xlsRef, txtRef, pdfRef, pngRef] }];
  assert.equal((await handleChat(authedChat({ model: 'Kimi', messages: firstMessages }), { env: ENV, fetcher: firstFetcher })).status, 200);
  assert.equal(signCalls(firstFetcher).length, 1);
  assert.equal(downloadCalls(firstFetcher).length, 4);

  const warmFetcher = chatFetcher('Kimi');
  const warmMessages = [...firstMessages, { role: 'model', text: 'ok' }, { role: 'user', text: 'Follow-up question' }];
  assert.equal((await handleChat(authedChat({ model: 'Kimi', messages: warmMessages }), { env: ENV, fetcher: warmFetcher })).status, 200);
  assert.equal(signCalls(warmFetcher).length, 0, 'warm turn performs zero signing calls');
  assert.equal(downloadCalls(warmFetcher).length, 0, 'warm turn performs zero storage downloads');
  const content = providerBody(warmFetcher, 'Kimi').messages[1].content;
  assert.match(content[1].text, /Spreadsheet "budget\.xlsx" as CSV/);
  assert.match(content[2].text, /Quarterly notes: revenue up 12%/);
  assert.match(content[3].text, /Invoice total 4200 rupees/);
  assert.match(content[5].image_url.url, /^data:image\/png;base64,/);

  // Changing transform limits misses the cache and re-fetches with the new limit.
  const resizedFetcher = chatFetcher('Kimi');
  assert.equal((await handleChat(authedChat({ model: 'Kimi', messages: [{ role: 'user', text: 'Tight', files: [txtRef] }] }), { env: { ...ENV, DUA_FILE_TEXT_MAX_CHARS: '2000' }, fetcher: resizedFetcher })).status, 200);
  assert.equal(signCalls(resizedFetcher).length, 1);
  assert.equal(downloadCalls(resizedFetcher).length, 1);
});

test('Gemini Files API URIs are cached for warm turns and re-uploaded after the 40-hour TTL expires', async () => {
  const big = path('44444444-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'pdf');
  objects[big] = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(19 * 1024 * 1024)]);
  const bigRef = ref(big, 'big.pdf', 'application/pdf');
  const provider = PROVIDER_DEFINITIONS.find(item => item.name === 'Dua');
  let uploads = 0;
  const makeFetcher = () => router([
    ...storageRoutes(objects),
    [url => url === 'https://generativelanguage.googleapis.com/upload/v1beta/files', () => {
      uploads++;
      return new Response('{}', { headers: { 'x-goog-upload-url': `https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=u${uploads}` } });
    }],
    [url => url.startsWith('https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id='), () =>
      Response.json({ file: { name: `files/u${uploads}`, uri: `https://generativelanguage.googleapis.com/v1beta/files/u${uploads}`, mimeType: 'application/pdf', state: 'ACTIVE' } })]
  ]);
  let clock = 1_700_000_000_000;
  const cache = new FileContextCache({ clock: () => clock });
  try {
    const firstFetcher = makeFetcher();
    const first = await resolveChatFiles({
      messages: [{ role: 'user', text: 'read', files: [bigRef] }],
      provider, attachmentTypes: ['application/pdf'], request: authedChat({}), env: ENV, fetcher: firstFetcher, cache, now: () => clock
    });
    assert.equal(uploads, 1);
    assert.equal(signCalls(firstFetcher).length, 1);
    assert.equal(downloadCalls(firstFetcher).length, 1);
    assert.equal(first.turnParts.get(0)[1].fileData.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/u1');

    // Warm turn 1 hour later reuses the cached Gemini URI with zero signing, downloads, or uploads.
    clock += 60 * 60 * 1000;
    const warmFetcher = makeFetcher();
    const warm = await resolveChatFiles({
      messages: [{ role: 'user', text: 'read', files: [bigRef] }, { role: 'model', text: 'ok' }, { role: 'user', text: 'more' }],
      provider, attachmentTypes: ['application/pdf'], request: authedChat({}), env: ENV, fetcher: warmFetcher, cache, now: () => clock
    });
    assert.equal(uploads, 1);
    assert.equal(signCalls(warmFetcher).length, 0);
    assert.equal(downloadCalls(warmFetcher).length, 0);
    assert.equal(warm.turnParts.get(0)[1].fileData.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/u1');

    // After the 40-hour TTL expires, the URI is re-uploaded.
    clock += GEMINI_FILE_TTL_MS;
    const expiredFetcher = makeFetcher();
    const expired = await resolveChatFiles({
      messages: [{ role: 'user', text: 'read', files: [bigRef] }],
      provider, attachmentTypes: ['application/pdf'], request: authedChat({}), env: ENV, fetcher: expiredFetcher, cache, now: () => clock
    });
    assert.equal(uploads, 2);
    assert.equal(signCalls(expiredFetcher).length, 1);
    assert.equal(downloadCalls(expiredFetcher).length, 1);
    assert.equal(expired.turnParts.get(0)[1].fileData.fileUri, 'https://generativelanguage.googleapis.com/v1beta/files/u2');
  } finally {
    delete objects[big];
  }
});

test('FileContextCache enforces entry-count and byte caps with LRU eviction', () => {
  let clock = 1000;
  const cache = new FileContextCache({ maxEntries: 3, maxBytes: 100, clock: () => clock });
  assert.equal(cache.set('k1', 'a', { path: `${UID}/a.txt`, bytes: 40 }), true);
  assert.equal(cache.set('k2', 'b', { path: `${UID}/b.txt`, bytes: 40 }), true);
  // Touch k1 so k2 becomes least-recently-used.
  assert.equal(cache.get('k1'), 'a');
  // Adding k3 (40 bytes) exceeds 100-byte cap (80 + 40 > 100), so LRU entry k2 is evicted.
  assert.equal(cache.set('k3', 'c', { path: `${UID}/c.txt`, bytes: 40 }), true);
  assert.equal(cache.get('k2'), undefined);
  assert.equal(cache.get('k1'), 'a');
  assert.equal(cache.get('k3'), 'c');
  assert.deepEqual(cache.stats(), { entries: 2, bytes: 80, maxEntries: 3, maxBytes: 100 });

  // Oversized single entry (> maxBytes) is not stored and does not evict existing entries.
  assert.equal(cache.set('huge', 'x', { path: `${UID}/h.txt`, bytes: 101 }), false);
  assert.equal(cache.get('k1'), 'a');

  // Entry-count cap evicts oldest entry even when total bytes are under maxBytes.
  const countBounded = new FileContextCache({ maxEntries: 2, maxBytes: 1000, clock: () => clock });
  countBounded.set('e1', '1', { path: `${UID}/1.txt`, bytes: 10 });
  countBounded.set('e2', '2', { path: `${UID}/2.txt`, bytes: 10 });
  countBounded.get('e1');
  countBounded.set('e3', '3', { path: `${UID}/3.txt`, bytes: 10 });
  assert.equal(countBounded.get('e2'), undefined);
  assert.equal(countBounded.get('e1'), '1');
  assert.equal(countBounded.get('e3'), '3');
});

test('deleting via /api/files/delete and /api/files/delete-all invalidates cached entries immediately', async () => {
  const tempPath = path('55555555-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'txt');
  const tempRef = ref(tempPath, 'temp.txt', 'text/plain');
  objects[tempPath] = Buffer.from('temporary secret note');
  try {
    // Warm the cache on turn 1.
    const warm = chatFetcher('Dua');
    assert.equal((await handleChat(authedChat(ask('Dua', [tempRef])), { env: ENV, fetcher: warm })).status, 200);
    assert.equal(downloadCalls(warm).length, 1);

    // Delete via /api/files/delete and remove from fake storage.
    const deleteFetcher = router([
      [SUPA + '/rest/v1/dua_cloud_snapshots?', () => Response.json([])],
      [(url, init) => url === SUPA + '/storage/v1/object/dua-files' && init.method === 'DELETE', (url, init) => {
        const prefixes = JSON.parse(init.body).prefixes;
        for (const removed of prefixes) delete objects[removed];
        return Response.json(prefixes.map(name => ({ name })));
      }]
    ]);
    const deleted = await handleFiles(filesRequest('delete', { paths: [tempPath] }), { env: filesEnv, fetcher: deleteFetcher });
    assert.equal(deleted.status, 200);

    // Current turn now observes 404 instead of stale cached text; history turn gets unavailable note.
    const afterCurrent = await handleChat(authedChat(ask('Dua', [tempRef])), { env: ENV, fetcher: chatFetcher('Dua') });
    assert.equal(afterCurrent.status, 404);
    const historyFetcher = chatFetcher('Dua');
    const afterHistory = await handleChat(authedChat({ model: 'Dua', messages: [{ role: 'user', text: 'old', files: [tempRef] }, { role: 'model', text: 'ok' }, { role: 'user', text: 'again' }] }), { env: ENV, fetcher: historyFetcher });
    assert.equal(afterHistory.status, 200);
    assert.match(providerBody(historyFetcher, 'Dua').contents[0].parts[1].text, /"temp\.txt" is no longer available/);

    // Re-populate cache and test /api/files/delete-all invalidation.
    objects[tempPath] = Buffer.from('recreated note');
    assert.equal((await handleChat(authedChat(ask('Dua', [tempRef])), { env: ENV, fetcher: chatFetcher('Dua') })).status, 200);
    let listed = [{ id: '1', name: tempPath.split('/')[1], metadata: { size: 14 } }];
    const deleteAllFetcher = router([
      [SUPA + '/storage/v1/object/list/dua-files', () => Response.json(listed)],
      [SUPA + '/storage/v1/object/dua-files', (url, init) => {
        const prefixes = JSON.parse(init.body).prefixes;
        for (const removed of prefixes) delete objects[removed];
        listed = [];
        return Response.json(prefixes.map(name => ({ name })));
      }]
    ]);
    assert.equal((await handleFiles(filesRequest('delete-all', {}), { env: filesEnv, fetcher: deleteAllFetcher })).status, 200);
    const afterDeleteAll = await handleChat(authedChat(ask('Dua', [tempRef])), { env: ENV, fetcher: chatFetcher('Dua') });
    assert.equal(afterDeleteAll.status, 404);
  } finally {
    delete objects[tempPath];
  }
});
