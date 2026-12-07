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

const PHASE3 = '202612150003_dua_workspace_id_columns.sql';
const listed = sql => {
  const block = sql.match(/foreach\s+t\s+in\s+array\s+array\[([\s\S]*?)\]\s+loop/i);
  assert.ok(block, 'table list not found');
  return [...block[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
};

test('workspace_id is added to, and rolled back from, every owner_id table', async () => {
  const forward = await readFile(MIGRATIONS + PHASE3, 'utf8');
  const rollback = await readFile(new URL('../../../supabase/rollbacks/202612150003_dua_workspace_id_columns.rollback.sql', import.meta.url), 'utf8');
  assert.deepEqual(listed(forward), OWNER_TABLES);
  assert.deepEqual(listed(rollback), OWNER_TABLES);
});

test('workspace_id follows owner_id: the trigger ignores a client value, the column stays nullable, deletes are restricted', async () => {
  const sql = await readFile(MIGRATIONS + PHASE3, 'utf8');
  const fn = sql.match(/function\s+public\.dua_set_workspace_id\(\)[\s\S]*?\$\$([\s\S]*?)\$\$/i);
  assert.ok(fn, 'trigger function not found');
  assert.match(fn[1], /new\.workspace_id\s*:=\s*public\.dua_ensure_owner_workspace\(new\.owner_id\)/i);
  assert.doesNotMatch(fn[1], /\bif\b/i, 'the trigger must always derive workspace_id, never keep a client value');
  assert.match(sql, /before\s+insert\s+or\s+update\s+of\s+owner_id,\s*workspace_id/i);
  assert.match(sql, /references\s+public\.dua_workspaces\s*\(id\)\s+on\s+delete\s+restrict/i);
  assert.doesNotMatch(sql, /set\s+not\s+null/i, 'not null waits for a later phase');
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /create\s+policy|drop\s+policy/i, 'policies stay on owner_id in this phase');
});

test('202612160001 removes every workspace object that 202612150001-202612150003 added', async () => {
  // Owner decision 2026-12-07: no workspaces. The three files stay (they ran live); this one undoes them.
  const sql = await readFile(MIGRATIONS + '202612160001_dua_workspaces_remove.sql', 'utf8');
  assert.deepEqual(listed(sql), OWNER_TABLES);
  assert.match(sql, /drop\s+trigger\s+if\s+exists\s+%I\s+on\s+public\.%I',\s*t\s*\|\|\s*'_set_workspace_id'/i);
  assert.match(sql, /drop\s+column\s+if\s+exists\s+workspace_id/i);
  for (const fn of ['dua_set_workspace_id()', 'dua_ensure_owner_workspace(uuid)', 'dua_workspace_role(uuid)', 'dua_is_dua_ai_owner()', 'dua_ai_owner()'])
    assert.ok(sql.includes(`drop function if exists public.${fn};`), `${fn} not dropped`);
  for (const table of ['dua_workspace_members', 'dua_workspaces'])
    assert.ok(sql.includes(`drop table if exists public.${table};`), `${table} not dropped`);
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /owner_id|policy/i, 'owner_id columns and policies are not touched');
});

test('202612180001 widens the dua_conversation_agents primary key with owner_id, and its rollback refuses on collisions', async () => {
  const sql = await readFile(MIGRATIONS + '202612180001_dua_conversation_agents_pk_owner.sql', 'utf8');
  assert.match(sql, /primary key \(conversation_id, agent_id, owner_id\)/);
  assert.match(sql, /notify pgrst, 'reload schema'/);
  assert.doesNotMatch(sql.replace(/^\s*--.*$/gm, ''), /drop constraint dua_conversation_agents_conversation_owner_fk|drop policy/i,
    'the foreign key and policies stay');
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202612180001_dua_conversation_agents_pk_owner.rollback.sql', 'utf8');
  assert.match(rollback, /primary key \(conversation_id, agent_id\)/);
  assert.match(rollback, /having count\(\*\) > 1/);
});
