import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { OWNED_TABLES, SELECT_ONLY_TABLES, RPC_ONLY_TABLES } from '../scripts/verify-rls-cross-tenant.mjs';
import { MIGRATIONS } from './migration-tables.mjs';

// Every table that carries owner_id, as classified by the RLS scripts.
const OWNER_TABLES = [...OWNED_TABLES, ...SELECT_ONLY_TABLES, ...RPC_ONLY_TABLES].sort();

test('workspace backfill covers every owner_id table and leaves dua_members out', async () => {
  const sql = await readFile(MIGRATIONS + '202612150002_dua_workspaces_backfill.sql', 'utf8');
  const code = sql.replace(/^\s*--.*$/gm, '');
  const scanned = [...code.matchAll(/select\s+owner_id\s+from\s+public\.([a-z_]+)/gi)].map(m => m[1]).sort();
  assert.deepEqual(scanned, OWNER_TABLES);
  assert.doesNotMatch(code, /dua_members/, 'friends must not be put into an owner workspace by the backfill');
});

test('dua_ensure_owner_workspace is callable by service_role only', async () => {
  const sql = await readFile(MIGRATIONS + '202612150002_dua_workspaces_backfill.sql', 'utf8');
  assert.match(sql, /revoke\s+all\s+on\s+function\s+public\.dua_ensure_owner_workspace\(uuid\)\s+from\s+public,\s*anon,\s*authenticated;/i);
  assert.match(sql, /grant\s+execute\s+on\s+function\s+public\.dua_ensure_owner_workspace\(uuid\)\s+to\s+service_role;/i);
  assert.doesNotMatch(sql, /grant\s+execute\s+on\s+function\s+public\.dua_ensure_owner_workspace[^;]*authenticated/i);
});
