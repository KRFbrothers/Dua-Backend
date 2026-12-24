// Shared read-only skill catalog (dua_skill_catalog) and agent catalog (dua_agent_catalog) handlers.
import {
  MODES,
  OFFICIAL_AGENTS,
  SLUG_REGEX,
  isObject,
  noStore,
  ok,
  presentAgent,
  presentSkill,
  readBody,
  upstreamFailure,
} from './agent-shared.mjs';

export const CATALOG_CATEGORIES = Object.freeze([
  'productivity', 'development', 'creative', 'business', 'document', 'communication', 'research', 'automation',
]);
export const CATALOG_DEFAULT_LIMIT = 25;
export const CATALOG_MAX_LIMIT = 50;
const CATALOG_MAX_OFFSET = 100000;
const CATALOG_MAX_QUERY = 100;
const CATALOG_LIST_FIELDS = 'slug,title,description,category,version';
const CATALOG_DETAIL_FIELDS = 'slug,title,description,category,version,body_md,source_url,created_at,updated_at';
const AGENT_SKILL_TITLE_MAX = 100; // dua_agent_skills.title limit; catalog titles may be up to 120

/** Free text to plain search words: letters, digits and spaces only, so nothing reaches PostgREST syntax. */
export function sanitizeCatalogQuery(raw) {
  if (typeof raw !== 'string') return '';
  return raw.normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().slice(0, CATALOG_MAX_QUERY).trim();
}

function catalogFailure(status) {
  if (status === 404) return noStore('Skill catalog is not set up. Apply the dua_skill_catalog migration.', 503);
  return upstreamFailure(status, 'Skill catalog');
}

const presentCatalogItem = (row, installed) => ({
  slug: row.slug,
  title: row.title,
  description: row.description,
  category: row.category,
  version: row.version,
  installed,
});

function pageNumber(raw, fallback) {
  if (raw === null || raw === '') return fallback;
  return /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
}

export async function handleSkillCatalog(request, { url, parts, db, rowsOf, ownerFilter, owner, starterMap }) {
  const installedIds = async slugs => {
    if (!slugs.length) return new Set();
    const response = await db('dua_agent_skills', `?select=id&${ownerFilter}&id=in.(${slugs.map(encodeURIComponent).join(',')})`, { method: 'GET' });
    if (!response.ok) throw upstreamFailure(response.status, 'Skills');
    const rows = await rowsOf(response);
    if (!rows) throw noStore('Skills returned an invalid list.', 502);
    return new Set(rows.map(row => row.id));
  };

  // GET /api/skills/catalog?q=&category=&limit=&offset=
  if (parts[2] === 'catalog' && parts.length === 3) {
    const query = sanitizeCatalogQuery(url.searchParams.get('q'));
    const rawCategory = url.searchParams.get('category');
    const category = rawCategory ? rawCategory.trim().toLowerCase() : '';
    if (category && !CATALOG_CATEGORIES.includes(category)) return noStore('Invalid category.', 400);
    const requestedLimit = pageNumber(url.searchParams.get('limit'), CATALOG_DEFAULT_LIMIT);
    const offset = pageNumber(url.searchParams.get('offset'), 0);
    if (!Number.isInteger(requestedLimit) || !Number.isInteger(offset) || offset > CATALOG_MAX_OFFSET) {
      return noStore('Invalid limit or offset.', 400);
    }
    const limit = Math.min(Math.max(requestedLimit, 1), CATALOG_MAX_LIMIT);

    let filters = '';
    if (category) filters += `&category=eq.${encodeURIComponent(category)}`;
    if (query) filters += `&search_tsv=wfts(english).${encodeURIComponent(query)}`;
    const response = await db('dua_skill_catalog', `?select=${CATALOG_LIST_FIELDS}${filters}&order=slug.asc&limit=${limit}&offset=${offset}`, {
      method: 'GET',
      headers: { Prefer: 'count=exact' },
    });
    const totalHeader = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    // PostgREST answers 416 when offset is past the end; that is an empty page, not an error.
    if (response.status === 416) {
      return ok({ skills: [], total: totalHeader ? Number(totalHeader[1]) : 0, limit, offset, categories: CATALOG_CATEGORIES });
    }
    if (!response.ok) return catalogFailure(response.status);
    const rows = await rowsOf(response);
    if (!rows) return noStore('Skill catalog returned an invalid list.', 502);
    const installed = await installedIds(rows.map(row => row.slug).filter(slug => SLUG_REGEX.test(slug)));
    return ok({
      skills: rows.map(row => presentCatalogItem(row, installed.has(row.slug))),
      total: totalHeader ? Number(totalHeader[1]) : offset + rows.length,
      limit,
      offset,
      categories: CATALOG_CATEGORIES,
    });
  }

  // GET /api/skills/catalog/:slug
  if (parts[2] === 'catalog' && parts.length === 4) {
    const slug = parts[3];
    if (!SLUG_REGEX.test(slug)) return noStore('Invalid slug.', 400);
    const response = await db('dua_skill_catalog', `?select=${CATALOG_DETAIL_FIELDS}&slug=eq.${encodeURIComponent(slug)}&limit=1`, { method: 'GET' });
    if (!response.ok) return catalogFailure(response.status);
    const row = (await rowsOf(response))?.[0];
    if (!row) return noStore('That catalog skill was not found.', 404);
    const installed = await installedIds([slug]);
    return ok({
      skill: {
        ...presentCatalogItem(row, installed.has(slug)),
        bodyMd: row.body_md,
        sourceUrl: row.source_url ?? null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
      },
    });
  }

  // POST /api/skills/install { slug }
  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data)) return noStore('Invalid request.', 400);
  const slug = typeof data.slug === 'string' ? data.slug.trim() : '';
  if (!SLUG_REGEX.test(slug)) return noStore('Invalid slug.', 400);
  if (starterMap.has(slug)) return noStore('That slug is a starter skill. Use PUT /api/skills/:id to customize it.', 409);

  const found = await db('dua_skill_catalog', `?select=${CATALOG_DETAIL_FIELDS}&slug=eq.${encodeURIComponent(slug)}&limit=1`, { method: 'GET' });
  if (!found.ok) return catalogFailure(found.status);
  const entry = (await rowsOf(found))?.[0];
  if (!entry) return noStore('That catalog skill was not found.', 404);

  const row = {
    id: slug,
    owner_id: owner.user.id,
    title: String(entry.title).slice(0, AGENT_SKILL_TITLE_MAX).trim() || slug,
    summary: String(entry.description || '').slice(0, 500),
    body: String(entry.body_md || '').slice(0, 50000),
    enabled: true,
    updated_at: new Date().toISOString(),
  };
  const response = await db('dua_agent_skills', '?select=*&on_conflict=id,owner_id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(row),
  });
  if (!response.ok) return upstreamFailure(response.status, 'Skills');
  const stored = (await rowsOf(response))?.[0];
  if (!stored) return noStore('Skills did not confirm the install.', 502);
  return ok({ installed: true, version: entry.version, skill: presentSkill(stored, false) });
}

