-- Agent team templates: a shared, read-only list of ready-made teams. A team is a group chat with up
-- to three catalog agents in it; "Create" turns a template into the caller's own group in one call
-- (POST /api/teams), with the agents installed and friends from the circle added.
--
-- What changes:
--   1. public.dua_team_templates: one row per template, keyed by slug. Name, description, category
--      (the same eleven as dua_agent_catalog), up to five tags, 1 to 3 agent slugs from
--      dua_agent_catalog (a group dispatches at most three agents), and a sort order for the list.
--      The agent slugs are checked for shape here; that each one exists in the catalog is checked by
--      the API when a team is created, so a catalog row can be renamed or removed without a cascade.
--   2. A (category, sort_order, slug) B-tree index serves the category filter and the list order.
--   3. RLS on, one policy: any signed-in user (authenticated) may read every row. There is no
--      insert, update or delete policy and no write grant for authenticated or anon, so templates can
--      only be filled by the owner (SQL Editor) or the service role. anon gets nothing.
--
-- No billing column: the owner decided (2026-12-02) that a team's AI replies are paid by the group
-- owner, as for every group today. Members paying their own quota is a Phase 5 change.
-- Same pattern as dua_agent_catalog (202612060001).
--
-- Rollback: supabase/rollbacks/202612090001_dua_team_templates.rollback.sql.

begin;

create table if not exists public.dua_team_templates (
  slug text primary key check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$' and slug <> 'templates'),
  name text not null check (char_length(name) between 1 and 100),
  description text not null check (char_length(description) between 1 and 500),
  category text not null default 'productivity' check (category in ('productivity', 'engineering', 'design', 'content', 'marketing', 'sales', 'finance', 'research', 'education', 'support', 'life')),
  tags text[] not null default '{}' check (cardinality(tags) <= 5 and array_position(tags, null) is null),
  agent_slugs text[] not null check (
    cardinality(agent_slugs) between 1 and 3
    and array_position(agent_slugs, null) is null
    and array_to_string(agent_slugs, ',') ~ '^[a-z0-9][a-z0-9-]{0,63}(,[a-z0-9][a-z0-9-]{0,63}){0,2}$'
    -- One comma per gap: an element that hides a comma ('a,b') would otherwise pass as two slugs.
    and cardinality(string_to_array(array_to_string(agent_slugs, ','), ',')) = cardinality(agent_slugs)
  ),
  sort_order integer not null default 100 check (sort_order between 0 and 10000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists dua_team_templates_category_order_idx
  on public.dua_team_templates (category, sort_order, slug);

alter table public.dua_team_templates enable row level security;
revoke all on public.dua_team_templates from public, anon, authenticated;
grant select on public.dua_team_templates to authenticated;
grant select, insert, update, delete on public.dua_team_templates to service_role;

drop policy if exists dua_team_templates_select_authenticated on public.dua_team_templates;
create policy dua_team_templates_select_authenticated on public.dua_team_templates for select to authenticated using (true);

commit;
