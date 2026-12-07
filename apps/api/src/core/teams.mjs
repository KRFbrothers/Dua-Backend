// Agent teams (migration 202612090001_dua_team_templates.sql). A team is an ordinary group chat with up
// to three catalog agents in it and, optionally, friends from the circle as members.
//
//   GET  /api/teams/templates?category=   -> { templates: [template], categories }
//   POST /api/teams { templateSlug?, title?, agentSlugs?, memberIds? } -> 201 { conversation, agents, members }
//
// POST creates the whole team in one call: it installs each catalog agent into the caller's own
// dua_agents (the same upsert as POST /api/agents/install), creates the conversation, assigns the agents
// to it and adds the members. If a step after the conversation exists fails, the conversation is
// deleted again (its agent and member rows go with it by cascade), so a half-made team is not left
// behind; installed agent copies stay, as after a normal install.
//
// Who pays: the group owner, as for every group (owner decision, 2026-12-02). Only the owner's turns
// get AI replies until Phase 5, so a team has no billing field.
//
// Reads and the owner's own writes use the caller's token plus the anon key, never a service key.
// Members are added with the service-role store (dua_conversation_members has no token write policy),
// after the same friend-circle check as POST /api/conversations/:id/members.

import { readJsonLimited } from './limited-json.mjs';
import { resolveOwner, StorageError } from './storage.mjs';
import { AGENT_CATALOG_CATEGORIES, catalogAgentRow, isReservedAgentSlug } from './agents-skills.mjs';
import { CONVERSATION_COLUMNS, MAX_GROUP_MEMBERS, presentConversation, upstreamFailure, UUID } from './conversations.mjs';
import { memberStore, storeCall } from './members.mjs';
import { loadCircleProfiles } from './invites.mjs';

const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// Owner decision 2026-12-07: a group takes any number of agents. The request body limit bounds the list.
// Without an @mention only the first three still reply (prepareConversationChat); @mention reaches any.
export const TEAM_MAX_MEMBERS = MAX_GROUP_MEMBERS; // same cap as adding people to a group later
const TEAM_TITLE_MAX = 100;
const MAX_BODY = 16 * 1024;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TEMPLATE_FIELDS = 'slug,name,description,category,tags,agent_slugs,sort_order';
const CATALOG_FIELDS = 'slug,name,description,category,mode,version,system_prompt';
const FEATURE = 'Teams';

function templatesFailure(status) {
  if (status === 404) return noStore('Team templates are not set up. Apply the dua_team_templates migration.', 503);
  return upstreamFailure(status);
}

function catalogFailure(status) {
  if (status === 404) return noStore('Agent catalog is not set up. Apply the dua_agent_catalog migration.', 503);
  return upstreamFailure(status);
}

const presentTemplate = (row, catalog) => ({
  slug: row.slug,
  name: row.name,
  description: row.description,
  category: row.category,
  tags: Array.isArray(row.tags) ? row.tags : [],
  // A slug the catalog no longer has is listed as unavailable, so the app can say why Create fails.
  agents: (Array.isArray(row.agent_slugs) ? row.agent_slugs : []).map(slug => {
    const entry = catalog.get(slug);
    return { slug, name: entry ? entry.name : slug, available: Boolean(entry) };
  }),
});

