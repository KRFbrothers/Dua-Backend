// Memory graph ranking, privacy-safe prompt loading, formatting, and async LLM auto-extraction.
import { geminiModel } from './gemini.mjs';
import {
  ACTIVE_MEMORY,
  LIVE,
  UUID_REGEX,
  isForgottenFactMatch,
  isUnsafeMemory,
  memoryTopic,
} from './memory-safety.mjs';

const GRAPH_STOPWORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'your', 'this', 'that', 'with', 'from', 'have', 'was',
  'were', 'what', 'when', 'where', 'which', 'who', 'why', 'how', 'can', 'could', 'would', 'should', 'please',
  'tell', 'show', 'about', 'into', 'mera', 'meri', 'mere', 'kya', 'hai', 'hain', 'kaise', 'mein', 'ko', 'ka', 'ki', 'ke',
]);

function graphTokens(value, max = 24) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const matches = value.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]{2,}/gu) || [];
  const tokens = [];
  const seen = new Set();
  for (const token of matches) {
    if (GRAPH_STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
    if (tokens.length >= max) break;
  }
  return tokens;
}

const normalizeGraphKey = value => String(value || '').toLowerCase().normalize('NFKC').replace(/\s+/g, ' ').trim();

/**
 * Ranks already-scoped memory rows for a query using direct field matches (title, topic, tags, summary)
 * plus 1-hop topic and tag neighbor propagation within the same privacy-fenced candidate list.
 */
export function rankMemoryGraph(rows, query, { limit = 10 } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const qTokens = graphTokens(query, 24);
  if (!qTokens.length) return rows.slice(0, safeLimit);

  const normalizedQuery = normalizeGraphKey(query);
  const directScores = new Array(rows.length).fill(0);
  const topicIndex = new Map();
  const tagIndex = new Map();
  const rowTopics = new Array(rows.length).fill('');
  const rowTags = new Array(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] || {};
    const titleStr = normalizeGraphKey(row.title);
    const titleSet = new Set(graphTokens(row.title, 64));
    const topicStr = normalizeGraphKey(row.topic);
    const topicSet = new Set(graphTokens(row.topic, 32));
    const summarySet = new Set(graphTokens(row.summary, 128));
    const tagsList = Array.isArray(row.tags) ? row.tags.map(normalizeGraphKey).filter(Boolean) : [];
    const tagTokenSet = new Set();
    for (const tag of tagsList) {
      for (const tok of graphTokens(tag, 16)) tagTokenSet.add(tok);
    }

    rowTopics[i] = topicStr;
    rowTags[i] = tagsList;
    if (topicStr) {
      if (!topicIndex.has(topicStr)) topicIndex.set(topicStr, new Set());
      topicIndex.get(topicStr).add(i);
    }
    for (const tag of tagsList) {
      if (!tagIndex.has(tag)) tagIndex.set(tag, new Set());
      tagIndex.get(tag).add(i);
    }

    let score = 0;
    for (const token of qTokens) {
      if (titleSet.has(token)) score += 4;
      if (topicSet.has(token)) score += 3;
      if (tagTokenSet.has(token) || tagsList.includes(token)) score += 3;
      if (summarySet.has(token)) score += 1.5;
    }
    if (score > 0 && titleStr && normalizedQuery.includes(titleStr) && titleStr.length >= 3) score += 6;
    directScores[i] = score;
  }

  const seeds = rows
    .map((_, idx) => ({ idx, score: directScores[idx] }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, 5);
  if (!seeds.length) return rows.slice(0, safeLimit);

  // 1-hop graph propagation across shared topic and tag edges inside this privacy-fenced candidate pool.
  const graphScores = new Array(rows.length).fill(0);
  for (const seed of seeds) {
    const topicKey = rowTopics[seed.idx];
    if (topicKey && topicIndex.has(topicKey)) {
      for (const neighbor of topicIndex.get(topicKey)) {
        if (neighbor !== seed.idx) graphScores[neighbor] = Math.max(graphScores[neighbor], seed.score * 0.45);
      }
    }
    for (const tag of rowTags[seed.idx]) {
      const linked = tagIndex.get(tag);
      if (!linked) continue;
      for (const neighbor of linked) {
        if (neighbor !== seed.idx) graphScores[neighbor] += Math.min(seed.score * 0.35, 3.5);
      }
    }
  }

  const order = rows.map((row, idx) => ({ row, idx, total: directScores[idx] + Math.min(graphScores[idx], 7) }));
  order.sort((a, b) => (b.total > 0) - (a.total > 0) || b.total - a.total || a.idx - b.idx);
  return order.slice(0, safeLimit).map(entry => entry.row);
}

