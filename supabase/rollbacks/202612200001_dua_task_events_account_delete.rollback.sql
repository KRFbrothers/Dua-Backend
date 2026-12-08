-- Rollback for 202612200001_dua_task_events_account_delete.sql
--
-- Hand written. What it undoes: restores the guard function body from
-- `202611270001_dua_task_lifecycle_workers.sql`, which refuses every UPDATE and every DELETE.
--
-- Effect: the append-only guard is strict again, and "Delete my account" fails again for any
-- account that has task events. No data is changed by this file.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612200001_dua_task_events_account_delete.rollback.sql
--
-- Safe to run again: `create or replace function`.

begin;

create or replace function public.dua_task_events_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'dua_task_events is append-only';
end $$;

commit;