export const AGENT_CATALOG_CATEGORIES = Object.freeze([
  'productivity', 'engineering', 'design', 'content', 'marketing', 'sales', 'finance', 'research', 'education', 'support', 'life',
]);
const AGENT_CATALOG_LIST_FIELDS = 'slug,name,description,category,mode,version';
const AGENT_CATALOG_DETAIL_FIELDS = 'slug,name,description,category,mode,version,system_prompt,source_url,created_at,updated_at';
const RESERVED_AGENT_SLUGS = new Set(['catalog', 'install', 'generate-prompt']);

function agentCatalogFailure(status) {
  if (status === 404) return noStore('Agent catalog is not set up. Apply the dua_agent_catalog migration.', 503);
  return upstreamFailure(status, 'Agent catalog');
}

const presentAgentCatalogItem = (row, installed) => ({
  slug: row.slug,
  name: row.name,
  description: row.description,
  category: row.category,
  mode: row.mode || 'auto',
  version: row.version,
  installed,
});

/**
 * The caller's own dua_agents row for a catalog entry. Upserted on (id, owner_id): installing again
 * refreshes name, description, mode and prompt to the catalog's current version. Also used by POST /api/teams.
 */
export function catalogAgentRow(entry, ownerId) {
  return {
    id: entry.slug,
    owner_id: ownerId,
    name: String(entry.name).slice(0, 100).trim() || entry.slug,
    description: String(entry.description || '').slice(0, 500),
    mode: MODES.has(entry.mode) ? entry.mode : 'auto',
    system_prompt: String(entry.system_prompt || '').slice(0, 20000),
    is_official: false,
    updated_at: new Date().toISOString(),
  };
}

/** Slugs that can never be installed from the catalog: the official agent and reserved path words. */
export function isReservedAgentSlug(slug) {
  return OFFICIAL_AGENTS.some(agent => agent.id === slug) || RESERVED_AGENT_SLUGS.has(slug);
}

