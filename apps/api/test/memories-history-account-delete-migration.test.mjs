import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// Follow-up to 202612200001: `dua_memories_scope_history` had no foreign key to `auth.users`, so
// "Delete my account" left the account's memory scope history behind.
// These are SQL-text checks only. The behaviour itself was run on a throwaway local Postgres; see the PR.
const MIG = MIGRATIONS + '202612210001_dua_memories_scope_history_account_delete.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202612210001_dua_memories_scope_history_account_delete.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');
const guardBody = sql => sql.match(/function public\.dua_memories_scope_history_immutable\(\)[\s\S]*?\$\$;/)[0].replace(/\s+/g, ' ');

test('202612210001 ties memory scope history to the account and keeps every other change refused', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /security definer set search_path = ''/);
  // DELETE is allowed only when the owner row is already gone from auth.users.
  assert.match(sql, /if tg_op = 'DELETE' and not exists \(\s*select 1 from auth\.users u where u\.id = old\.owner_id\s*\) then\s*return old;/);
  assert.match(sql, /raise exception 'dua_memories_scope_history is append-only'/);
  // The one-time cleanup removes only rows whose owner no longer exists.
  assert.match(sql, /delete from public\.dua_memories_scope_history h\s+where not exists \(select 1 from auth\.users u where u\.id = h\.owner_id\);/);
  assert.equal((sql.match(/\bdelete from\b/gi) || []).length, 1, 'only the orphan cleanup deletes rows');
  assert.match(sql, /foreign key \(owner_id\) references auth\.users\(id\) on delete cascade/);
  // The trigger, grants and policies are not touched, and there is still no link to dua_memories.
  assert.doesNotMatch(sql, /drop trigger|create trigger|grant |revoke |policy|references public\.dua_memories/i);
});

test('202612210001 rollback drops the foreign key and restores the original guard', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  const original = strip(await readFile(MIGRATIONS + '202611280005_dua_memories_scope_history.sql', 'utf8'));
  assert.equal(guardBody(rollback), guardBody(original));
  assert.match(rollback, /drop constraint if exists dua_memories_scope_history_owner_fk/);
  assert.doesNotMatch(rollback, /return old|delete from|insert into/i);
});
