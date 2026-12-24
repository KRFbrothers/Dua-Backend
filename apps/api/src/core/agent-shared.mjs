// Shared constants, owner checks, presenters, team-agent lookup, and HTTP helpers
// for /api/agents and /api/skills.
import { readFileSync } from 'node:fs';
import { createUpstreamFailure, isPlainObject, readJsonBody } from './supabase-handler.mjs';
import { memberStore, storeCall } from './members.mjs';

export const noStore = (error, status) => Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } });
export const ok = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const TRIGGER_TYPES = new Set(['schedule', 'webhook', 'missed_summary']);
export const TRIGGERS_OWNER_ONLY_ERROR = 'Only the Dua AI owner can use agent triggers.';
export const DUA_AI_INSTRUCTIONS_OWNER_ONLY_ERROR = 'Only the Dua AI owner can change Dua AI instructions.';
export const TEAM_AGENT_EDIT_ERROR = 'Only the owner can change a team agent.';
export const MAX_BODY = 64 * 1024;
export const LIST_DEFAULT_LIMIT = 100;
export const LIST_LIMIT = 200;
export const AGENT_COLUMNS = 'id,name,description,mode,system_prompt,model,pinned,is_official,kind,avatar,created_at,updated_at';
export const AGENT_SUMMARY_COLUMNS = 'id,name,description,mode,model,pinned,is_official,kind,avatar,created_at,updated_at';
export const TEAM_AGENT_COLUMNS = 'id,owner_id,name,mode,system_prompt,kind';
export const SKILL_COLUMNS = 'id,agent_id,title,summary,body,enabled,created_at,updated_at';
export const SKILL_SUMMARY_COLUMNS = 'id,agent_id,title,summary,enabled,created_at,updated_at';
export const INSTRUCTION_COLUMNS = 'id,agent_id,instruction,is_active,created_at';
export const TRIGGER_COLUMNS = 'id,agent_id,conversation_id,trigger_type,cron_expr,prompt,enabled,last_run_at,created_at';

export function pageNumber(raw, fallback) {
  if (raw === null || raw === '') return fallback;
  return /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
}

export function parseListLimit(raw, { defaultLimit = LIST_DEFAULT_LIMIT, maxLimit = LIST_LIMIT } = {}) {
  const requested = pageNumber(raw, defaultLimit);
  if (!Number.isInteger(requested) || requested < 1) return { error: 'Invalid limit.' };
  return { value: Math.min(requested, maxLimit) };
}

export function parseSummaryFields(raw) {
  if (raw === null || raw === '') return { summary: false };
  if (raw === 'summary') return { summary: true };
  return { error: 'Invalid fields.' };
}
export const MODES = new Set(['auto', 'agent', 'reasoning', 'build']);
export const AGENT_KINDS = new Set(['personal', 'team']);

/** The single official agent. Every default agent id in the API comes from here. */
export const OFFICIAL_AGENT_ID = 'dua-ai';
export const OFFICIAL_AGENT_NAME = 'Dua AI';

/** The Dua AI owner's user id from DUA_AI_OWNER_USER_ID, or null when unset or not a UUID (fail closed). */
export function duaAiOwnerId(env = process.env) {
  const value = String(env?.DUA_AI_OWNER_USER_ID || '').trim();
  return UUID_REGEX.test(value) ? value.toLowerCase() : null;
}

/** True only when DUA_AI_OWNER_USER_ID is set and equals userId. */
export function isDuaAiOwner(userId, env = process.env) {
  const ownerId = duaAiOwnerId(env);
  return !!ownerId && String(userId || '').toLowerCase() === ownerId;
}

export const OFFICIAL_AGENTS = Object.freeze([
  {
    id: OFFICIAL_AGENT_ID,
    name: OFFICIAL_AGENT_NAME,
    description: 'Fast everyday chat, tools, skills, and multi-step execution.',
    mode: 'agent',
    systemPrompt: '',
    model: null,
    avatar: null,
    pinned: true,
    isOfficial: true,
  },
]);

let STARTER_SKILLS = null;
export function getStarterSkills() {
  if (!STARTER_SKILLS) {
    for (const relative of [
      './dua_agent_prompts.json',
      '../../../ai-engine/dua_engine/agent/dua_agent_prompts.json',
      '../../ai-engine/dua_engine/agent/dua_agent_prompts.json',
    ]) {
      try {
        const url = new URL(relative, import.meta.url);
        const parsed = JSON.parse(readFileSync(url, 'utf8'));
        if (Array.isArray(parsed?.skills) && parsed.skills.length > 0) {
          STARTER_SKILLS = parsed.skills;
          break;
        }
      } catch {}
    }
    if (!STARTER_SKILLS) STARTER_SKILLS = [];
  }
  return STARTER_SKILLS;
}

