import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202701040001_dua_task_event_append_rpc.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701040001_dua_task_event_append_rpc.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701040001 creates security-invoker dua_task_events_append with advisory lock and partial running index', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /create or replace function public\.dua_task_events_append\(\s*p_owner uuid,\s*p_task text,\s*p_event text,\s*p_step_id text default null,\s*p_detail jsonb default null\s*\) returns integer language plpgsql security invoker set search_path = ''/i);
  assert.match(sql, /pg_advisory_xact_lock\(/i);
  assert.match(sql, /coalesce\(max\(seq\), 0\) \+ 1/i);
  assert.match(sql, /insert into public\.dua_task_events \(owner_id, task_id, seq, event, step_id, detail\)/i);
  assert.match(sql, /revoke all on function public\.dua_task_events_append\(uuid, text, text, text, jsonb\) from public, anon;/i);
  assert.match(sql, /grant execute on function public\.dua_task_events_append\(uuid, text, text, text, jsonb\) to authenticated, service_role;/i);
  assert.match(sql, /create index if not exists dua_tasks_owner_running_started\s+on public\.dua_tasks \(owner_id, started_at_ms\)\s+where status = 'running';/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);
  // Keep dua_task_events_next_seq intact and do not alter RLS policies.
  assert.doesNotMatch(sql, /drop function[^;]*dua_task_events_next_seq|policy|security definer/i);
});

test('202701040001 rollback drops only the append RPC and partial index idempotently', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /drop function if exists public\.dua_task_events_append\(uuid, text, text, text, jsonb\);/i);
  assert.match(rollback, /drop index if exists public\.dua_tasks_owner_running_started;/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
  assert.doesNotMatch(rollback, /dua_task_events_next_seq|drop table|delete from/i);
});
