// Artifacts and Memory compatibility facade: dispatches /api/artifacts/* and /api/memories/*
// behind initOwnerSupabase + isAiOwner entry gates and re-exports every domain helper unchanged.
import { isAiOwner } from './account.mjs';
import { initOwnerSupabase } from './supabase-handler.mjs';
import { ID, noStore } from './memory-safety.mjs';
import { handleArtifactsRoute } from './artifacts-routes.mjs';
import { handleMemoriesRoute } from './memories-routes.mjs';

export {
  SCOPE_REGEX,
  UUID_REGEX,
  MEMORY_BODY_MAX,
  MEMORY_TAGS_MAX,
  MEMORY_TOPIC_MAX,
  SPACE_PAGE_DEFAULT,
  SPACE_PAGE_MAX,
  normalizeMemoryFact,
  isForgottenFactMatch,
  encodeCursor,
  decodeCursor,
  isUnsafeMemory,
  memoryTags,
  memoryTopic,
} from './memory-safety.mjs';

export {
  prepareWebsiteHtml,
  WEBSITE_HTML_MAX_BYTES,
} from './artifact-website.mjs';

export {
  rankMemoryGraph,
  loadPrivacySafeMemories,
  formatMemories,
  triggerMemoryAutoExtraction,
} from './memory-graph.mjs';

export { presentMemory } from './memories-routes.mjs';

const RESOURCE_META = {
  artifacts: { table: 'dua_artifacts', feature: 'Artifacts', subActions: ['versions', 'revise', 'edit', 'restore', 'file'] },
  memories: { table: 'dua_memories', feature: 'Memory', subActions: ['versions', 'restore', 'read', 'forget'] },
};

/**
 * Handles /api/artifacts/* and /api/memories/* with owner-only authorization at entry.
 */
export async function handleArtifactsMemories(request, { env = process.env, fetcher = fetch } = {}) {
  const parts = new URL(request.url).pathname.split('/').filter(Boolean);
  const resource = RESOURCE_META[parts[1]];
  if (parts[0] !== 'api' || !resource || parts.length > 4) return noStore('Not found.', 404);
  const id = parts[2] || '';
  const action = parts[3] || '';
  if (parts.length >= 3 && !ID.test(id)) return noStore('Not found.', 404);
  if (parts.length === 4 && !resource.subActions.includes(action)) return noStore('Not found.', 404);

  // GET /api/memories/topics, POST /api/memories/read-all, and POST /api/memories/forget-all are matched before /:id.
  const topicsRoute = parts.length === 3 && parts[1] === 'memories' && id === 'topics' && request.method === 'GET';
  const readAllRoute = parts.length === 3 && parts[1] === 'memories' && id === 'read-all' && request.method === 'POST';
  const forgetAllRoute = parts.length === 3 && parts[1] === 'memories' && id === 'forget-all' && request.method === 'POST';

  const allowed = parts.length === 2 ? (parts[1] === 'memories' ? ['GET', 'POST', 'DELETE'] : ['GET', 'POST']) :
    topicsRoute ? ['GET'] :
    readAllRoute || forgetAllRoute ? ['POST'] :
    parts.length === 3 ? (parts[1] === 'artifacts' ? ['DELETE', 'GET', 'PATCH', 'PUT'] : ['DELETE', 'GET', 'PUT']) :
    (action === 'versions' || action === 'file' ? ['GET'] : ['POST']);
  if (!allowed.includes(request.method)) return noStore('Method not allowed.', 405);

  const ctx = await initOwnerSupabase(request, {
    env,
    fetcher,
    feature: resource.feature,
    // Space Phase 1: owner-only, the same check as ai_access (isAiOwner, DUA_AI_OWNER_USER_ID when set).
    afterOwner: owner => (!isAiOwner(owner.user, env) ? noStore(`${resource.feature} is only for the owner account.`, 403) : null),
  });
  if (ctx.response) return ctx.response;
  const { owner, base, headers, ownerFilter } = ctx;
  const db = (path, init = {}) => ctx.db(resource.table, path, init);

  try {
    if (parts[1] === 'artifacts') {
      return await handleArtifactsRoute(request, { parts, id, action, base, headers, db, owner, ownerFilter, env, fetcher });
    }
    return await handleMemoriesRoute(request, {
      parts, id, action, topicsRoute, readAllRoute, forgetAllRoute, base, headers, db, owner, ownerFilter, fetcher,
    });
  } catch (error) {
    if (error instanceof Response) return error;
    return noStore(`${resource.feature} is temporarily unavailable. Retry.`, 502);
  }
}
