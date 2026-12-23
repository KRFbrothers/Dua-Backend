import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { executionConfig, WorkflowError } from './workflow-execution.mjs';
import { resolveOwner, storageConfig } from './storage.mjs';
import { readJsonLimited } from './limited-json.mjs';

const METADATA_TOKEN = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
const METADATA_PROJECT = 'http://metadata.google.internal/computeMetadata/v1/project/project-id';
const SM_ROOT = 'https://secretmanager.googleapis.com/v1';
const REVOKED = '{"state":"reauthorize"}';
export const REFRESH_BUFFER_MS = 360_000;
export const DEFAULT_SESSION_CACHE_TTL_SECONDS = 120;
export const MAX_SESSION_CACHE_TTL_SECONDS = 300;
const DEFAULT_METADATA_TOKEN_TTL_MS = 60_000;
const MAX_METADATA_TOKEN_TTL_MS = 300_000;
const METADATA_PROJECT_TTL_MS = 3_600_000;

export function sessionCacheTtlMs(env = process.env) {
  const raw = env?.DUA_WORKFLOW_SESSION_CACHE_TTL_SECONDS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return DEFAULT_SESSION_CACHE_TTL_SECONDS * 1000;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_SESSION_CACHE_TTL_SECONDS * 1000;
  const clamped = Math.min(Math.max(0, Math.trunc(parsed)), MAX_SESSION_CACHE_TTL_SECONDS);
  return clamped * 1000;
}