export async function handleAgentCatalog(request, { url, parts, db, rowsOf, ownerFilter, owner }) {
  const installedIds = async slugs => {
    if (!slugs.length) return new Set();
    const response = await db('dua_agents', `?select=id&${ownerFilter}&id=in.(${slugs.map(encodeURIComponent).join(',')})`, { method: 'GET' });
    if (!response.ok) throw upstreamFailure(response.status, 'Agents');
    const rows = await rowsOf(response);
    if (!rows) throw noStore('Agents returned an invalid list.', 502);
    return new Set(rows.map(row => row.id));
  };
  const findEntry = async slug => db('dua_agent_catalog', `?select=${AGENT_CATALOG_DETAIL_FIELDS}&slug=eq.${encodeURIComponent(slug)}&limit=1`, { method: 'GET' });

  // GET /api/agents/catalog?q=&category=&limit=&offset=
  if (parts[2] === 'catalog' && parts.length === 3) {
    const query = sanitizeCatalogQuery(url.searchParams.get('q'));
    const rawCategory = url.searchParams.get('category');
    const category = rawCategory ? rawCategory.trim().toLowerCase() : '';
    if (category && !AGENT_CATALOG_CATEGORIES.includes(category)) return noStore('Invalid category.', 400);
    const requestedLimit = pageNumber(url.searchParams.get('limit'), CATALOG_DEFAULT_LIMIT);
    const offset = pageNumber(url.searchParams.get('offset'), 0);
    if (!Number.isInteger(requestedLimit) || !Number.isInteger(offset) || offset > CATALOG_MAX_OFFSET) {
      return noStore('Invalid limit or offset.', 400);
    }
    const limit = Math.min(Math.max(requestedLimit, 1), CATALOG_MAX_LIMIT);

    let filters = '';
    if (category) filters += `&category=eq.${encodeURIComponent(category)}`;
    if (query) filters += `&search_tsv=wfts(english).${encodeURIComponent(query)}`;
    const response = await db('dua_agent_catalog', `?select=${AGENT_CATALOG_LIST_FIELDS}${filters}&order=slug.asc&limit=${limit}&offset=${offset}`, {
      method: 'GET',
      headers: { Prefer: 'count=exact' },
    });
    const totalHeader = /\/(\d+)$/.exec(response.headers.get('content-range') || '');
    if (response.status === 416) {
      return ok({ agents: [], total: totalHeader ? Number(totalHeader[1]) : 0, limit, offset, categories: AGENT_CATALOG_CATEGORIES });
    }
    if (!response.ok) return agentCatalogFailure(response.status);
    const rows = await rowsOf(response);
    if (!rows) return noStore('Agent catalog returned an invalid list.', 502);
    const installed = await installedIds(rows.map(row => row.slug).filter(slug => SLUG_REGEX.test(slug)));
    return ok({
      agents: rows.map(row => presentAgentCatalogItem(row, installed.has(row.slug))),
      total: totalHeader ? Number(totalHeader[1]) : offset + rows.length,
      limit,
      offset,
      categories: AGENT_CATALOG_CATEGORIES,
    });
  }

  // GET /api/agents/catalog/:slug
  if (parts[2] === 'catalog' && parts.length === 4) {
    const slug = parts[3];
    if (!SLUG_REGEX.test(slug)) return noStore('Invalid slug.', 400);
    const response = await findEntry(slug);
    if (!response.ok) return agentCatalogFailure(response.status);
    const row = (await rowsOf(response))?.[0];
    if (!row) return noStore('That catalog agent was not found.', 404);
    const installed = await installedIds([slug]);
    return ok({
      agent: {
        ...presentAgentCatalogItem(row, installed.has(slug)),
        systemPrompt: row.system_prompt,
        sourceUrl: row.source_url ?? null,
        createdAt: row.created_at || null,
        updatedAt: row.updated_at || null,
      },
    });
  }

  // POST /api/agents/install { slug }
  const { data, response: invalid } = await readBody(request);
  if (invalid) return invalid;
  if (!isObject(data)) return noStore('Invalid request.', 400);
  const slug = typeof data.slug === 'string' ? data.slug.trim() : '';
  if (!SLUG_REGEX.test(slug)) return noStore('Invalid slug.', 400);
  if (isReservedAgentSlug(slug)) {
    return noStore('That slug is reserved and cannot be installed.', 409);
  }

  const found = await findEntry(slug);
  if (!found.ok) return agentCatalogFailure(found.status);
  const entry = (await rowsOf(found))?.[0];
  if (!entry) return noStore('That catalog agent was not found.', 404);

  const row = catalogAgentRow(entry, owner.user.id);
  const response = await db('dua_agents', '?select=*&on_conflict=id,owner_id', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(row),
  });
  if (!response.ok) return upstreamFailure(response.status, 'Agents');
  const stored = (await rowsOf(response))?.[0];
  if (!stored) return noStore('Agents did not confirm the install.', 502);
  return ok({ installed: true, version: entry.version, agent: presentAgent(stored) });
}
