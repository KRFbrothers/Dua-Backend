import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// Audit 2026-12-08: the append-only guard on `dua_task_events` refused the FK cascade from
// `auth.users`, so "Delete my account" failed once the account had a task event.
// These are SQL-text checks only. The behaviour itself was run on a throwaway local Postgres
// (PGlite); see the PR description.
const MIG = MIGRATIONS + '202612200001_dua_task_events_account_delete.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202612200001_dua_task_events_account_delete.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202612200001 lets the cascade from auth.users delete task events and keeps every other change refused', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /create or replace function public\.dua_task_events_immutable\(\)/);
  assert.match(sql, /security definer set search_path = ''/);
  // DELETE is allowed only when the owner row is already gone from auth.users.
  assert.match(sql, /if tg_op = 'DELETE' and not exists \(\s*select 1 from auth\.users u where u\.id = old\.owner_id\s*\) then\s*return old;/);
  assert.match(sql, /raise exception 'dua_task_events is append-only'/);
  // The trigger, grants, policies and foreign key are not touched.
  assert.doesNotMatch(sql, /drop trigger|create trigger|grant |revoke |policy|drop constraint|alter table/i);
});

test('202612200001 rollback restores the original guard that refuses every update and delete', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  const original = strip(await readFile(MIGRATIONS + '202611270001_dua_task_lifecycle_workers.sql', 'utf8'));
  const body = sql => sql.match(/function public\.dua_task_events_immutable\(\)[\s\S]*?\$\$;/)[0].replace(/\s+/g, ' ');
  assert.equal(body(rollback), body(original));
  assert.doesNotMatch(rollback, /auth\.users|return old/);
});