export function identityConfig(env) {
  executionConfig(env);
  const owner = String(env.DUA_WORKFLOW_OWNER_ID || '');
  const key = Buffer.from(env.DUA_WORKFLOW_CREDENTIAL_KEY || '', 'base64');
  if (env.DUA_WORKFLOW_OWNER_TOKEN_FILE) throw new WorkflowError('Legacy access-token files are unsupported. Provision a refreshable dedicated worker session.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner) || key.length !== 32 || !env.DUA_ALLOWED_EMAIL || !authConfig(env).enabled)
    throw new WorkflowError('Worker identity requires its owner ID, public Auth configuration and a 32-byte credential encryption key.');
  sessionSecretConfig(env);
  return { owner, key };
}
const authConfig = env => storageConfig({ ...env, DUA_FILES: '1', DUA_FILES_BUCKET: 'dua-files' });

export function sessionSecretConfig(env) {
  const project = String(env.GOOGLE_CLOUD_PROJECT || env.PROJECT_ID || env.GCLOUD_PROJECT || '').trim();
  const secret = String(env.DUA_WORKFLOW_OWNER_SESSION_SECRET || 'DUA_WORKFLOW_OWNER_SESSION').trim();
  if (project && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new WorkflowError('Worker session secret project is invalid.');
  if (!/^[A-Za-z0-9_-]{1,255}$/.test(secret)) throw new WorkflowError('Worker session secret name is invalid.');
  return { project, secret };
}

export function sealSession(session, env) {
  const { owner, key } = identityConfig(env), iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${executionConfig(env).base}:${owner}`));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(session), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

export function openSession(ciphertext, env) {
  try {
    const { owner, key } = identityConfig(env), bytes = Buffer.from(ciphertext, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(`${executionConfig(env).base}:${owner}`)); cipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8'));
  } catch { throw new WorkflowError('Worker credential cannot be decrypted. Restore its key or provision a new dedicated owner session.'); }
}

const validToken = t => typeof t === 'string' && /^[A-Za-z0-9._-]{1,10000}$/.test(t);
function normalizeSession(data, nowMs = Date.now()) {
  // Expiry is a refresh hint, never proof of identity; Auth verifies every use.
  let claims;
  try { claims = JSON.parse(Buffer.from(data.access_token.split('.')[1], 'base64url')); } catch {}
  if (!validToken(data?.access_token) || !validToken(data?.refresh_token) || !Number.isSafeInteger(claims?.exp) || claims.exp * 1000 < nowMs + REFRESH_BUFFER_MS)
    throw new WorkflowError('Owner session is invalid or too short for a complete workflow step.');
  return { access_token: data.access_token, refresh_token: data.refresh_token, expires_at: claims.exp };
}

function ownerRequest(accessToken, signal) {
  return new Request('https://workflow.internal/api/chat', { signal, headers: { authorization: `Bearer ${accessToken}`, 'x-dua-native': '1' } });
}

async function verifiedOwner(session, env, fetcher, signal) {
  const request = ownerRequest(session.access_token, signal);
  const owner = await resolveOwner(request, { env, fetcher, feature: 'workflow worker', bypassCache: true });
  if (owner.user.id !== identityConfig(env).owner) throw new WorkflowError('Worker session does not belong to its configured owner.', 403);
  return { ...owner, request };
}

async function refreshSession(refreshToken, env, fetcher, signal, nowMs = Date.now()) {
  const { url, key } = authConfig(env);
  const response = await fetcher(`${url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST', redirect: 'error', headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }), signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new WorkflowError('Worker session refresh was refused or unconfirmed. Provision a dedicated owner session again.');
  const data = await readJsonLimited(response, 65536);
  if (!data?.user?.email_confirmed_at || data.user.is_anonymous === true) throw new WorkflowError('Worker needs a confirmed owner session.');
  return normalizeSession(data, nowMs);
}

async function smCall(env, fetcher, signal, path, { method = 'GET', body, metadataCache, now = () => Date.now() } = {}) {
  const { project, secret } = sessionSecretConfig(env);
  let resolved = project;
  if (!resolved) {
    if (metadataCache?.project && now() < metadataCache.project.expiresAtMs) {
      resolved = metadataCache.project.value;
    } else {
      resolved = await metadataText(fetcher, signal, METADATA_PROJECT);
      if (/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(resolved) && metadataCache) {
        metadataCache.project = { value: resolved, expiresAtMs: now() + METADATA_PROJECT_TTL_MS };
      }
    }
  }
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(resolved)) throw new WorkflowError('Worker session secret project is invalid.');
  let accessToken = '';
  if (metadataCache?.token && now() < metadataCache.token.expiresAtMs) {
    accessToken = metadataCache.token.value;
  } else {
    const access = await metadataJson(fetcher, signal, METADATA_TOKEN);
    if (typeof access?.access_token !== 'string' || !access.access_token) throw new WorkflowError('Worker could not obtain a Secret Manager access token.');
    accessToken = access.access_token;
    if (metadataCache) {
      const expiresIn = Number(access.expires_in);
      const tokenTtlMs = Number.isFinite(expiresIn) && expiresIn > 0
        ? Math.min(Math.max(0, (expiresIn - 60) * 1000), MAX_METADATA_TOKEN_TTL_MS)
        : DEFAULT_METADATA_TOKEN_TTL_MS;
      if (tokenTtlMs > 0) metadataCache.token = { value: accessToken, expiresAtMs: now() + tokenTtlMs };
    }
  }
  const response = await fetcher(`${SM_ROOT}/projects/${resolved}/secrets/${secret}${path}`, {
    method, redirect: 'error',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  if ((response.status === 401 || response.status === 403) && metadataCache) {
    metadataCache.token = null;
  }
  const data = await readJsonLimited(response, 65536).catch(() => null);
  return { ok: response.ok, status: response.status, data };
}

async function metadataJson(fetcher, signal, url) {
  const response = await fetcher(url, {
    redirect: 'error', headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new WorkflowError('Worker metadata token is unavailable.');
  return readJsonLimited(response, 65536);
}

async function metadataText(fetcher, signal, url) {
  const response = await fetcher(url, {
    redirect: 'error', headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
  });
  if (!response.ok) throw new WorkflowError('Worker session secret project is invalid.');
  const text = await response.text();
  return String(text || '').trim();
}

async function readOwnerSession(env, fetcher, signal, cacheOpts) {
  const result = await smCall(env, fetcher, signal, '/versions/latest:access', cacheOpts);
  if (result.status === 404 || result.status === 403) throw new WorkflowError('Worker owner authorization is missing, revoked or its last rotation was interrupted. Reauthorize it.');
  if (!result.ok || typeof result.data?.payload?.data !== 'string') throw new WorkflowError('Worker session secret is unavailable.');
  let payload;
  try { payload = Buffer.from(result.data.payload.data, 'base64').toString('utf8'); } catch { payload = ''; }
  if (!payload || payload === REVOKED) throw new WorkflowError('Worker owner authorization is missing, revoked or its last rotation was interrupted. Reauthorize it.');
  return payload;
}

async function writeOwnerSession(env, fetcher, signal, ciphertext, cacheOpts) {
  const result = await smCall(env, fetcher, signal, ':addVersion', {
    ...cacheOpts,
    method: 'POST', body: { payload: { data: Buffer.from(ciphertext, 'utf8').toString('base64') } },
  });
  if (!result.ok) throw new WorkflowError('Worker credential rotation was not confirmed. Reauthorize if identity state requires it.');
}

export function createWorkflowIdentity({ env = process.env, fetcher = fetch, now = () => Date.now() } = {}) {
  identityConfig(env);
  const ttlMs = sessionCacheTtlMs(env);
  const metadataCache = { project: null, token: null };
  const cacheOpts = { metadataCache, now };
  let cachedOwner = null;
  const invalidate = () => { cachedOwner = null; };
  return {
    invalidate,
    async getOwner(_env, _fetcher, signal) {
      const currentNow = now();
      if (ttlMs > 0 && cachedOwner && currentNow < cachedOwner.cachedUntilMs && cachedOwner.sessionExpiresAtMs >= currentNow + REFRESH_BUFFER_MS) {
        return { ...cachedOwner.owner, request: ownerRequest(cachedOwner.owner.token, signal) };
      }
      let session;
      try {
        const ciphertext = await readOwnerSession(env, fetcher, signal, cacheOpts);
        session = openSession(ciphertext, env);
      } catch (error) {
        invalidate();
        throw error;
      }
      if (session.expires_at * 1000 < now() + REFRESH_BUFFER_MS) {
        invalidate();
        try {
          session = await refreshSession(session.refresh_token, env, fetcher, signal, now());
          await verifiedOwner(session, env, fetcher, signal);
          // Persist the rotated refresh token BEFORE exposing the access token.
          await writeOwnerSession(env, fetcher, signal, sealSession(session, env), cacheOpts);
        } catch (error) {
          invalidate();
          if (error instanceof WorkflowError && /rotation was not confirmed|Reauthorize if identity/.test(error.message)) throw error;
          throw new WorkflowError('Worker credential rotation was not confirmed. Reauthorize if identity state requires it.');
        }
      }
      try {
        const owner = await verifiedOwner(session, env, fetcher, signal);
        if (ttlMs > 0) {
          const verifiedAt = now();
          const sessionExpiresAtMs = session.expires_at * 1000;
          const cachedUntilMs = Math.min(verifiedAt + ttlMs, sessionExpiresAtMs - REFRESH_BUFFER_MS);
          if (cachedUntilMs > verifiedAt) {
            const { request: _request, ...ownerData } = owner;
            cachedOwner = { owner: ownerData, sessionExpiresAtMs, cachedUntilMs };
          } else {
            invalidate();
          }
        }
        return owner;
      } catch {
        invalidate();
        throw new WorkflowError('Worker owner verification failed. Check session revocation or Auth availability.');
      }
    },
    async provision(refreshToken, signal) {
      invalidate();
      if (!validToken(refreshToken)) throw new WorkflowError('A dedicated owner refresh token is required for provisioning.');
      const session = await refreshSession(refreshToken, env, fetcher, signal, now());
      await verifiedOwner(session, env, fetcher, signal);
      await writeOwnerSession(env, fetcher, signal, sealSession(session, env), cacheOpts);
    },
    async revoke(signal) {
      invalidate();
      let session = null;
      try { session = openSession(await readOwnerSession(env, fetcher, signal, cacheOpts), env); } catch { /* already missing or unreadable */ }
      await writeOwnerSession(env, fetcher, signal, REVOKED, cacheOpts);
      if (!session) return false;
      const { url, key } = authConfig(env);
      const result = await fetcher(`${url}/auth/v1/logout?scope=local`, {
        method: 'POST', redirect: 'error', headers: { apikey: key, Authorization: `Bearer ${session.access_token}`, 'Content-Type': 'application/json' },
        body: '{}', signal: AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(15000)]),
      });
      if (!result.ok) throw new WorkflowError('Worker credential is disabled locally; Auth session revocation is unconfirmed. Revoke that dedicated session through Auth administration.');
      return true;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!['provision', 'revoke'].includes(process.argv[2])) throw new WorkflowError('Use an operator identity command.');
    const refresh = process.env.DUA_WORKFLOW_BOOTSTRAP_REFRESH_TOKEN;
    delete process.env.DUA_WORKFLOW_BOOTSTRAP_REFRESH_TOKEN;
    const identity = createWorkflowIdentity();
    if (process.argv[2] === 'revoke') {
      const revoked = await identity.revoke();
      console.info(revoked ? 'Worker credential disabled; dedicated Auth session revocation confirmed.' : 'No registered worker credential; no Auth logout was attempted.');
    }
    else { await identity.provision(refresh); console.info('Worker owner session provisioned. Remove the bootstrap secret from the environment.'); }
  } catch { console.error('Worker identity operation was not fully confirmed. Check credential state, owner, encryption key, Auth and Secret Manager; revoke only the dedicated worker session when needed. No credentials are logged.'); process.exitCode = 1; }
}
