// Artifacts v2: fixed kinds, and saving what a chat reply produced into the owner's library.
//
// detectArtifact() is a pure function: it looks at one assistant reply and returns at most one
// artifact (a web page, an SVG image, a linked image, or a long markdown document) or null.
// triggerArtifactAutoSave() runs it after the reply is stored and, when it finds something,
// writes one dua_artifacts row (source 'chat') plus version 1 in dua_artifact_versions.
//
// It runs in a microtask with the owner's own token and the anon key (RLS applies), never with a
// service key, and it never throws: a storage problem cannot break or slow the chat.
// The Python engine mirrors these rules in dua_engine/agent/agent_context.py (detect_chat_artifact),
// so personal chat and agent chat save the same things. Change both together.

export const ARTIFACT_KINDS = ['website', 'document', 'image', 'code', 'data', 'other'];
export const ARTIFACT_KIND_LABELS = {
  website: 'Website', document: 'Document', image: 'Image', code: 'Code', data: 'Data', other: 'File',
};

const MAX_CONTENT = 200_000;
const MIN_HTML = 200;
const MIN_MARKDOWN_BLOCK = 400;
const MIN_DOCUMENT = 1500;
const MIN_HEADINGS = 3;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Maps an old free-text `type` to a fixed kind. Same rules as the migration backfill. */
export function kindFromType(type) {
  const t = String(type || '').toLowerCase();
  if (/(web|site|page|html|deck|slide)/.test(t)) return 'website';
  if (/(image|photo|png|jpe?g|svg|picture|media|video)/.test(t)) return 'image';
  if (/(code|script|kotlin|python|javascript|typescript|repo)/.test(t)) return 'code';
  if (/(csv|sheet|table|data|json|xlsx)/.test(t)) return 'data';
  if (/(doc|markdown|md|pdf|note|report|text)/.test(t)) return 'document';
  return 'other';
}

function clip(value, max) {
  const oneLine = String(value || '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1).trimEnd() + '…' : oneLine;
}

function stripTags(value) {
  return String(value || '').replace(/<[^>]*>/g, ' ');
}

function fallbackTitle(userText, kind) {
  const first = String(userText || '').split('\n').map(line => line.trim()).find(Boolean) || '';
  return clip(first, 80) || `${ARTIFACT_KIND_LABELS[kind]} from chat`;
}

/** Every fenced block as { lang, body }. An unclosed fence is not a block. */
function fencedBlocks(text) {
  const blocks = [];
  const re = /```([A-Za-z0-9_+-]*)[^\n]*\n([\s\S]*?)\n```/g;
  let match;
  while ((match = re.exec(text)) !== null) blocks.push({ lang: match[1].toLowerCase(), body: match[2] });
  return blocks;
}

function safeImageUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return null;
  const out = parsed.toString();
  return out.length <= 2048 ? out : null;
}

/**
 * Finds the one artifact in an assistant reply, or null.
 * Order: full HTML page, SVG image, a reply with exactly one linked image, a markdown block,
 * then the whole reply when it reads as a long document (MIN_DOCUMENT chars, MIN_HEADINGS headings).
 * Returns { kind, type, title, content, url }.
 */
