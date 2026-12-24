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

import { isInlineSvg, prepareSvgContent } from './slides-html.mjs';
import { prepareWebsiteHtml } from './website-html.mjs';

export const ARTIFACT_KINDS = ['website', 'slides', 'document', 'image', 'code', 'data', 'other'];
export const ARTIFACT_KIND_LABELS = {
  website: 'Website', slides: 'Slides', document: 'Document', image: 'Image', code: 'Code', data: 'Data', other: 'File',
};

const MAX_CONTENT = 200_000;
const MIN_HTML = 200;
const MIN_MARKDOWN_BLOCK = 400;
const MIN_DOCUMENT = 1500;
const MIN_HEADINGS = 3;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Maps an old free-text `type` to a fixed kind. Same rules as the migration backfill, except that a new save
 * of a deck or slide type is 'slides' (202612310001); old rows are not backfilled.
 */
export function kindFromType(type) {
  const t = String(type || '').toLowerCase();
  if (/(deck|slide|presentation)/.test(t)) return 'slides';
  if (/(web|site|page|html)/.test(t)) return 'website';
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

export const PREVIEW_MAX = 280;

/**
 * Up to PREVIEW_MAX characters of plain text for the library card (202612110001 `preview`):
 * tags, fences, markdown marks and image links are dropped and whitespace is collapsed.
 * Empty when nothing readable is left (an SVG, a bare image link).
 */
export function artifactPreview(content) {
  const text = String(content || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    // &amp; is decoded last, so "&amp;lt;" stays the literal text "&lt;" instead of becoming "<".
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/```[^\n]*/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/[*_`~|]/g, '');
  return clip(text, PREVIEW_MAX);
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
  let content = found.content;
  if (found.kind === 'website') content = prepareWebsiteHtml(content, { title: found.title });
  else if (found.kind === 'image' && isInlineSvg(content)) content = prepareSvgContent(content);
  if (!content) return;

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
        size_bytes: Buffer.byteLength(content, 'utf8'),
        url: found.url,
        created_at_ms: now,
        updated_at_ms: now,
        kind: found.kind,
        saved: false,
        source: 'chat',
        conversation_id: typeof conversationId === 'string' && UUID.test(conversationId) ? conversationId : null,
        agent_id: typeof agentId === 'string' && AGENT_ID.test(agentId) ? agentId : null,
        preview: artifactPreview(content) || null,
      };
      const saved = await fetcher(`${base}/rest/v1/dua_artifacts`, {
        method: 'POST', headers, body: JSON.stringify(row), redirect: 'error', signal: AbortSignal.timeout(10000),
      });
      if (!saved.ok) return;
      await fetcher(`${base}/rest/v1/dua_artifact_versions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ owner_id: owner.user.id, artifact_id: artifactId, version_num: 1, content, prompt_note: 'Saved from chat' }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
    } catch {
      // Background save never throws.
    }
  });
}

/**
 * Saves stored files (Imagine results) as image artifacts with their `file_path` (202612110001).
 * Same rules as the chat auto-save: the owner's token and the anon key, best effort, never throws.
 * Awaited by the caller only so a test can see the writes; a failure is swallowed.
 * `files` is [{ path, mimeType, size }]; `title` is the user's prompt.
 */
export async function saveFileArtifacts({ files, title, owner, env = process.env, fetcher = fetch }) {
  if (env.DISABLE_ARTIFACT_AUTOSAVE === '1' || !owner?.user?.id || !owner?.token || !Array.isArray(files)) return 0;
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return 0;
  const folder = String(owner.user.id).toLowerCase() + '/';
  const now = Date.now();
  const rows = files
    .filter(file => typeof file?.path === 'string' && file.path.startsWith(folder) && /^image\/(png|jpeg|webp)$/.test(file.mimeType))
    .map((file, index) => ({
      owner_id: owner.user.id,
      artifact_id: 'art_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20),
      title: clip(title, 120) || 'Image',
      type: ARTIFACT_KIND_LABELS.image,
      timestamp: 'Just now',
      size_bytes: Number.isSafeInteger(file.size) && file.size > 0 ? file.size : 0,
      url: null,
      created_at_ms: now + index,
      updated_at_ms: now + index,
      kind: 'image',
      saved: false,
      source: 'chat',
      file_path: file.path,
      mime_type: file.mimeType,
    }));
  if (!rows.length) return 0;
  try {
    const response = await fetcher(`${base}/rest/v1/dua_artifacts`, {
      method: 'POST',
      headers: { apikey: key, Authorization: `Bearer ${owner.token}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
      body: JSON.stringify(rows),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    return response.ok ? rows.length : 0;
  } catch {
    return 0;
  }
}
