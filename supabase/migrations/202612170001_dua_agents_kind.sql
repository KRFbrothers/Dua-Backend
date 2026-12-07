-- Team agents (owner decisions A3, A5, A6/A7, 2026-12-07).
--
-- Adds `dua_agents.kind`: 'personal' (the default, every row today) or 'team'.
--   - personal: the owner's own agent. Only they see, use and edit it (RLS unchanged).
--   - team: an agent the Dua AI owner (DUA_AI_OWNER_USER_ID) shares with the friend circle. Members
--     see and use it, and @mention it in chat, read only. They never see its prompt or model.
--
-- No RLS change on purpose. Friends never read another user's row directly: the API reads team
-- agents with the service role, and only rows where `kind = 'team'` AND `owner_id` is the Dua AI
-- owner. So a friend who sets `kind = 'team'` on their own row through PostgREST shares nothing:
-- the row still belongs to them and nobody else is shown it. Instructions and triggers stay
-- owner-row scoped, so only the owner edits a team agent's instructions and triggers (A5).
--
-- Not added on purpose (plan bugs): no unique index on personal agents (users have many), and no
-- foreign key from dua_conversation_agents to dua_agents ('dua-ai' usually has no row).
--
-- Idempotent: the column, check and index are added only if missing.
--
-- Rollback: `supabase/rollbacks/202612170001_dua_agents_kind.rollback.sql`.

begin;

alter table public.dua_agents add column if not exists kind text not null default 'personal';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'dua_agents_kind_check' and conrelid = 'public.dua_agents'::regclass
  ) then
    alter table public.dua_agents
      add constraint dua_agents_kind_check check (kind in ('personal', 'team'));
  end if;
end $$;

-- Dua AI is never a team row: it is shared with everyone already, from the code.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'dua_agents_official_personal_check' and conrelid = 'public.dua_agents'::regclass
  ) then
    alter table public.dua_agents
      add constraint dua_agents_official_personal_check check (not is_official or kind = 'personal');
  end if;
end $$;

create index if not exists dua_agents_team_idx on public.dua_agents (owner_id) where kind = 'team';

commit;
