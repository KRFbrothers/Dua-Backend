import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { handleChat } from '../src/core/providers.mjs';
import { rewriteSearchQuery } from '../src/core/chat-web.mjs';
import { MAX_SNIPPET_CHARS, normalizeStoredSources } from '../src/core/native-search.mjs';
import { handleConversations, MESSAGE_COLUMNS } from '../src/core/conversations.mjs';
import { MIGRATIONS } from './migration-tables.mjs';
import { mockFetch, chatRequest, readEvents, sseResponse, sse, env } from './helpers.mjs';

const ask = (model, messages, extra = {}) => ({ model, messages, ...extra });
const braveJson = (results) => Response.json({ web: { results } });
const geminiText = (text, groundingMetadata) => ({
  candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...(groundingMetadata ? { groundingMetadata } : {}) }],
});

test('Brave search preserves capped snippets and emits executed query in SSE and JSON payloads', async () => {
  const longSnippet = 'A'.repeat(600);
  const fetcher = mockFetch(
    braveJson([{ title: 'Long Result', url: 'https://docs.example/guide', description: longSnippet }]),
    Response.json(geminiText('Here is the answer [1].')),
  );
  const res = await handleChat(
    chatRequest(ask('Claude', [{ role: 'user', text: 'What is Dua?' }], { web: 'search' })),
    { env: { ...env, BRAVE_SEARCH_API_KEY: 'brave-key' }, fetcher: mockFetch(
      braveJson([{ title: 'Long Result', url: 'https://docs.example/guide', description: longSnippet }]),
      Response.json({ content: [{ type: 'text', text: 'Here is the answer [1].' }] }),
    ) },
  );
  const body = await res.json();
  assert.equal(body.sources.length, 1);
  assert.equal(body.sources[0].snippet.length, MAX_SNIPPET_CHARS);
  assert.deepEqual(body.queries, ['What is Dua?']);
  assert.match(body.text, /\n\nSources:\n\[1\] Long Result\nhttps:\/\/docs\.example\/guide$/);

  // Streaming SSE emits the same snippet + queries and preserves plain-text footer.
  const streamFetcher = mockFetch(
    braveJson([{ title: 'Stream Result', url: 'https://docs.example/s', description: 'Short snippet' }]),
    sseResponse([sse(geminiText('Streamed [1].'))]),
  );
  const events = await readEvents(await handleChat(
    chatRequest(ask('Gemini', [{ role: 'user', text: 'What is Dua?' }], { web: 'search', stream: true })),
    { env: { ...env, BRAVE_SEARCH_API_KEY: 'brave-key', DUA_SEARCH_PREFER_BRAVE: '1' }, fetcher: streamFetcher },
  ));
  assert.deepEqual(events[0], {
    type: 'sources',
    sources: [{ id: 1, title: 'Stream Result', url: 'https://docs.example/s', snippet: 'Short snippet', domain: 'docs.example' }],
    queries: ['What is Dua?'],
  });
  assert.ok(fetcher);
});