export function detectArtifact(assistantText, { userText = '' } = {}) {
  const text = typeof assistantText === 'string' ? assistantText : '';
  if (!text.trim()) return null;
  const blocks = fencedBlocks(text);

  const html = blocks.find(b => (b.lang === 'html' || b.lang === 'htm' || b.lang === '')
    && b.body.length >= MIN_HTML && /<(!doctype html|html[\s>]|body[\s>])/i.test(b.body));
  if (html) {
    if (html.body.length > MAX_CONTENT) return null;
    const named = html.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || html.body.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1];
    const title = clip(stripTags(named), 120) || fallbackTitle(userText, 'website');
    return { kind: 'website', type: ARTIFACT_KIND_LABELS.website, title, content: html.body, url: null };
  }

  const svg = blocks.find(b => (b.lang === 'svg' || b.lang === 'xml' || b.lang === '') && /^\s*<svg[\s>]/i.test(b.body) && /<\/svg>\s*$/i.test(b.body));
  if (svg) {
    if (svg.body.length > MAX_CONTENT) return null;
    const named = svg.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
    return { kind: 'image', type: ARTIFACT_KIND_LABELS.image, title: clip(stripTags(named), 120) || fallbackTitle(userText, 'image'), content: svg.body, url: null };
  }

  const outsideCode = text.replace(/```[\s\S]*?```/g, '');
  const images = [...outsideCode.matchAll(/!\[([^\]\n]{0,200})\]\((\S+?)(?:\s+"[^"\n]*")?\)/g)];
  if (images.length === 1) {
    const url = safeImageUrl(images[0][2]);
    if (url) {
      const title = clip(images[0][1], 120) || fallbackTitle(userText, 'image');
      return { kind: 'image', type: ARTIFACT_KIND_LABELS.image, title, content: `![${images[0][1]}](${url})`, url };
    }
  }

  const markdown = blocks.find(b => (b.lang === 'markdown' || b.lang === 'md') && b.body.length >= MIN_MARKDOWN_BLOCK);
  if (markdown) {
    if (markdown.body.length > MAX_CONTENT) return null;
    const heading = markdown.body.match(/^#{1,3}\s+(.+)$/m)?.[1];
    return { kind: 'document', type: ARTIFACT_KIND_LABELS.document, title: clip(heading, 120) || fallbackTitle(userText, 'document'), content: markdown.body, url: null };
  }

  const headings = outsideCode.match(/^#{1,3}\s+\S.*$/gm) || [];
  if (text.length >= MIN_DOCUMENT && headings.length >= MIN_HEADINGS && text.length <= MAX_CONTENT) {
    const title = clip(headings[0].replace(/^#{1,3}\s+/, '').replace(/[*_`]/g, ''), 120) || fallbackTitle(userText, 'document');
    return { kind: 'document', type: ARTIFACT_KIND_LABELS.document, title, content: text, url: null };
  }
  return null;
}

/**
 * After a stored reply, saves its artifact (if any) to the owner's library. Never throws, never awaits
 * in the caller: the work runs in a microtask. Set DISABLE_ARTIFACT_AUTOSAVE=1 to turn it off.
 */
export function triggerArtifactAutoSave({ assistantText, userText = '', conversationId = null, agentId = null, owner, env = process.env, fetcher = fetch }) {
  if (env.DISABLE_ARTIFACT_AUTOSAVE === '1' || !owner?.user?.id || !owner?.token) return;
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return;
  const found = detectArtifact(assistantText, { userText });
  if (!found) return;

  queueMicrotask(async () => {
    try {
      const now = Date.now();
      const artifactId = 'art_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
      const headers = {
        apikey: key,
        Authorization: `Bearer ${owner.token}`,
        'Content-Type': 'application/json',
        Prefer: 'return=minimal',
      };
      const row = {
        owner_id: owner.user.id,
        artifact_id: artifactId,
        title: found.title.slice(0, 200),
        type: found.type,
        timestamp: 'Just now',
        size_bytes: Buffer.byteLength(found.content, 'utf8'),
        url: found.url,
        created_at_ms: now,
        updated_at_ms: now,
        kind: found.kind,
        saved: false,
        source: 'chat',
        conversation_id: typeof conversationId === 'string' && UUID.test(conversationId) ? conversationId : null,
        agent_id: typeof agentId === 'string' && AGENT_ID.test(agentId) ? agentId : null,
      };
      const saved = await fetcher(`${base}/rest/v1/dua_artifacts`, {
        method: 'POST', headers, body: JSON.stringify(row), redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!saved.ok) return;
      await fetcher(`${base}/rest/v1/dua_artifact_versions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ owner_id: owner.user.id, artifact_id: artifactId, version_num: 1, content: found.content, prompt_note: 'Saved from chat' }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Background save never throws.
    }
  });
}
