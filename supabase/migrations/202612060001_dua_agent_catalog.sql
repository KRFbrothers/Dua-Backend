-- Agent catalog: a shared, read-only list of ready-made agents that the Android app can browse,
-- search, preview and start a chat with in one tap.
--
-- What changes:
--   1. public.dua_agent_catalog: one row per catalog agent, keyed by slug. Lightweight metadata
--      (name, description, category, mode, version) for the list, system_prompt for the preview and
--      the install. The slug can never be a reserved API path word or the official agent id.
--   2. search_tsv: a stored generated tsvector over slug, name and description, with a GIN index.
--      A (category, slug) B-tree index serves the category filter and the stable slug order.
--   3. RLS on, one policy: any signed-in user (authenticated) may read every row. There is no
--      insert, update or delete policy and no write grant for authenticated or anon, so the catalog
--      can only be filled by the owner (SQL Editor) or the service role. anon gets nothing.
--
-- Installing a catalog agent copies it into the caller's own dua_agents row through the existing
-- owner policies (202611190002_dua_agents_skills.sql); this table is never written by a token.
-- Same pattern as dua_skill_catalog (202612050001).
--
-- Rollback: supabase/rollbacks/202612060001_dua_agent_catalog.rollback.sql.

begin;

create table if not exists public.dua_agent_catalog (
  slug text primary key check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$' and slug not in ('catalog', 'install', 'generate-prompt', 'dua-work', 'dua-agent')),
  name text not null check (char_length(name) between 1 and 100),
  description text not null check (char_length(description) between 1 and 500),
  category text not null default 'productivity' check (category in ('productivity', 'engineering', 'design', 'content', 'marketing', 'sales', 'finance', 'research', 'education', 'support', 'life')),
  mode text not null default 'auto' check (mode in ('auto', 'agent', 'reasoning', 'build')),
  version text not null default '1.0.0' check (char_length(version) between 1 and 20),
  system_prompt text not null check (char_length(system_prompt) between 1 and 20000),
  source_url text check (source_url is null or char_length(source_url) between 1 and 2048),
  search_tsv tsvector generated always as (to_tsvector('english', coalesce(slug, '') || ' ' || coalesce(name, '') || ' ' || coalesce(description, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists dua_agent_catalog_search_idx
  on public.dua_agent_catalog using gin (search_tsv);
create index if not exists dua_agent_catalog_category_slug_idx
  on public.dua_agent_catalog (category, slug);

alter table public.dua_agent_catalog enable row level security;
revoke all on public.dua_agent_catalog from public, anon, authenticated;
grant select on public.dua_agent_catalog to authenticated;
grant select, insert, update, delete on public.dua_agent_catalog to service_role;

drop policy if exists dua_agent_catalog_select_authenticated on public.dua_agent_catalog;
create policy dua_agent_catalog_select_authenticated on public.dua_agent_catalog for select to authenticated using (true);

commit;
