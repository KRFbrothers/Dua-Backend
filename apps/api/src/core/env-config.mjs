// Shared, dependency-free environment variable parsers for apps/api/src/core/.
// Kept as a zero-import leaf module so any core module (including native-search.mjs
// and code-execution.mjs, which are imported by adapters.mjs) can use it without cycles.

const KILL_SWITCH_TRUTHY = Object.freeze(['1', 'true', 'yes', 'on']);
const SECRET_PREFIX = /^(?:sk-|AIza|xai-|sb_secret_|sb_publishable_)/;
const MODEL_ID_WITH_SLASH = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/;
const MODEL_ID_NO_SLASH = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,119}$/;

/** True when an env value is a non-empty string after trimming. */
export const hasEnvKey = value => typeof value === 'string' && Boolean(value.trim());

/** Strict '0'/'1' boolean flags (whitespace-trimmed). */
export const isStrictOff = value => String(value ?? '').trim() === '0';
export const isStrictOn = value => String(value ?? '').trim() === '1';

/** Flexible '0'/'false' and '1'/'true' boolean flags (whitespace-trimmed, case-insensitive). */
export const isBoolOff = value => ['0', 'false'].includes(String(value ?? '').trim().toLowerCase());
export const isBoolOn = value => ['1', 'true'].includes(String(value ?? '').trim().toLowerCase());

/** Kill-switch truthy check matching packages/contracts/KILL_SWITCHES.md (`['1', 'true', 'yes', 'on']`). */
export const isKillSwitchOn = value => KILL_SWITCH_TRUTHY.includes(String(value ?? '').trim().toLowerCase());

/**
 * Validates and trims a configured model ID, rejecting secret-like prefixes and invalid characters.
 * Pass `{ allowSlash: false }` when callers prepend `'models/' + model` (e.g. voice-live.mjs).
 */
export function parseModelId(value, fallback = null, { allowSlash = true } = {}) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  const pattern = allowSlash ? MODEL_ID_WITH_SLASH : MODEL_ID_NO_SLASH;
  return pattern.test(trimmed) && !SECRET_PREFIX.test(trimmed) ? trimmed : fallback;
}
