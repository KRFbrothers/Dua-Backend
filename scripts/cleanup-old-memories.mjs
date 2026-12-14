#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function validateConfig(env) {
  const url = String(env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const serviceKey = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !serviceKey) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.');
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('SUPABASE_URL must be a valid URL.');
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (!(parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocal))) {
    throw new Error('SUPABASE_URL must use https (or http for localhost).');
  }
  return { url: parsed.origin, serviceKey };
}

async function countTable({ url, serviceKey, table, filter, fetcher }) {
  const response = await fetcher(`${url}/rest/v1/${table}?${filter}&limit=1`, {
    method: 'GET',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      Accept: 'application/json',
      Prefer: 'count=exact',
    },
    redirect: 'error',
  });
  if (response.status === 404) return 0;
  if (!response.ok) {
    throw new Error(`Failed to count ${table} (HTTP ${response.status}).`);
  }
  const range = String(response.headers.get('content-range') || '');
  const total = Number(range.split('/')[1]);
  if (Number.isSafeInteger(total) && total >= 0) return total;
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

async function deleteTable({ url, serviceKey, table, filter, fetcher }) {
  const response = await fetcher(`${url}/rest/v1/${table}?${filter}`, {
    method: 'DELETE',
    headers: {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      Accept: 'application/json',
      Prefer: 'count=exact',
    },
    redirect: 'error',
  });
  if (response.status === 404) return 0;
  if (!response.ok) {
    throw new Error(`Failed to delete from ${table} (HTTP ${response.status}).`);
  }
  const range = String(response.headers.get('content-range') || '');
  const total = Number(range.split('/')[1]);
  if (Number.isSafeInteger(total) && total >= 0) return total;
  const rows = await response.json().catch(() => []);
  return Array.isArray(rows) ? rows.length : 0;
}

function defaultCleanNoteVectors({ dryRun, env }) {
  if (!String(env.ADK_SESSION_DB_URL || '').trim()) {
    return { skipped: true, reason: 'ADK_SESSION_DB_URL not set', documents: 0, chunks: 0 };
  }
  const scriptPath = fileURLToPath(new URL('../apps/ai-engine/cleanup_note_vectors.py', import.meta.url));
  const args = [scriptPath, dryRun ? '--dry-run' : '--apply', '--json'];
  const result = spawnSync('python3', args, { env, encoding: 'utf8' });
  if (result.error) {
    const fallback = spawnSync('python', args, { env, encoding: 'utf8' });
    if (fallback.error || fallback.status !== 0) {
      throw new Error(`Failed to clean dua_agent_documents note vectors: ${fallback.stderr || fallback.error?.message}`);
    }
    return JSON.parse(fallback.stdout.trim());
  }
  if (result.status !== 0) {
    throw new Error(`Failed to clean dua_agent_documents note vectors: ${result.stderr}`);
  }
  return JSON.parse(result.stdout.trim());
}

/**
 * Deletes ONLY old memory data across all 3 legacy/seed memory stores:
 *   1. public.agent_notes (all rows)
 *   2. dua_adk.dua_agent_documents / dua_agent_chunks WHERE kind = 'note' (never kind = 'document')
 *   3. public.dua_memories (+ cascades/triggers for dua_memory_versions & memory space_edges)
 *
 * Never touches dua_conversations, dua_messages, dua_tasks, dua_agents, dua_artifacts,
 * kind='document' reference documents, or users.
 */
export async function cleanupOldMemories({
  dryRun = true,
  env = process.env,
  fetcher = fetch,
  cleanNoteVectors = null,
  log = console.log,
} = {}) {
  const { url, serviceKey } = validateConfig(env);
  const runVectors = cleanNoteVectors || ((opts) => defaultCleanNoteVectors({ ...opts, env }));

  const targets = [
    { key: 'agentNotes', label: 'public.agent_notes', table: 'agent_notes', filter: 'id=not.is.null' },
    { key: 'spaceMemories', label: 'public.dua_memories', table: 'dua_memories', filter: 'memory_id=not.is.null' },
  ];

  const counts = {
    agentNotes: 0,
    spaceMemories: 0,
    agentDocumentNotes: 0,
    agentDocumentNoteChunks: 0,
  };

  for (const target of targets) {
    counts[target.key] = dryRun
      ? await countTable({ url, serviceKey, table: target.table, filter: target.filter, fetcher })
      : await deleteTable({ url, serviceKey, table: target.table, filter: target.filter, fetcher });
  }

  const vectors = await runVectors({ dryRun });
  counts.agentDocumentNotes = Number(vectors?.documents || 0);
  counts.agentDocumentNoteChunks = Number(vectors?.chunks || 0);

  const verb = dryRun ? '[DRY RUN] Would delete' : 'Deleted';
  log(`${verb} ${counts.agentNotes} rows from public.agent_notes`);
  if (vectors?.skipped) {
    log(`${verb} 0 rows from dua_adk.dua_agent_documents (kind='note') [skipped: ${vectors.reason}]`);
  } else {
    log(`${verb} ${counts.agentDocumentNotes} note docs and ${counts.agentDocumentNoteChunks} chunks from dua_agent_documents/dua_agent_chunks (kind='note')`);
  }
  log(`${verb} ${counts.spaceMemories} rows from public.dua_memories`);

  return { dryRun, counts, vectorsSkipped: Boolean(vectors?.skipped) };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let dryRun = true;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--apply') dryRun = false;
    else {
      console.error(`Unknown option: ${arg}. Use --dry-run (default) or --apply.`);
      return 1;
    }
  }
  try {
    await cleanupOldMemories({ dryRun, ...deps });
    return 0;
  } catch (error) {
    console.error(error?.message || 'Memory cleanup failed.');
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(code => { process.exitCode = code; });
}
