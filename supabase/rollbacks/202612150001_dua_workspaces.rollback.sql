-- Rollback for 202612150001_dua_workspaces.sql
--
-- Hand written. Drops the two policies, both tables and the three helper functions.
--
-- Order: roll back 202612150003 and 202612150002 first if they were applied (they reference these
-- tables). This file refuses to run while any table still has a `workspace_id` column.
--
-- Data: every workspace and membership row is lost. No other table holds data here.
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

drop table if exists public.dua_workspace_members;
drop table if exists public.dua_workspaces;
drop function if exists public.dua_workspace_role(uuid);
drop function if exists public.dua_is_dua_ai_owner();
drop function if exists public.dua_ai_owner();

commit;
