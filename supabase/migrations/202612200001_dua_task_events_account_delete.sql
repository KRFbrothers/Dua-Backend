-- Let "Delete my account" remove the owner's task events (audit finding, 2026-12-08).
--
-- Problem: `dua_task_events.owner_id` references `auth.users(id) on delete cascade`
-- (`202611270001_dua_task_lifecycle_workers.sql`), but the append-only guard
-- `dua_task_events_no_update` fires on every DELETE. When an auth user is deleted, the cascade
-- DELETE on `dua_task_events` hits that guard and raises 'dua_task_events is append-only', so
-- `DELETE /api/account/delete` fails with 502 for any account that has at least one task event.
--
-- Fix: replace the guard function body only. The trigger itself is not recreated.
--   - UPDATE: always refused (unchanged).
--   - DELETE: refused while the owner still exists in `auth.users` (unchanged: a direct delete by
--     anyone, including service_role or the SQL editor, is still refused).
--   - DELETE while the owner row is already gone: allowed. That is exactly the foreign-key cascade
--     from `auth.users`: Postgres deletes the referenced row first and then the referencing rows, so
--     the owner's events go with the account. `pg_trigger_depth()` is not used, because a plain
--     DELETE issued from inside any other trigger also runs at depth 2.
--
-- Append-only intent kept: no client, and no direct statement, can rewrite or remove an event of an
-- existing account. Only the account's own removal clears its events.
--
-- Grants, RLS policies and the FK are unchanged. Idempotent: `create or replace function`.
--
-- Rollback: `supabase/rollbacks/202612200001_dua_task_events_account_delete.rollback.sql`.

begin;

create or replace function public.dua_task_events_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' and not exists (
    select 1 from auth.users u where u.id = old.owner_id
  ) then
    return old;
  end if;
  raise exception 'dua_task_events is append-only';
end $$;

commit;
