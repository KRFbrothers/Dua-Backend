-- Team run records: owner-visible metadata for merged engine team runs, never chat or task text.
--
-- What it does: creates an append-only, owner-scoped table with the route, agent ids, outcome and token count.
--
-- Order: the owner applies this file before deploying the API code that writes to public.dua_team_runs.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202612310002_dua_team_runs.rollback.sql.

begin;

set local lock_timeout = '10s';

create table public.dua_team_runs (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  conversation_id uuid,
  route text check (route in ('single', 'team')),
  agent_ids text[] check (cardinality(agent_ids) <= 3),
  status text check (status in ('done', 'failed', 'token_limit')),
  total_tokens int,
  created_at timestamptz default now(),
  foreign key (conversation_id, owner_id) references public.dua_conversations (id, owner_id)
    on delete set null (conversation_id)
);

create index dua_team_runs_owner_created_at on public.dua_team_runs (owner_id, created_at desc);

alter table public.dua_team_runs enable row level security;
revoke all on public.dua_team_runs from public, anon, authenticated;
grant select, insert on public.dua_team_runs to authenticated;

create policy dua_team_runs_select_own on public.dua_team_runs
  for select to authenticated using (owner_id = (select auth.uid()));
create policy dua_team_runs_insert_own on public.dua_team_runs
  for insert to authenticated with check (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;