/** Validates the POST body; returns { request } or { error }. */
export function parseTeamRequest(data, ownerId) {
  if (!isObject(data)) return { error: 'Invalid request.' };
  const known = new Set(['templateSlug', 'title', 'agentSlugs', 'memberIds']);
  if (Object.keys(data).some(key => !known.has(key))) return { error: 'Invalid request.' };

  let templateSlug = null;
  if (data.templateSlug !== undefined && data.templateSlug !== null) {
    if (typeof data.templateSlug !== 'string' || !SLUG.test(data.templateSlug)) return { error: 'Invalid templateSlug.' };
    templateSlug = data.templateSlug;
  }

  let title = null;
  if (data.title !== undefined && data.title !== null) {
    title = typeof data.title === 'string' ? data.title.trim().replace(/\s+/g, ' ') : '';
    if (!title || title.length > TEAM_TITLE_MAX) return { error: 'Invalid title.' };
  }

  let agentSlugs = null;
  if (data.agentSlugs !== undefined && data.agentSlugs !== null) {
    if (!Array.isArray(data.agentSlugs) || data.agentSlugs.length < 1) {
      return { error: 'Choose at least 1 agent.' };
    }
    if (data.agentSlugs.some(slug => typeof slug !== 'string' || !SLUG.test(slug))) return { error: 'Invalid agentSlugs.' };
    if (new Set(data.agentSlugs).size !== data.agentSlugs.length) return { error: 'Invalid agentSlugs.' };
    agentSlugs = [...data.agentSlugs];
  }

  let memberIds = [];
  if (data.memberIds !== undefined && data.memberIds !== null) {
    if (!Array.isArray(data.memberIds) || data.memberIds.length > TEAM_MAX_MEMBERS) {
      return { error: `Add at most ${TEAM_MAX_MEMBERS} people.` };
    }
    if (data.memberIds.some(id => typeof id !== 'string' || !UUID.test(id))) return { error: 'Invalid memberIds.' };
    memberIds = data.memberIds.map(id => id.toLowerCase());
    if (new Set(memberIds).size !== memberIds.length) return { error: 'Invalid memberIds.' };
    if (memberIds.includes(String(ownerId).toLowerCase())) return { error: 'You are already in this team.' };
  }

  if (!templateSlug && !agentSlugs) return { error: 'Choose a template or agents.' };
  if (!templateSlug && !title) return { error: 'Invalid title.' };
  return { request: { templateSlug, title, agentSlugs, memberIds } };
}

