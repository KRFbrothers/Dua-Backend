// Agents and Skills compatibility facade: dispatches /api/agents/* and /api/skills/*
// to focused domain sub-handlers and re-exports every existing public symbol unchanged.
import { initOwnerSupabase } from './supabase-handler.mjs';
import { getStarterSkills, noStore } from './agent-shared.mjs';
import { handleAgentCatalog, handleSkillCatalog } from './agent-catalogs.mjs';
import { handleGeneratePrompt, handleGenerateSkill } from './agent-generators.mjs';
import { handleAgentRoutes } from './agent-routes.mjs';
import { handleAgentInstructionsRoutes } from './agent-instructions-routes.mjs';
import { handleAgentTriggersRoutes } from './agent-triggers-routes.mjs';
import { handleSkillRoutes } from './skill-routes.mjs';

export {
  SLUG_REGEX,
  UUID_REGEX,
  TRIGGER_TYPES,
  TRIGGERS_OWNER_ONLY_ERROR,
  DUA_AI_INSTRUCTIONS_OWNER_ONLY_ERROR,
  OFFICIAL_AGENT_ID,
  OFFICIAL_AGENT_NAME,
  duaAiOwnerId,
  isDuaAiOwner,
  OFFICIAL_AGENTS,
  getStarterSkills,
  AGENT_KINDS,
  AGENT_AVATAR_MAX_CHARS,
  parseAgentAvatar,
  TEAM_AGENT_EDIT_ERROR,
  loadTeamAgents,
  isTeamAgentId,
  presentInstruction,
  presentTrigger,
} from './agent-shared.mjs';

export {
  CATALOG_CATEGORIES,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_MAX_LIMIT,
  sanitizeCatalogQuery,
  AGENT_CATALOG_CATEGORIES,
  catalogAgentRow,
  isReservedAgentSlug,
} from './agent-catalogs.mjs';

export async function handleAgentsSkills(request, { env = process.env, fetcher = fetch } = {}) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api' || !['agents', 'skills'].includes(parts[1])) {
    return noStore('Not found.', 404);
  }

  const resource = parts[1]; // 'agents' | 'skills'
  const sub = parts[2] || '';

  // Catalog routes: /api/skills/catalog, /api/skills/catalog/:slug, /api/skills/install, and the same under /api/agents.
  const catalogRoute = sub === 'catalog' && (parts.length === 3 || parts.length === 4);
  const installRoute = sub === 'install' && parts.length === 3;

  if (resource === 'skills' && parts.length > 3 && !catalogRoute) {
    return noStore('Not found.', 404);
  }
  if (resource === 'agents' && parts.length > 6) {
    return noStore('Not found.', 404);
  }

  // AI generator endpoints in Node
  if (resource === 'agents' && sub === 'generate-prompt') {
    if (request.method !== 'POST') return noStore('Method not allowed.', 405);
    return handleGeneratePrompt(request, { env, fetcher });
  }
  if (resource === 'skills' && sub === 'generate') {
    if (request.method !== 'POST') return noStore('Method not allowed.', 405);
    return handleGenerateSkill(request, { env, fetcher });
  }

  let allowedMethods;
  if (catalogRoute) {
    allowedMethods = ['GET'];
  } else if (installRoute) {
    allowedMethods = ['POST'];
  } else if (parts.length === 2) {
    allowedMethods = ['GET', 'POST'];
  } else if (parts.length === 3) {
    allowedMethods = ['GET', 'PUT', 'DELETE'];
  } else if (parts.length === 4) {
    if (resource !== 'agents' || !['instructions', 'triggers'].includes(parts[3])) {
      return noStore('Not found.', 404);
    }
    allowedMethods = ['GET', 'POST'];
  } else if (parts.length === 5) {
    if (resource !== 'agents' || !['instructions', 'triggers'].includes(parts[3])) {
      return noStore('Not found.', 404);
    }
    allowedMethods = ['GET', 'PUT', 'DELETE'];
  } else if (parts.length === 6) {
    if (resource !== 'agents' || parts[3] !== 'triggers' || parts[5] !== 'run') {
      return noStore('Not found.', 404);
    }
    allowedMethods = ['POST'];
  }
  if (!allowedMethods || !allowedMethods.includes(request.method)) return noStore('Method not allowed.', 405);

  const ctx = await initOwnerSupabase(request, {
    env,
    fetcher,
    feature: resource === 'agents' ? 'Agents' : 'Skills',
  });
  if (ctx.response) return ctx.response;
  const { owner, db, ownerFilter, rowsOf } = ctx;

  try {
    if (resource === 'agents') {
      if (catalogRoute || installRoute) {
        return await handleAgentCatalog(request, { url, parts, db, rowsOf, ownerFilter, owner });
      }
      if (parts.length >= 4 && parts[3] === 'instructions') {
        return await handleAgentInstructionsRoutes(request, { url, parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher });
      }
      if (parts.length >= 4 && parts[3] === 'triggers') {
        return await handleAgentTriggersRoutes(request, { url, parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher });
      }
      return await handleAgentRoutes(request, { url, parts, sub, db, rowsOf, ownerFilter, owner, env, fetcher });
    }

    if (resource === 'skills') {
      const starters = getStarterSkills();
      const starterMap = new Map(starters.map(s => [s.id, s]));
      if (catalogRoute || installRoute) {
        return await handleSkillCatalog(request, { url, parts, db, rowsOf, ownerFilter, owner, starterMap });
      }
      return await handleSkillRoutes(request, { url, parts, sub, db, rowsOf, ownerFilter, owner, starters, starterMap });
    }

    return noStore('Not found.', 404);
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore('Operation temporarily unavailable. Retry.', 502);
  }
}
