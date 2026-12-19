// Chat channels: the owner's topic threads (Design, Email Checker, Daily Planning), kept in groups,
// plus one "Everything" channel, and the rules Dua saved for each channel (owner decision 2026-12-19,
// migration 202701020001_dua_chat_channels.sql).
//
// A channel IS one of the owner's conversations (dua_conversations) with a row in dua_chat_channels; its
// messages are ordinary conversation messages, and deleting the channel is DELETE /api/conversations/:id
// (the channel row and its rules follow the conversation). Memory stays one shared pool: a channel keeps
// no memories of its own. This is not /api/channels/*, which is Telegram and mail inbound.
//
// AUTH: every request goes through resolveOwner (owner only) and uses the owner's token with the anon
// key, so row level security decides every row; every query also carries an explicit owner filter.
//
//   GET    /api/chat-channels                         -> { channels } (creates the Everything channel once)
//   POST   /api/chat-channels { title, group?, icon?, color?, subtitle? } -> 201 { channel }
//   PATCH  /api/chat-channels/:id { title?, group?, icon?, color?, subtitle? } -> { channel }
//   GET    /api/chat-channels/:id/rules               -> { rules }
//   DELETE /api/chat-channels/:id/rules/:ruleId       -> 204
import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { OFFICIAL_AGENT_ID } from './agents-skills.mjs';
import { UUID } from './conversations.mjs';

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

const FEATURE = 'Channels';
const MAX_BODY = 8 * 1024;
export const CHANNELS_MAX = 100;
export const RULES_MAX = 50;
export const EVERYTHING_TITLE = 'Everything';
/** Colour keys the apps map to their own tokens; a hex value is never stored. */
export const CHANNEL_COLORS = ['clay', 'ember', 'blue', 'green', 'violet', 'pink', 'gray'];
const ICON = /^[a-z0-9_]{1,32}$/;
const CHANNEL_COLUMNS = 'conversation_id,group_name,icon,color,subtitle,is_everything,created_at';
const CONVERSATION_COLUMNS = 'id,title,pinned,last_message_preview,last_message_at';
const RULE_COLUMNS = 'id,conversation_id,rule,created_at';

export const presentChannel = (channel, conversation) => ({
  id: channel.conversation_id,
  title: conversation?.title ?? EVERYTHING_TITLE,
  group: channel.group_name ?? null,
  icon: channel.icon,
  color: channel.color,
  subtitle: channel.subtitle || '',
  everything: channel.is_everything === true,
  pinned: conversation?.pinned === true,
  lastMessagePreview: conversation?.last_message_preview || '',
  lastMessageAt: conversation?.last_message_at ?? channel.created_at,
  createdAt: channel.created_at,
});
const presentRule = row => ({ id: row.id, channelId: row.conversation_id, rule: row.rule, createdAt: row.created_at });

/** Everything first, then the groups by name (ungrouped first), then oldest first inside a group. */
export function sortChannels(channels) {
  return [...channels].sort((a, b) => {
    if (a.everything !== b.everything) return a.everything ? -1 : 1;
    const ga = a.group ?? '', gb = b.group ?? '';
    if (ga !== gb) return ga.localeCompare(gb);
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  });
}

function upstreamFailure(status) {
  if (status === 401) return noStore('Session expired. Sign in again.', 401);
  if (status === 403) return noStore('This account cannot use channels.', 403);
  if (status === 404) return noStore('Channels are not set up. Apply the 202701020001_dua_chat_channels migration (see SUPABASE.md).', 503);
  if (status === 429) return noStore('Too many requests. Retry shortly.', 429);
  return noStore('Channels are temporarily unavailable. Retry.', 502);
}

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * Reads the editable channel fields from a body. `requireTitle` is true on create. Returns
 * { channel, title } with only the fields that were sent, or { error }.
 */
export function channelFields(data, { requireTitle = false } = {}) {
  if (!isObject(data)) return { error: 'Invalid request.' };
  const channel = {};
  let title;
  if (data.title !== undefined || requireTitle) {
    title = typeof data.title === 'string' ? data.title.trim() : '';
    if (!title || title.length > 80) return { error: 'Invalid title.' };
  }
  if (data.group !== undefined) {
    if (data.group === null) channel.group_name = null;
    else {
      const group = typeof data.group === 'string' ? data.group.trim() : '';
      if (group.length > 40) return { error: 'Invalid group.' };
      channel.group_name = group || null;
    }
  }
  if (data.icon !== undefined) {
    if (typeof data.icon !== 'string' || !ICON.test(data.icon)) return { error: 'Invalid icon.' };
    channel.icon = data.icon;
  }
  if (data.color !== undefined) {
    if (!CHANNEL_COLORS.includes(data.color)) return { error: 'Invalid color.' };
    channel.color = data.color;
  }
  if (data.subtitle !== undefined) {
    const subtitle = typeof data.subtitle === 'string' ? data.subtitle.trim() : null;
    if (subtitle === null || subtitle.length > 120) return { error: 'Invalid subtitle.' };
    channel.subtitle = subtitle;
  }
  return { channel, title };
}

