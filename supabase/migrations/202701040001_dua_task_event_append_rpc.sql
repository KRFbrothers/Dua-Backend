-- Atomic task event append RPC and running-task expiry partial index.
--
-- 1. public.dua_task_events_append() replaces the two-call sequence (dua_task_events_next_seq +
--    POST /rest/v1/dua_task_events) with one atomic RPC that takes a per-task advisory transaction
--    lock, computes coalesce(max(seq), 0) + 1, inserts the row, and returns seq.
--    security invoker keeps existing owner-only RLS policies on public.dua_task_events in force
--    for authenticated callers, while service_role (task-reaper.mjs) continues to bypass RLS.
--    public.dua_task_events_next_seq stays intact for backwards compatibility and 404 fallback.
-- 2. Partial index dua_tasks_owner_running_started speeds up active-running lookups and overdue
--    expiry checks on public.dua_tasks.
--
-- Additive only: no existing table, column, policy or function changes.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701040001_dua_task_event_append_rpc.rollback.sql.

begin;
set local lock_timeout = '10s';

create or replace function public.dua_task_events_append(
  p_owner uuid,
  p_task text,
  p_event text,
  p_step_id text default null,
  p_detail jsonb default null
) returns integer language plpgsql security invoker set search_path = '' as $$
declare
  v_seq integer;
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('dua_task_events:' || coalesce(p_owner::text, '') || ':' || coalesce(p_task, ''), 0)
  );
  select coalesce(max(seq), 0) + 1 into v_seq
  from public.dua_task_events
  where owner_id = p_owner and task_id = p_task;
  insert into public.dua_task_events (owner_id, task_id, seq, event, step_id, detail)
  values (p_owner, p_task, v_seq, p_event, p_step_id, p_detail);
  return v_seq;
end $$;

revoke all on function public.dua_task_events_append(uuid, text, text, text, jsonb) from public, anon;
grant execute on function public.dua_task_events_append(uuid, text, text, text, jsonb) to authenticated, service_role;

create index if not exists dua_tasks_owner_running_started
  on public.dua_tasks (owner_id, started_at_ms)
  where status = 'running';

notify pgrst, 'reload schema';

commit;
