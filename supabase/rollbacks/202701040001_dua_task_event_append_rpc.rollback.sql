-- Rollback of 202701040001_dua_task_event_append_rpc.sql.
-- No data loss: drops only the atomic append RPC and the partial index on dua_tasks.
-- public.dua_task_events_next_seq stays intact, and createTaskEventWriter falls back to it on 404.
-- Safe to run twice.

begin;
set local lock_timeout = '10s';

drop function if exists public.dua_task_events_append(uuid, text, text, text, jsonb);
drop index if exists public.dua_tasks_owner_running_started;

notify pgrst, 'reload schema';

commit;