export const presentAgent = (row, { summary = false } = {}) => ({
  id: row.id,
  name: row.name,
  description: row.description || '',
  mode: row.mode || 'auto',
  ...(summary ? {} : { systemPrompt: row.system_prompt || '' }),
  model: row.model ?? null,
  pinned: row.pinned === true,
  isOfficial: row.is_official === true,
  kind: row.kind === 'team' ? 'team' : 'personal',
  avatar: row.avatar || null,
  editable: true,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export const AGENT_AVATAR_MAX_CHARS = 30000;
const AVATAR_LOOK_REGEX = /^look:[a-z0-9_-]{1,24}(?:\.[a-z0-9_-]{1,24}){0,7}$/;
const AVATAR_SHAPE_REGEX = /^shape:[A-Za-z0-9_-]{1,24}\.[A-Za-z0-9_-]{1,24}$/;
const AVATAR_IMAGE_REGEX = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function parseAgentAvatar(raw) {
  if (raw === null || raw === '') return { value: null };
  if (typeof raw !== 'string' || raw.length > AGENT_AVATAR_MAX_CHARS) return { error: 'Invalid avatar.' };
  if (!AVATAR_LOOK_REGEX.test(raw) && !AVATAR_SHAPE_REGEX.test(raw) && !AVATAR_IMAGE_REGEX.test(raw)) return { error: 'Invalid avatar.' };
  return { value: raw };
}

/**
 * The Dua AI owner's team agents, read with the service role. Only rows with kind = 'team' AND
 * owner_id = DUA_AI_OWNER_USER_ID, so nobody else's agent is ever shared. [] when the owner id,
 * the service key or the `kind` column (before 202612170001) is missing, or on any failure.
 */
export async function loadTeamAgents({ env = process.env, fetcher = fetch, signal = null, id = null } = {}) {
  const aiOwnerId = duaAiOwnerId(env);
  if (!aiOwnerId) return [];
  const store = memberStore({ url: env.SUPABASE_URL, serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY, fetcher });
  if (!store) {
    console.warn('[dua-agents] team agents unavailable: SUPABASE_SERVICE_ROLE_KEY is not set.');
    return [];
  }
  if (id !== null && !SLUG_REGEX.test(String(id))) return [];
  const idFilter = id !== null ? `&id=eq.${encodeURIComponent(id)}` : '';
  try {
    const { response, data } = await storeCall(store,
      `/rest/v1/dua_agents?select=${TEAM_AGENT_COLUMNS}&owner_id=eq.${aiOwnerId}&kind=eq.team&is_official=eq.false${idFilter}&order=pinned.desc,updated_at.desc,id.asc&limit=${LIST_LIMIT}`,
      { fetcher, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
    if (!response.ok || !Array.isArray(data)) {
      console.warn(`[dua-agents] team agents unavailable (HTTP ${response.status}).`);
      return [];
    }
    return data.filter(row => row && row.kind === 'team' && String(row.owner_id).toLowerCase() === aiOwnerId);
  } catch (error) {
    console.warn(`[dua-agents] team agents unavailable (${error?.name || 'error'}).`);
    return [];
  }
}

/** True when `id` names one of the Dua AI owner's team agents. */
export async function isTeamAgentId(id, { env = process.env, fetcher = fetch, signal = null } = {}) {
  return (await loadTeamAgents({ env, fetcher, signal, id })).length > 0;
}

export const presentSkill = (row, isStarter = false, { summary = false } = {}) => ({
  id: row.id,
  agentId: row.agent_id || OFFICIAL_AGENT_ID,
  title: row.title,
  summary: row.summary || '',
  ...(summary ? {} : { body: row.body || '' }),
  enabled: row.enabled !== false,
  isStarter,
  createdAt: row.created_at || null,
  updatedAt: row.updated_at || null,
});

export const presentInstruction = row => ({
  id: row.id,
  agentId: row.agent_id,
  instruction: row.instruction,
  isActive: row.is_active !== false,
  createdAt: row.created_at,
});

export const presentTrigger = row => ({
  id: row.id,
  agentId: row.agent_id,
  conversationId: row.conversation_id || null,
  triggerType: row.trigger_type,
  cronExpr: row.cron_expr || null,
  prompt: row.prompt,
  enabled: row.enabled !== false,
  lastRunAt: row.last_run_at || null,
  createdAt: row.created_at,
});

export const upstreamFailure = createUpstreamFailure({
  defaultFeature: 'Agents and skills',
  conflict: 'That id is already used.',
  notFound: feature => `${feature} storage is not set up. Apply the dua-agents-skills migration.`,
});

export const readBody = request => readJsonBody(request, MAX_BODY);

export const isObject = isPlainObject;

/** Verifies a non-official agent belongs to the caller, returning a 403/404 Response when denied. */
export async function verifyOwnedAgent(agentId, { db, rowsOf, ownerFilter, env, fetcher, signal }) {
  const chk = await db('dua_agents', `?select=id&id=eq.${encodeURIComponent(agentId)}&${ownerFilter}&limit=1`, { method: 'GET' });
  if (!chk.ok) return upstreamFailure(chk.status, 'Agents');
  const found = await rowsOf(chk);
  if (!found || !found.length) {
    if (await isTeamAgentId(agentId, { env, fetcher, signal })) return noStore(TEAM_AGENT_EDIT_ERROR, 403);
    return noStore('That agent was not found.', 404);
  }
  return null;
}
