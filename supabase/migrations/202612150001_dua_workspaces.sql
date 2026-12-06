-- Workspaces, phase 1 of the workspace plan (owner request 2026-12-06): the two new tables and the
-- helper functions. Additive only. Nothing reads them yet and no existing table, policy, function or
-- grant changes, so the API that is live today keeps working before and after this file.
--
-- What it adds:
--   1. `dua_workspaces`: the container that rows will belong to (`workspace_id`, phase 3). `kind` is
--      'workspace' (shared) or 'personal' (reserved). `max_members` keeps the seat limit in data
--      (default 20, the friend circle). `legacy_user_id` is the user whose owner_id rows were moved
--      into this workspace by the backfill (phase 2); at most one live workspace per legacy user.
--      Soft delete only (`deleted_at`): rows in other tables will point here with `on delete restrict`.
--   2. `dua_workspace_members`: (workspace_id, user_id) with role 'owner', 'admin' or 'member'. A user
--      can be in many workspaces. Exactly one 'owner' per workspace (partial unique index).
--   3. Helpers:
--      - `dua_workspace_role(workspace)`: the caller's role there, or null. Security definer so the
--        policies below can read the members table without recursing into its own RLS.
--      - `dua_ai_owner()` / `dua_is_dua_ai_owner()`: the Dua AI developer, mirrored per request from the
--        API env `DUA_AI_OWNER_USER_ID` into the setting `dua.ai_owner_user_id`. Missing or empty means
--        null, so "is owner" is false: fail closed. Nothing calls them yet.
--
-- RLS: a signed-in user can read the workspaces they belong to and the member list of those
-- workspaces, nothing else. There is no insert, update or delete grant or policy for `authenticated`:
-- workspaces and memberships are written only by the service role and the phase 2 backfill.
--
-- Idempotent: `if not exists`, `create or replace` and drop-then-create policies.
--
-- Rollback: `supabase/rollbacks/202612150001_dua_workspaces.rollback.sql`.

begin;

create table if not exists public.dua_workspaces (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{2,50}$'),
  name text not null check (char_length(name) between 1 and 120),
  kind text not null default 'workspace' check (kind in ('workspace', 'personal')),
  max_members integer not null default 20 check (max_members between 1 and 1000),
  legacy_user_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create unique index if not exists dua_workspaces_legacy_user_uniq
  on public.dua_workspaces (legacy_user_id)
  where legacy_user_id is not null and deleted_at is null;

create table if not exists public.dua_workspace_members (
  workspace_id uuid not null references public.dua_workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  joined_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create index if not exists dua_workspace_members_user_idx on public.dua_workspace_members (user_id);
create unique index if not exists dua_workspace_members_one_owner
  on public.dua_workspace_members (workspace_id) where role = 'owner';

-- The caller's role in a workspace, or null. Deleted workspaces have no members as far as RLS goes.
create or replace function public.dua_workspace_role(p_workspace uuid)
returns text language sql stable security definer set search_path = '' as $$
  select m.role
    from public.dua_workspace_members m
    join public.dua_workspaces w on w.id = m.workspace_id and w.deleted_at is null
   where m.workspace_id = p_workspace
     and m.user_id = (select auth.uid())
   limit 1;
$$;
revoke all on function public.dua_workspace_role(uuid) from public, anon;
grant execute on function public.dua_workspace_role(uuid) to authenticated, service_role;

-- Dua AI developer. Missing or empty setting -> null.
create or replace function public.dua_ai_owner()
returns uuid language sql stable set search_path = '' as $$
  select nullif(current_setting('dua.ai_owner_user_id', true), '')::uuid;
$$;
revoke all on function public.dua_ai_owner() from public, anon;
grant execute on function public.dua_ai_owner() to authenticated, service_role;

create or replace function public.dua_is_dua_ai_owner()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(public.dua_ai_owner() is not null and (select auth.uid()) = public.dua_ai_owner(), false);
$$;
revoke all on function public.dua_is_dua_ai_owner() from public, anon;
grant execute on function public.dua_is_dua_ai_owner() to authenticated, service_role;

alter table public.dua_workspaces enable row level security;
alter table public.dua_workspace_members enable row level security;

revoke all on public.dua_workspaces from public, anon, authenticated;
revoke all on public.dua_workspace_members from public, anon, authenticated;
grant select on public.dua_workspaces to authenticated;
grant select on public.dua_workspace_members to authenticated;
grant all on public.dua_workspaces to service_role;
grant all on public.dua_workspace_members to service_role;

drop policy if exists dua_workspaces_select_member on public.dua_workspaces;
create policy dua_workspaces_select_member on public.dua_workspaces
  for select to authenticated using (public.dua_workspace_role(id) is not null);

drop policy if exists dua_workspace_members_select_member on public.dua_workspace_members;
create policy dua_workspace_members_select_member on public.dua_workspace_members
  for select to authenticated using (public.dua_workspace_role(workspace_id) is not null);

commit;
