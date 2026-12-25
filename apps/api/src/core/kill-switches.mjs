/**
 * API implementation of packages/contracts/KILL_SWITCHES.md (authoritative).
 * DUA_DISABLE_AGENT and DUA_DISABLE_IMAGINE are shared with the engine.
 * DUA_DISABLE_VOICE is API-only; device voice keeps working.
 * DUA_DISABLE_MENTIONS is API-only and disables mention parsing only for the exact value '1'.
 * DUA_DISABLE_QUERY_REWRITE is API-only and disables multi-turn Brave query rewriting only for the exact value '1'.
 * DUA_DISABLE_CHANNEL_RULES is shared: the API worker leaves channel rules out of a scheduled run.
 * DUA_DISABLE_MCP, DUA_ENABLE_LEGACY_LOOP, DUA_ENABLE_SKILL_ROUTER_SHADOW,
 * DUA_DISABLE_REPLY_SUGGESTIONS, DUA_DISABLE_COMPUTER_READS, DUA_DISABLE_AUTO_AGENT, DUA_ENABLE_CHAT_SUMMARY,
 * DUA_ENABLE_BQ_TRACES and DUA_ENABLE_BQ_TRACE_TEXT are engine-only;
 * the API does not read them.
 * DUA_MAINTENANCE pauses selected AI routes; DUA_MAINTENANCE_MESSAGE is optional.
 * All switches default off. Each service reads its own Cloud Run environment;
 * matching names do not synchronize configuration. Published in /api/config as `switches`.
 */
import { isKillSwitchOn } from './env-config.mjs';

export const DEFAULT_MAINTENANCE_MESSAGE = 'Dua is taking a short break for maintenance. Please check back soon.';
export const PAUSED = {
  agent: 'Agent mode is paused right now. Normal chat still works; try Agent again later.',
  imagine: 'Imagine is paused right now. Please try again later.',
  voice: 'AI voices and live voice are paused right now. Device voice still works.',
};

export function maintenanceMessage(env = {}) {
  const text = String(env.DUA_MAINTENANCE_MESSAGE ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
  return text || DEFAULT_MAINTENANCE_MESSAGE;
}

export function mentionsDisabled(env = {}) {
  return env.DUA_DISABLE_MENTIONS === '1';
}

export function queryRewriteDisabled(env = {}) {
  return env.DUA_DISABLE_QUERY_REWRITE === '1';
}

export function killSwitches(env = {}) {
  const maintenance = isKillSwitchOn(env.DUA_MAINTENANCE);
  return {
    agent: isKillSwitchOn(env.DUA_DISABLE_AGENT),
    imagine: isKillSwitchOn(env.DUA_DISABLE_IMAGINE),
    voice: isKillSwitchOn(env.DUA_DISABLE_VOICE),
    channelRules: isKillSwitchOn(env.DUA_DISABLE_CHANNEL_RULES),
    maintenance: { enabled: maintenance, ...(maintenance ? { message: maintenanceMessage(env) } : {}) },
  };
}

/** Routes that stop during maintenance. Account, cloud sync, files and config keep working so data stays reachable. */
const MAINTENANCE_PATHS = /^\/api\/(chat|web\/chat|agent\/chat|search|connectors\/github|build\/pr|tasks|tasks\/.*|imagine\/.*|voice\/.*|channels\/.*|memories\/reorganize|agents\/generate-prompt|skills\/generate|artifacts\/[^/]+\/revise|brief\/retry|files\/index)$/;

/** A 503 for a request blocked by a switch, or null. */
export function switchResponse(path, env = {}) {
  const switches = killSwitches(env);
  const refuse = (error, extra = {}) => Response.json({ error, ...extra }, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  if (switches.maintenance.enabled && MAINTENANCE_PATHS.test(path)) return refuse(switches.maintenance.message, { maintenance: true });
  if (switches.agent && (path === '/api/tasks' || path.startsWith('/api/tasks/') || path.startsWith('/api/channels/') || path === '/api/files/index')) return refuse(PAUSED.agent, { paused: 'agent' });
  if (switches.imagine && path.startsWith('/api/imagine/')) return refuse(PAUSED.imagine, { paused: 'imagine' });
  if (switches.voice && path.startsWith('/api/voice/')) return refuse(PAUSED.voice, { paused: 'voice' });
  return null;
}
