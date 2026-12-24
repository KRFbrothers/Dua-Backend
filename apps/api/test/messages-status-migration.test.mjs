import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// 202701070001: dua_messages.status ('completed' | 'partial') and column-level authenticated INSERT grant.
const MIG = MIGRATIONS + '202701070001_dua_messages_status.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701070001_dua_messages_status.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701070001 adds dua_messages.status with check constraint and insert-only authenticated grant', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(sql, /alter table public\.dua_messages\s+add column if not exists status text not null default 'completed';/i);
  assert.match(sql, /alter table public\.dua_messages\s+drop constraint if exists dua_messages_status_check;/i);
  assert.match(sql, /alter table public\.dua_messages\s+add constraint dua_messages_status_check\s+check \(status in \('completed', 'partial'\)\);/i);
  assert.match(sql, /grant insert \(status\) on public\.dua_messages to authenticated;/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);

  // Single-insert model: never grant UPDATE on content/status, never alter RLS policies or revoke existing grants.
  assert.doesNotMatch(sql, /grant\s+update/i);
  assert.doesNotMatch(sql, /revoke\s+/i);
  assert.doesNotMatch(sql, /create policy|drop policy|alter policy/i);
  assert.doesNotMatch(sql, /to anon/i);
});

test('202701070001 rollback drops status constraint and column idempotently', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);
  assert.match(rollback, /alter table public\.dua_messages\s+drop constraint if exists dua_messages_status_check;/i);
  assert.match(rollback, /alter table public\.dua_messages\s+drop column if exists status;/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
  assert.doesNotMatch(rollback, /delete from|drop table/i);
});
