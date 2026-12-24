import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// 202701060001: partial index on dua_tasks (started_at_ms) where status = 'running' for dua_tasks_reap.
const MIG = MIGRATIONS + '202701060001_dua_tasks_reap_running_index.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701060001_dua_tasks_reap_running_index.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701060001 creates partial running-task reaper index with pg_indexes shape guard', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(
    sql,
    /create index if not exists dua_tasks_running_started_idx\s+on public\.dua_tasks \(started_at_ms\)\s+where status = 'running';/i,
  );
  assert.match(sql, /from pg_indexes\s+where schemaname = 'public'\s+and indexname = 'dua_tasks_running_started_idx'/i);
  assert.match(sql, /index dua_tasks_running_started_idx missing after create/i);
  assert.match(sql, /index dua_tasks_running_started_idx has wrong shape/i);
  assert.doesNotMatch(sql, /alter table|drop table|delete from|policy|security definer/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);
});

test('202701060001 rollback drops dua_tasks_running_started_idx idempotently', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);
  assert.match(rollback, /drop index if exists public\.dua_tasks_running_started_idx;/i);
  assert.doesNotMatch(rollback, /drop table|delete from|drop function|policy/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
});