export async function handleTeams(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || parts[1] !== 'teams' || parts.length > 3) return noStore('Not found.', 404);
  const templatesRoute = parts.length === 3 && parts[2] === 'templates';
  if (parts.length === 3 && !templatesRoute) return noStore('Not found.', 404);
  if (request.method !== (templatesRoute ? 'GET' : 'POST')) return noStore('Method not allowed.', 405);

  let owner;
  try {
    owner = await resolveOwner(request, { env, fetcher, feature: FEATURE, allowFriends: true });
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
  const rowsOf = async response => {
    const rows = await response.json().catch(() => null);
    return Array.isArray(rows) ? rows : null;
  };
  const catalogEntries = async slugs => {
    const response = await db('dua_agent_catalog', `?select=${CATALOG_FIELDS}&slug=in.(${slugs.map(encodeURIComponent).join(',')})`, { method: 'GET' });
    if (!response.ok) throw catalogFailure(response.status);
    const rows = await rowsOf(response);
    if (!rows) throw noStore('Agent catalog returned an invalid list.', 502);
    return new Map(rows.map(row => [row.slug, row]));
  };

  try {
    if (templatesRoute) {
      const rawCategory = url.searchParams.get('category');
      const category = rawCategory ? rawCategory.trim().toLowerCase() : '';
      if (category && !AGENT_CATALOG_CATEGORIES.includes(category)) return noStore('Invalid category.', 400);
      const filter = category ? `&category=eq.${encodeURIComponent(category)}` : '';
      const response = await db('dua_team_templates', `?select=${TEMPLATE_FIELDS}${filter}&order=sort_order.asc,slug.asc&limit=100`, { method: 'GET' });
      if (!response.ok) return templatesFailure(response.status);
      const rows = await rowsOf(response);
      if (!rows) return noStore('Team templates returned an invalid list.', 502);
      const slugs = [...new Set(rows.flatMap(row => Array.isArray(row.agent_slugs) ? row.agent_slugs : []))].filter(slug => SLUG.test(slug));
      const catalog = slugs.length ? await catalogEntries(slugs) : new Map();
      return ok({ templates: rows.map(row => presentTemplate(row, catalog)), categories: AGENT_CATALOG_CATEGORIES });
    }

    let data;
    try { data = await readJsonLimited(request, MAX_BODY); } catch (error) {
      return error?.status === 413 ? noStore('Request body is too large.', 413) : noStore('Invalid request.', 400);
    }
    const { request: team, error } = parseTeamRequest(data, owner.user.id);
    if (error) return noStore(error, 400);

    let title = team.title;
    let agentSlugs = team.agentSlugs;
    if (team.templateSlug) {
      const found = await db('dua_team_templates', `?select=${TEMPLATE_FIELDS}&slug=eq.${encodeURIComponent(team.templateSlug)}&limit=1`, { method: 'GET' });
      if (!found.ok) return templatesFailure(found.status);
      const template = (await rowsOf(found))?.[0];
      if (!template) return noStore('That team template was not found.', 404);
      title ??= String(template.name).slice(0, TEAM_TITLE_MAX);
      agentSlugs ??= Array.isArray(template.agent_slugs) ? [...template.agent_slugs] : [];
    }
    if (!agentSlugs?.length || agentSlugs.some(slug => !SLUG.test(slug))) return noStore('That team has no valid agents.', 409);
    if (agentSlugs.some(isReservedAgentSlug)) return noStore('That agent cannot be added to a team.', 400);

    // Every check that can refuse the request runs before anything is written.
    const catalog = await catalogEntries(agentSlugs);
    if (agentSlugs.some(slug => !catalog.has(slug))) return noStore('An agent of this team is not in the catalog.', 409);

    let admin = null;
    if (team.memberIds.length) {
      const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
      if (!store) return noStore('Adding people needs SUPABASE_SERVICE_ROLE_KEY on the server.', 503);
      admin = (path, init = {}) => storeCall(store, path, { fetcher, signal: request.signal, ...init });
      const circle = await loadCircleProfiles(store, env, { fetcher, signal: request.signal });
      if (!circle) return noStore('The friend circle is temporarily unavailable. Retry.', 502);
      const inCircle = new Set(circle.map(person => String(person.userId).toLowerCase()));
      if (team.memberIds.some(id => !inCircle.has(id))) return noStore('Only people in your friend circle can be added.', 403);
    }

    // 1. Install the agents into the caller's own dua_agents (idempotent upsert).
    const installed = await db('dua_agents', '?select=id,name&on_conflict=id,owner_id', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(agentSlugs.map(slug => catalogAgentRow(catalog.get(slug), owner.user.id))),
    });
    if (!installed.ok) return upstreamFailure(installed.status);
    const agentRows = await rowsOf(installed);
    if (!agentRows || agentRows.length !== agentSlugs.length) return noStore('Agents did not confirm the install.', 502);
    const agentNames = new Map(agentRows.map(row => [row.id, row.name]));

    // 2. Create the group conversation.
    const created = await db('dua_conversations', `?select=${CONVERSATION_COLUMNS}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: JSON.stringify({ owner_id: owner.user.id, title, agent_id: agentSlugs[0] }),
    });
    if (!created.ok) return upstreamFailure(created.status);
    const conversation = (await rowsOf(created))?.[0];
    if (!conversation?.id) return noStore('Conversations did not confirm the save.', 502);
    const conversationId = String(conversation.id).toLowerCase();

    // Compensating delete. It never hides the caller's error, but a failure is logged: it leaves a
    // half-created group behind that the owner has to delete by hand.
    const undo = async () => {
      try {
        const removed = await db('dua_conversations', `?id=eq.${encodeURIComponent(conversationId)}&owner_id=eq.${encodeURIComponent(owner.user.id)}`, { method: 'DELETE' });
        if (!removed.ok) console.error(`[dua-teams] partial write: undo of group ${conversationId} failed (HTTP ${removed.status}).`);
      } catch (error) {
        console.error(`[dua-teams] partial write: undo of group ${conversationId} failed (${error?.name || 'error'}).`);
      }
    };

    try {
      // 3. Assign the agents, in the order chosen (added_at keeps that order for dispatch).
      const assigned = await db('dua_conversation_agents', '?select=agent_id', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify(agentSlugs.map(slug => ({ conversation_id: conversationId, agent_id: slug, owner_id: owner.user.id }))),
      });
      if (!assigned.ok) throw upstreamFailure(assigned.status);
      const assignedRows = await rowsOf(assigned);
      if (!assignedRows || assignedRows.length !== agentSlugs.length) throw noStore(`${FEATURE} did not confirm the agents.`, 502);

      // 4. Add the members.
      if (admin) {
        const added = await admin('/rest/v1/dua_conversation_members?on_conflict=conversation_id,user_id', {
          method: 'POST', prefer: 'resolution=ignore-duplicates,return=minimal',
          body: team.memberIds.map(userId => ({ conversation_id: conversationId, user_id: userId })),
        });
        if (!added.response.ok) throw noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
      }
    } catch (error) {
      await undo();
      throw error;
    }

    return ok({
      conversation: presentConversation(conversation, owner.user.id),
      templateSlug: team.templateSlug,
      agents: agentSlugs.map(slug => ({ slug, name: agentNames.get(slug) || catalog.get(slug).name })),
      members: team.memberIds,
    }, 201);
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore(`${FEATURE} are temporarily unavailable. Retry.`, 502);
  }
}
