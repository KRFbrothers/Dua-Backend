import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// Workspaces were added (202612150001-202612150003) and removed (202612160001) on 2026-12-07, owner
// decision. Only the removal is checked here: the three added files are history and must not change
// (AGENTS.md 4.11); asserting their contents would only re-check SQL that no longer exists live.
const PHASE3 = '202612150003_dua_workspace_id_columns.sql';
const listed = sql => {
  const block = sql.match(/foreach\s+t\s+in\s+array\s+array\[([\s\S]*?)\]\s+loop/i);
  assert.ok(block, 'table list not found');
  return [...block[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]).sort();
};

test('202612160001 removes every workspace object that 202612150001-202612150003 added', async () => {
  // Owner decision 2026-12-07: no workspaces. The three files stay (they ran live); this one undoes them.
  const sql = await readFile(MIGRATIONS + '202612160001_dua_workspaces_remove.sql', 'utf8');
  assert.deepEqual(listed(sql), listed(await readFile(MIGRATIONS + PHASE3, 'utf8')), 'every table phase 3 touched is cleaned up');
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