/**
 * Loads privacy-safe memories for the owner:
 * - If conversationId is given: loads where scope is 'global' OR 'group:<conversationId>'.
 * - If no conversationId: loads where scope is 'global' only.
 * - groupOnly (a shared group with members): only 'group:<conversationId>', never 'global'.
 * - Never returns memories tagged with other group:<id> scopes.
 */
export async function loadPrivacySafeMemories({ base, headers, ownerId, conversationId = null, fetcher = fetch, signal = null, limit = 10, groupOnly = false, query = '' }) {
  if (!base || !headers || !ownerId) return [];
  const validConversation = conversationId && UUID_REGEX.test(conversationId);
  // A shared group (groupOnly) never gets the owner's global memories; without a valid id it gets none.
  if (groupOnly && !validConversation) return [];
  const scopeFilter = groupOnly ? `scope=eq.group:${conversationId}`
    : validConversation ? `scope=in.(global,group:${conversationId})`
    : 'scope=eq.global';
  const ownerFilter = `owner_id=eq.${encodeURIComponent(ownerId)}${LIVE}${ACTIVE_MEMORY}`;
  const hasQuery = typeof query === 'string' && query.trim().length > 0;
  const fetchLimit = hasQuery ? Math.min(80, Math.max((Number(limit) || 10) * 6, 40)) : limit;
  const fields = hasQuery
    ? 'memory_id,title,summary,category,scope,source_conversation_id,tags,topic'
    : 'memory_id,title,summary,category,scope,source_conversation_id';
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=${fields}&${ownerFilter}&${scopeFilter}&order=updated_at_ms.desc&limit=${fetchLimit}`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const active = rows.filter(r => r && !r.deleted_at && r.forgotten !== true);
    return hasQuery ? rankMemoryGraph(active, query, { limit }) : active;
  } catch {
    return [];
  }
}

/** Formats memory rows into a structured notes block for context injection. */
export function formatMemories(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  return rows.filter(r => r && !r.deleted_at && r.forgotten !== true).map(r => {
    const scopeLabel = r.scope === 'global' ? 'global' : 'thread';
    const cat = r.category ? ` (${r.category})` : '';
    const body = r.summary ? `${r.title}: ${r.summary}` : r.title;
    return `- [${scopeLabel}${cat}] ${body}`.trim();
  }).join('\n');
}

/**
 * Up to 20 of the owner's existing topics, most used first, so auto-capture reuses them instead of
 * inventing near-duplicates. Any failure returns [] and extraction goes on without the hint.
 */
async function knownTopics({ base, key, owner, fetcher }) {
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=topic&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}${ACTIVE_MEMORY}&topic=neq.&limit=1000`, {
      method: 'GET',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    const counts = new Map();
    for (const row of rows) {
      const topic = memoryTopic(row?.topic);
      if (topic) counts.set(topic, (counts.get(topic) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 20).map(([topic]) => topic);
  } catch {
    return [];
  }
}

async function loadForgottenFacts({ base, key, owner, fetcher }) {
  try {
    const res = await fetcher(`${base}/rest/v1/dua_memories?select=title,summary,forgotten&owner_id=eq.${encodeURIComponent(owner.user.id)}${LIVE}&forgotten=is.true&limit=200`, {
      method: 'GET',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return [];
    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows)) return [];
    return rows.filter(row => row && row.forgotten === true && !row.deleted_at);
  } catch {
    return [];
  }
}

/**
 * Background auto-extraction: extracts durable facts/preferences from a chat or task turn.
 * Runs non-blockingly via queueMicrotask, never affects the ongoing chat stream/response.
 */
export function triggerMemoryAutoExtraction({ userText, assistantText, conversationId = null, groupOnly = false, sourceType = 'chat', sourceLabel = '', owner, env = process.env, fetcher = fetch }) {
  if (env.DISABLE_MEMORY_EXTRACTION === '1' || !owner?.user?.id || !owner?.token) return;
  // A shared group keeps what is said there inside the group: nothing from it becomes a global memory.
  if (groupOnly && !(conversationId && UUID_REGEX.test(conversationId))) return;
  if (!userText || typeof userText !== 'string' || userText.length < 5) return;
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  const geminiKey = env.GEMINI_API_KEY;
  if (!base || !key || !geminiKey) return;

  const model = geminiModel(env);
  const extractUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  queueMicrotask(async () => {
    try {
      const known = await knownTopics({ base, key, owner, fetcher });
      const topicHint = known.length
        ? `\n\nTopics this user already has (reuse one when it fits, otherwise make a new one): ${known.join(', ')}`
        : '';
      const prompt = `You are a memory extractor for an AI assistant. Analyze this single conversation turn and extract 0 to 2 durable facts or user preferences worth remembering for future sessions.\n\nClassification rules:\n- "global": General preferences (e.g. coding style, preferred framework, tone, language, domain) that apply to ANY future conversation.\n- "thread": Project-specific, architecture, or sensitive thread facts (e.g. project setup, current repo name, local ports) that apply ONLY to this specific thread.\n\nSkip transient Q&A, greetings, one-off bugs, and sensitive data (passwords, tokens, keys, emails, secrets).\n\nEvery memory also gets a "topic": the subject it belongs to, 1 to 3 words in Title Case (for example "Dua App", "Health", "Travel").${topicHint}\n\nUser: ${userText.slice(0, 1500)}\nAssistant: ${(assistantText || '').slice(0, 1500)}\n\nReply with JSON ONLY:\n{"memories": [{"title": "short title max 50 chars", "summary": "brief summary max 200 chars", "category": "preference|fact|project", "scope": "global|thread", "topic": "1 to 3 words"}]}`;

      const res = await fetcher(extractUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens: 512, temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      const textVal = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const cleanJson = textVal.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      const parsed = JSON.parse(cleanJson);
      const items = Array.isArray(parsed?.memories) ? parsed.memories : [];
      const forgottenRows = items.length ? await loadForgottenFacts({ base, key, owner, fetcher }) : [];
      const cleanSourceType = sourceType === 'task' ? 'task' : 'chat';
      const cleanSourceLabel = typeof sourceLabel === 'string' ? sourceLabel.trim().slice(0, 200) : '';

      for (const item of items.slice(0, 2)) {
        if (!item || typeof item !== 'object') continue;
        const title = (typeof item.title === 'string' ? item.title.trim() : '').slice(0, 200);
        const summary = (typeof item.summary === 'string' ? item.summary.trim() : '').slice(0, 2000);
        if (!title || isUnsafeMemory(title) || isUnsafeMemory(summary)) continue;
        if (isForgottenFactMatch({ title, summary }, forgottenRows)) continue;
        const topicRaw = memoryTopic(item.topic);
        const topic = topicRaw && !isUnsafeMemory(topicRaw) ? topicRaw : '';

        const isThread = Boolean(conversationId) && (groupOnly || item.scope === 'thread');
        const scope = isThread ? `group:${conversationId}` : 'global';
        const now = Date.now();
        const memId = 'mem_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);

        const row = {
          owner_id: owner.user.id,
          memory_id: memId,
          title,
          summary,
          timestamp: 'Just now',
          category: (typeof item.category === 'string' ? item.category.trim() : 'fact').slice(0, 40),
          url: null,
          scope,
          source_conversation_id: isThread ? conversationId : null,
          source_type: cleanSourceType,
          source_label: cleanSourceLabel,
          topic,
          forgotten: false,
          forgotten_at: null,
          created_at_ms: now,
          updated_at_ms: now,
        };

        await fetcher(`${base}/rest/v1/dua_memories`, {
          method: 'POST',
          headers: {
            apikey: key,
            Authorization: `Bearer ${owner.token}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify(row),
          signal: AbortSignal.timeout(10000),
        }).catch(() => {});
      }
    } catch {
      // Non-blocking background extraction never throws
    }
  });
}
