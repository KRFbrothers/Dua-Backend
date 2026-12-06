-- Rollback for 202612150002_dua_workspaces_backfill.sql
--
-- Hand written. Deletes every workspace that has a `legacy_user_id` (the ones the backfill and the
-- phase 3 trigger created) with its memberships, and drops `dua_ensure_owner_workspace`.
--
-- Order: roll back 202612150003 first if it was applied; this file refuses while any table still has
-- a `workspace_id` column.
--
-- Data: those workspaces and memberships only. No owner_id row anywhere is touched.
--
-- Apply with: paste into the Supabase SQL Editor (never `supabase db push`). Safe to run twice.

begin;

do $$
begin
  if exists (
    select 1 from information_schema.columns
     where table_schema = 'public' and column_name = 'workspace_id'
       and table_name not in ('dua_workspaces', 'dua_workspace_members')
  ) then
    raise exception 'roll back 202612150003 first: a table still has workspace_id';
  end if;
end $$;

do $$
begin
  if to_regclass('public.dua_workspaces') is not null then
    delete from public.dua_workspaces where legacy_user_id is not null;
  end if;
end $$;

drop function if exists public.dua_ensure_owner_workspace(uuid);

commit;
