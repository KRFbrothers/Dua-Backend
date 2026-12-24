-- Partial index for cross-owner running task reaper sweeps (`dua_tasks_reap`).
--
-- `202701040001_dua_task_event_append_rpc.sql` added `dua_tasks_owner_running_started`
-- on `(owner_id, started_at_ms) where status = 'running'` for owner-scoped queries
-- (`expireOverdue` and `startTask` in `apps/api/src/core/tasks.mjs`), and
-- `202701050001_dua_search_and_hot_indexes.sql` added the `pg_trgm` / GIN search and
-- `dua_memories` hot-path indexes.
--
-- `public.dua_tasks_reap` (`202612130001_dua_ai_and_tasks_clean.sql`) sweeps running tasks
-- across all owners by `status = 'running' and started_at_ms > 0 and started_at_ms < cutoff`
-- without an `owner_id` filter. This migration adds a partial index keyed directly on
-- `(started_at_ms)` where `status = 'running'` and verifies its shape in `pg_indexes.indexdef`
-- (following `202612240001_dua_space_phase1.sql`).
--
-- Additive only: no existing table, column, policy, trigger, or function changes.
-- Safe to run again: `create index if not exists` plus `pg_indexes.indexdef` shape guard.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701060001_dua_tasks_reap_running_index.rollback.sql.

begin;

set local lock_timeout = '10s';

create index if not exists dua_tasks_running_started_idx
  on public.dua_tasks (started_at_ms)
  where status = 'running';

do $$
declare
  def text;
begin
  select indexdef into def
    from pg_indexes
   where schemaname = 'public'
     and indexname = 'dua_tasks_running_started_idx';

  if def is null then
    raise exception 'index dua_tasks_running_started_idx missing after create';
  elsif position('(started_at_ms)' in def) = 0
     or def !~* 'where\s+\(status\s*=\s*''running''(?:::text)?\)' then
    raise exception 'index dua_tasks_running_started_idx has wrong shape: %', def
      using hint = 'drop index public.dua_tasks_running_started_idx; then run this migration again';
  end if;
end $$;

notify pgrst, 'reload schema';

commit;
