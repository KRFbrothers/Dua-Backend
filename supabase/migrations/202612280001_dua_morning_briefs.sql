-- Latest Morning brief per user (Dua Home Morning brief card).
-- Stores at most one row per owner (owner_id primary key): text, status ('ok', 'failed', 'empty'),
-- IST calendar day (slot_day YYYY-MM-DD) so at most one brief attempt happens per day, and created_at.
-- Owner RLS enforces owner_id = (select auth.uid()).
-- Rollback: supabase/rollbacks/202612280001_dua_morning_briefs.rollback.sql.

begin;

create table if not exists public.dua_morning_briefs (
  owner_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  text text not null default '' check (char_length(text) <= 4000),
  status text not null check (status in ('ok', 'failed', 'empty')),
  slot_day text not null check (slot_day ~ '^\d{4}-\d{2}-\d{2}$'),
  created_at timestamptz not null default now()
);

alter table public.dua_morning_briefs enable row level security;
revoke all on public.dua_morning_briefs from public, anon;
grant select, insert, update, delete on public.dua_morning_briefs to authenticated;
grant select, insert, update, delete on public.dua_morning_briefs to service_role;

drop policy if exists dua_morning_briefs_select_own on public.dua_morning_briefs;
create policy dua_morning_briefs_select_own on public.dua_morning_briefs
  for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists dua_morning_briefs_insert_own on public.dua_morning_briefs;
create policy dua_morning_briefs_insert_own on public.dua_morning_briefs
  for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists dua_morning_briefs_update_own on public.dua_morning_briefs;
create policy dua_morning_briefs_update_own on public.dua_morning_briefs
  for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

drop policy if exists dua_morning_briefs_delete_own on public.dua_morning_briefs;
create policy dua_morning_briefs_delete_own on public.dua_morning_briefs
  for delete to authenticated using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;