export async function handleChatChannels(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'chat-channels' || parts.length > 5) return noStore('Not found.', 404);
  const id = (parts[2] || '').toLowerCase();
  const action = parts[3] || '';
  const ruleId = (parts[4] || '').toLowerCase();
  if (parts.length >= 3 && !UUID.test(id)) return noStore('Not found.', 404);
  if (parts.length >= 4 && action !== 'rules') return noStore('Not found.', 404);
  if (parts.length === 5 && !UUID.test(ruleId)) return noStore('Not found.', 404);
  const allowed = parts.length === 2 ? ['GET', 'POST'] : parts.length === 3 ? ['PATCH'] : parts.length === 4 ? ['GET'] : ['DELETE'];
  if (!allowed.includes(request.method)) return noStore('Method not allowed.', 405);

  let data;
  if (request.method === 'POST' || request.method === 'PATCH') {
    try { data = await readJsonLimited(request, MAX_BODY); }
    catch (error) { return noStore(error.status === 413 ? 'This request is too large.' : 'Invalid request.', error.status || 400); }
  }

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: FEATURE });
  } catch (error) {
    return noStore(error instanceof StorageError ? error.message : 'Account verification is unavailable. Retry.', error.status || 503);
  }

  // The anon (publishable) key only: a secret or service-role key is refused, never used.
  const base = String(env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = String(env.SUPABASE_ANON_KEY || '');
  if (!base.startsWith('https://') || !key || key.startsWith('sb_secret_')) return noStore(`${FEATURE} storage is not configured.`, 503);
  const headers = { apikey: key, Authorization: `Bearer ${owner.token}`, Accept: 'application/json' };
  const db = (table, path, init = {}) => fetcher(`${base}/rest/v1/${table}${path}`, {
    redirect: 'error',
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(15000)]),
  });
  const write = (table, path, method, body) => db(table, path, {
    method,
    headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
    body: JSON.stringify(body),
  });
  const me = owner.user.id;
  const ownerFilter = `owner_id=eq.${encodeURIComponent(me)}`;
  const rowsOf = async response => {
    const rows = await response.json().catch(() => null);
    return Array.isArray(rows) ? rows : null;
  };

  /** The owner's channel rows, or a Response on failure. */
  const readChannels = async () => {
    const res = await db('dua_chat_channels', `?select=${CHANNEL_COLUMNS}&${ownerFilter}&order=created_at.asc&limit=${CHANNELS_MAX + 1}`, { method: 'GET' });
    if (!res.ok) return upstreamFailure(res.status);
    const rows = await rowsOf(res);
    return rows ?? upstreamFailure(502);
  };
  /** Conversation rows for the given ids, keyed by id, or a Response on failure. */
  const readConversations = async ids => {
    if (!ids.length) return new Map();
    const res = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}&${ownerFilter}&id=in.(${ids.map(encodeURIComponent).join(',')})`, { method: 'GET' });
    if (!res.ok) return upstreamFailure(res.status);
    const rows = await rowsOf(res);
    return rows ? new Map(rows.map(row => [row.id, row])) : upstreamFailure(502);
  };
  /** One channel row by id, null when it is not the owner's, or a Response on failure. */
  const readChannel = async channelId => {
    const res = await db('dua_chat_channels', `?select=${CHANNEL_COLUMNS}&conversation_id=eq.${encodeURIComponent(channelId)}&${ownerFilter}&limit=1`, { method: 'GET' });
    if (!res.ok) return upstreamFailure(res.status);
    const rows = await rowsOf(res);
    return rows ? (rows[0] ?? null) : upstreamFailure(502);
  };
  /**
   * Creates the conversation and then its channel row. When the channel row cannot be saved the
   * conversation is deleted again, so no half-made channel stays behind. Returns { channel, conversation },
   * { conflict: true } when the database refused a second Everything channel, or a Response.
   */
  const createChannel = async (title, fields, everything) => {
    const convRes = await write('dua_conversations', '', 'POST', { owner_id: me, title, agent_id: OFFICIAL_AGENT_ID });
    if (!convRes.ok) return upstreamFailure(convRes.status);
    const conversation = (await rowsOf(convRes))?.[0];
    if (!conversation?.id) return upstreamFailure(502);
    const channelRes = await write('dua_chat_channels', '', 'POST', { owner_id: me, conversation_id: conversation.id, is_everything: everything, ...fields });
    const channel = channelRes.ok ? (await rowsOf(channelRes))?.[0] : null;
    if (!channel) {
      await db('dua_conversations', `?id=eq.${encodeURIComponent(conversation.id)}&${ownerFilter}`, { method: 'DELETE' }).catch(() => null);
      if (channelRes.status === 409) return { conflict: true };
      return upstreamFailure(channelRes.ok ? 502 : channelRes.status);
    }
    return { channel, conversation };
  };

  try {
    if (parts.length === 2 && request.method === 'GET') {
      let rows = await readChannels();
      if (rows instanceof Response) return rows;
      if (!rows.some(row => row.is_everything === true)) {
        const made = await createChannel(EVERYTHING_TITLE, { icon: 'everything' }, true);
        if (made instanceof Response) return made;
        // A parallel request made it first (the one-Everything index refused this one): read it back.
        rows = await readChannels();
        if (rows instanceof Response) return rows;
      }
      const conversations = await readConversations(rows.map(row => row.conversation_id));
      if (conversations instanceof Response) return conversations;
      // A channel whose conversation is gone is not listed (the cascade removes it shortly after).
      const channels = rows.filter(row => conversations.has(row.conversation_id))
        .map(row => presentChannel(row, conversations.get(row.conversation_id)));
      return ok({ channels: sortChannels(channels).slice(0, CHANNELS_MAX) });
    }

    if (parts.length === 2 && request.method === 'POST') {
      const parsed = channelFields(data, { requireTitle: true });
      if (parsed.error) return noStore(parsed.error, 400);
      const rows = await readChannels();
      if (rows instanceof Response) return rows;
      if (rows.length >= CHANNELS_MAX) return noStore(`A maximum of ${CHANNELS_MAX} channels is allowed.`, 409);
      const made = await createChannel(parsed.title, parsed.channel, false);
      if (made instanceof Response) return made;
      if (made.conflict) return noStore('Channels are temporarily unavailable. Retry.', 502);
      return ok({ channel: presentChannel(made.channel, made.conversation) }, 201);
    }

    const channel = await readChannel(id);
    if (channel instanceof Response) return channel;
    if (!channel) return noStore('Not found.', 404);

    if (parts.length === 3) {
      const parsed = channelFields(data);
      if (parsed.error) return noStore(parsed.error, 400);
      if (channel.is_everything && parsed.title !== undefined && parsed.title !== EVERYTHING_TITLE) {
        return noStore('The Everything channel keeps its name.', 400);
      }
      if (channel.is_everything && 'group_name' in parsed.channel && parsed.channel.group_name !== null) {
        return noStore('The Everything channel is not in a group.', 400);
      }
      let saved = channel;
      if (Object.keys(parsed.channel).length) {
        const res = await write('dua_chat_channels', `?conversation_id=eq.${encodeURIComponent(id)}&${ownerFilter}`, 'PATCH', parsed.channel);
        if (!res.ok) return upstreamFailure(res.status);
        saved = (await rowsOf(res))?.[0];
        if (!saved) return noStore('Not found.', 404);
      }
      if (parsed.title !== undefined && !channel.is_everything) {
        const res = await write('dua_conversations', `?id=eq.${encodeURIComponent(id)}&${ownerFilter}`, 'PATCH', { title: parsed.title });
        if (!res.ok) return upstreamFailure(res.status);
      }
      const conversations = await readConversations([id]);
      if (conversations instanceof Response) return conversations;
      if (!conversations.has(id)) return noStore('Not found.', 404);
      return ok({ channel: presentChannel(saved, conversations.get(id)) });
    }

    if (parts.length === 4) {
      const res = await db('dua_chat_channel_rules', `?select=${RULE_COLUMNS}&conversation_id=eq.${encodeURIComponent(id)}&${ownerFilter}&order=created_at.asc&limit=${RULES_MAX}`, { method: 'GET' });
      if (!res.ok) return upstreamFailure(res.status);
      const rows = await rowsOf(res);
      if (!rows) return upstreamFailure(502);
      return ok({ rules: rows.map(presentRule) });
    }

    const res = await db('dua_chat_channel_rules', `?id=eq.${encodeURIComponent(ruleId)}&conversation_id=eq.${encodeURIComponent(id)}&${ownerFilter}`, {
      method: 'DELETE',
      headers: { Prefer: 'return=representation' },
    });
    if (!res.ok) return upstreamFailure(res.status);
    const removed = await rowsOf(res);
    if (!removed) return upstreamFailure(502);
    if (!removed.length) return noStore('Not found.', 404);
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
  }
}