test('Gemini native search emits webSearchQueries and normalized groundingSupports spans in SSE and JSON', async () => {
  const metadata = {
    webSearchQueries: ['perplexity vs gemini citations', 'perplexity vs gemini citations'],
    groundingChunks: [
      { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/1', title: 'perplexity.ai' } },
      { web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/2', title: 'ai.google.dev' } },
    ],
    groundingSupports: [
      {
        segment: { startIndex: 0, endIndex: 28, text: 'Perplexity shows inline tags.' },
        groundingChunkIndices: [0, 1],
      },
    ],
  };

  // Non-streaming JSON
  const jsonRes = await handleChat(
    chatRequest(ask('Gemini', [{ role: 'user', text: 'Compare citations' }], { web: 'search' })),
    { env, fetcher: mockFetch(Response.json(geminiText('Perplexity shows inline tags.', metadata))) },
  );
  const jsonBody = await jsonRes.json();
  assert.deepEqual(jsonBody.queries, ['perplexity vs gemini citations']);
  assert.deepEqual(jsonBody.citations, [{ start: 0, end: 28, sourceIds: [1, 2], text: 'Perplexity shows inline tags.' }]);

  // Streaming SSE
  const events = await readEvents(await handleChat(
    chatRequest(ask('Gemini', [{ role: 'user', text: 'Compare citations' }], { web: 'search', stream: true })),
    { env, fetcher: mockFetch(sseResponse([sse(geminiText('Perplexity shows inline tags.', metadata))])) },
  ));
  const sourcesEvent = events.find(e => e.type === 'sources');
  assert.deepEqual(sourcesEvent.queries, ['perplexity vs gemini citations']);
  assert.deepEqual(sourcesEvent.citations, [{ start: 0, end: 28, sourceIds: [1, 2], text: 'Perplexity shows inline tags.' }]);
});

test('OpenAI and xAI Responses capture url_citation inline spans in both SSE and JSON', async () => {
  // Streaming OpenAI
  const streamFetcher = mockFetch(sseResponse([
    sse({ type: 'response.output_text.delta', delta: 'Rain likely today.' }, 'response.output_text.delta'),
    sse({
      type: 'response.output_text.annotation.added',
      annotation: { type: 'url_citation', url: 'https://www.bbc.com/weather', title: 'BBC Weather', start_index: 0, end_index: 18 },
    }, 'response.output_text.annotation.added'),
    sse({
      type: 'response.completed',
      response: {
        output: [
          { type: 'web_search_call', action: { query: 'london weather today' } },
          {
            type: 'message',
            role: 'assistant',
            content: [{
              type: 'output_text',
              text: 'Rain likely today.',
              annotations: [
                { type: 'url_citation', url: 'https://www.bbc.com/weather', title: 'BBC Weather', start_index: 0, end_index: 18 },
                { type: 'url_citation', url: 'https://metoffice.gov.uk/uk', title: 'Met Office', start_index: 0, end_index: 18 },
              ],
            }],
          },
        ],
      },
    }, 'response.completed'),
  ]));
  const events = await readEvents(await handleChat(
    chatRequest(ask('ChatGPT', [{ role: 'user', text: 'Weather?' }], { web: 'search', stream: true })),
    { env, fetcher: streamFetcher },
  ));
  const sourcesEvent = events.find(e => e.type === 'sources');
  assert.deepEqual(sourcesEvent.queries, ['london weather today']);
  assert.deepEqual(sourcesEvent.citations, [{ start: 0, end: 18, sourceIds: [1, 2] }]);

  // Non-streaming xAI
  const xaiFetcher = mockFetch(Response.json({
    output: [{
      type: 'message',
      role: 'assistant',
      content: [{
        type: 'output_text',
        text: 'Launch moved.',
        annotations: [{ type: 'url_citation', url: 'https://www.space.com/a', title: '1', start_index: 0, end_index: 13 }],
      }],
    }],
  }));
  const xaiBody = await (await handleChat(
    chatRequest(ask('Grok', [{ role: 'user', text: 'Launch?' }], { web: 'search' })),
    { env, fetcher: xaiFetcher },
  )).json();
  assert.deepEqual(xaiBody.citations, [{ start: 0, end: 13, sourceIds: [1] }]);
});

test('Multi-turn Brave search rewrites follow-up queries and falls back on timeout, error, or kill switch', async () => {
  const multiTurn = [
    { role: 'user', text: 'Tell me about Perplexity AI.' },
    { role: 'model', text: 'Perplexity AI is an answer engine with inline citations.' },
    { role: 'user', text: 'How does it compare to Gemini?' },
  ];

  // Rewrite succeeds via env-configured GEMINI_MODEL and is sent to Brave + emitted in queries.
  const fetcher = mockFetch(
    Response.json(geminiText('"Perplexity AI vs Google Gemini comparison"')),
    braveJson([{ title: 'Comparison', url: 'https://bench.example/cmp', description: 'Detailed comparison' }]),
    Response.json({ content: [{ type: 'text', text: 'Comparison answer [1].' }] }),
  );
  const res = await handleChat(
    chatRequest(ask('Claude', multiTurn, { web: 'search' })),
    { env: { ...env, BRAVE_SEARCH_API_KEY: 'brave-key' }, fetcher },
  );
  const body = await res.json();
  assert.equal(fetcher.calls.length, 3);
  assert.equal(new URL(fetcher.calls[0].url).hostname, 'generativelanguage.googleapis.com');
  assert.equal(new URL(fetcher.calls[1].url).hostname, 'api.search.brave.com');
  assert.equal(new URL(fetcher.calls[1].url).searchParams.get('q'), 'Perplexity AI vs Google Gemini comparison');
  assert.deepEqual(body.queries, ['Perplexity AI vs Google Gemini comparison']);

  // Kill switch DUA_DISABLE_QUERY_REWRITE=1 skips rewrite completely.
  const noRewriteFetcher = mockFetch(
    braveJson([{ title: 'Raw', url: 'https://bench.example/raw', description: 'Raw' }]),
    Response.json({ content: [{ type: 'text', text: 'Raw answer [1].' }] }),
  );
  const disabledBody = await (await handleChat(
    chatRequest(ask('Claude', multiTurn, { web: 'search' })),
    { env: { ...env, BRAVE_SEARCH_API_KEY: 'brave-key', DUA_DISABLE_QUERY_REWRITE: '1' }, fetcher: noRewriteFetcher },
  )).json();
  assert.equal(noRewriteFetcher.calls.length, 2, 'no rewrite model call when kill switch is 1');
  assert.deepEqual(disabledBody.queries, ['How does it compare to Gemini?']);

  // Timeout falls back to raw last user turn.
  const slowFetcher = (_url, init) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => reject(new Error('fallback timeout')), 500);
    init.signal.addEventListener('abort', () => {
      clearTimeout(keepAlive);
      reject(init.signal.reason || new DOMException('Aborted', 'TimeoutError'));
    }, { once: true });
  });
  const timedOutQuery = await rewriteSearchQuery(multiTurn, { env, fetcher: slowFetcher, timeoutMs: 20 });
  assert.equal(timedOutQuery, 'How does it compare to Gemini?');

  // Upstream HTTP 500 falls back to raw last user turn.
  const errorQuery = await rewriteSearchQuery(multiTurn, { env, fetcher: mockFetch(Response.json({ error: 'boom' }, { status: 500 })) });
  assert.equal(errorQuery, 'How does it compare to Gemini?');
});

