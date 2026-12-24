-- Rollback of 202701060001_dua_tasks_reap_running_index.sql.
-- Drops only the partial index added for `dua_tasks_reap` running-task sweeps.
-- No data, table, function, RLS policy, or API contract is changed.
-- Safe to run twice.

begin;

set local lock_timeout = '10s';

drop index if exists public.dua_tasks_running_started_idx;

notify pgrst, 'reload schema';

commit;