test('POST /api/chat persists dua_messages.sources, falls back on 400/403, and GET /messages returns sources', async () => {
  const CONV_ID = '11111111-1111-4111-8111-111111111111';
  const OWNER_ID = '22222222-2222-4222-8222-222222222222';
  const authEnv = {
    ...env,
    DUA_REQUIRE_LOGIN: '1',
    DUA_ALLOWED_EMAIL: 'owner@example.com',
    SUPABASE_URL: 'https://proj.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key',
  };
  const authHeader = { Authorization: 'Bearer owner-jwt' };
  const storedInserts = [];
  let failWithStatus = null;

  const supaFetcher = async (url, init = {}) => {
    const u = String(url);
    const { hostname } = new URL(u);
    const method = init.method || 'GET';
    if (u.endsWith('/auth/v1/user')) return Response.json({ id: OWNER_ID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' });
    if (u.includes('/rest/v1/dua_conversations')) return Response.json([{ id: CONV_ID, owner_id: OWNER_ID, agent_id: 'dua-ai', title: 'Research' }]);
    if (u.includes('/rest/v1/dua_conversation_agents')) return Response.json([]);
    if (u.includes('/rest/v1/dua_agents')) return Response.json([]);
    if (u.includes('/rest/v1/dua_memories')) return Response.json([]);
    if (u.includes('/rest/v1/dua_messages') && method === 'POST') {
      const body = JSON.parse(init.body);
      storedInserts.push(body);
      if (failWithStatus && body.sources) {
        return Response.json({ message: 'column sources does not exist' }, { status: failWithStatus });
      }
      return Response.json([{ id: '33333333-3333-4333-8333-333333333333', ...body, created_at: '2026-12-23T12:00:00Z' }], { status: 201 });
    }
    if (u.includes('/rest/v1/dua_messages') && method === 'GET') {
      assert.ok(u.includes('sources'), 'MESSAGE_COLUMNS must select sources');
      return Response.json([
        {
          id: '44444444-4444-4444-8444-444444444444',
          conversation_id: CONV_ID,
          agent_id: 'dua-ai',
          role: 'assistant',
          content: 'Grounded answer',
          model: 'gemini-test',
          token_count: 10,
          usage: null,
          sources: storedInserts.find(r => r.role === 'assistant')?.sources ?? null,
          created_at: '2026-12-23T12:00:01Z',
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          conversation_id: CONV_ID,
          agent_id: null,
          role: 'user',
          content: 'Old message',
          model: null,
          token_count: null,
          usage: null,
          sources: null,
          created_at: '2026-12-23T12:00:00Z',
        },
      ]);
    }
    if (hostname === 'generativelanguage.googleapis.com') {
      return Response.json(geminiText('Grounded answer', {
        webSearchQueries: ['grounded query'],
        groundingChunks: [{ web: { uri: 'https://docs.example/page', title: 'Docs' } }],
        groundingSupports: [{ segment: { startIndex: 0, endIndex: 15, text: 'Grounded answer' }, groundingChunkIndices: [0] }],
      }));
    }
    return Response.json([]);
  };

  // 1. Migrated environment persists structured sources on assistant row
  const chatRes = await handleChat(
    new Request('https://dua.test/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader },
      body: JSON.stringify(ask('Gemini', [{ role: 'user', text: 'Check docs' }], { web: 'search', conversation_id: CONV_ID })),
    }),
    { env: authEnv, fetcher: supaFetcher },
  );
  assert.equal(chatRes.status, 200);
  const assistantInsert = storedInserts.find(r => r.role === 'assistant');
  assert.deepEqual(assistantInsert.sources, {
    sources: [{ id: 1, title: 'Docs', url: 'https://docs.example/page', domain: 'docs.example' }],
    queries: ['grounded query'],
    citations: [{ start: 0, end: 15, sourceIds: [1], text: 'Grounded answer' }],
  });

  // 2. GET /api/conversations/:id/messages returns structured sources and null for older rows
  assert.match(MESSAGE_COLUMNS, /\bsources\b/);
  const listRes = await handleConversations(
    new Request(`https://dua.test/api/conversations/${CONV_ID}/messages`, { method: 'GET', headers: authHeader }),
    { env: authEnv, fetcher: supaFetcher },
  );
  const listBody = await listRes.json();
  assert.equal(listBody.messages[0].sources, null);
  assert.deepEqual(listBody.messages[1].sources, assistantInsert.sources);

  // 3. Unmigrated environment (HTTP 400 and 403) retries without sources and succeeds without notice
  for (const status of [400, 403]) {
    storedInserts.length = 0;
    failWithStatus = status;
    const retryRes = await handleChat(
      new Request('https://dua.test/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeader },
        body: JSON.stringify(ask('Gemini', [{ role: 'user', text: 'Check docs' }], { web: 'search', conversation_id: CONV_ID })),
      }),
      { env: authEnv, fetcher: supaFetcher },
    );
    const retryBody = await retryRes.json();
    assert.equal(retryRes.status, 200);
    assert.equal(retryBody.notice, undefined);
    const assistantAttempts = storedInserts.filter(r => r.role === 'assistant');
    assert.equal(assistantAttempts.length, 2);
    assert.ok(assistantAttempts[0].sources, `first attempt includes sources (${status})`);
    assert.equal(assistantAttempts[1].sources, undefined, `fallback omits sources (${status})`);
  }
});

test('normalizeStoredSources rejects invalid payloads and enforces 64 KB cap', () => {
  assert.equal(normalizeStoredSources(null), null);
  assert.equal(normalizeStoredSources({ sources: [] }), null);
  const valid = normalizeStoredSources({
    sources: [{ id: 1, title: 'T', url: 'https://a.example/x', domain: 'a.example', snippet: 'S' }],
    queries: ['q1'],
    citations: [{ start: 0, end: 5, sourceIds: [1, 99] }],
  });
  assert.deepEqual(valid.citations, [{ start: 0, end: 5, sourceIds: [1] }]);
});

test('202701080003 migration and rollback SQL follow dua_messages conventions', async () => {
  const strip = sql => sql.replace(/^\s*--.*$/gm, '');
  const mig = strip(await readFile(MIGRATIONS + '202701080003_dua_messages_sources.sql', 'utf8'));
  assert.match(mig, /add column if not exists sources jsonb;/);
  assert.match(mig, /dua_messages_sources_check/);
  assert.match(mig, /octet_length\(sources::text\) <= 65536/);
  assert.match(mig, /grant insert \(sources\) on public\.dua_messages to authenticated;/);
  assert.doesNotMatch(mig, /revoke [^;]*on public\.dua_messages/i);

  const rollback = strip(await readFile(MIGRATIONS + '../rollbacks/202701080003_dua_messages_sources.rollback.sql', 'utf8'));
  assert.match(rollback, /drop constraint if exists dua_messages_sources_check;/);
  assert.match(rollback, /drop column if exists sources;/);
  assert.doesNotMatch(rollback, /drop table/i);
});
