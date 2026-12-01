-- Skill catalog: a shared, read-only list of installable skills that the Android app can browse,
-- search, preview and install with one tap.
--
-- What changes:
--   1. public.dua_skill_catalog: one row per catalog skill, keyed by slug. Lightweight metadata
--      (title, description, category, version) for the list, body_md for the details preview.
--   2. search_tsv: a stored generated tsvector over slug, title and description, with a GIN index,
--      so full-text search stays fast at 50 or 5,000+ rows. A (category, slug) B-tree index serves
--      the category filter and the stable slug order used for pagination.
--   3. RLS on, one policy: any signed-in user (authenticated) may read every row. There is no
--      insert, update or delete policy and no write grant for authenticated or anon, so the catalog
--      can only be filled by the owner (SQL Editor) or the service role. anon gets nothing.
--
-- Installing a catalog skill copies it into the caller's own dua_agent_skills row through the
-- existing owner policies (202611190002_dua_agents_skills.sql); this table is never written by a token.
--
-- Rollback: supabase/rollbacks/202612050001_dua_skill_catalog.rollback.sql.

begin;

create table if not exists public.dua_skill_catalog (
  slug text primary key check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title text not null check (char_length(title) between 1 and 120),
  description text not null check (char_length(description) between 1 and 500),
  category text not null default 'productivity' check (category in ('productivity', 'development', 'creative', 'business', 'document', 'communication', 'research', 'automation')),
  version text not null default '1.0.0',
  body_md text not null check (char_length(body_md) between 1 and 50000),
  source_url text,
  search_tsv tsvector generated always as (to_tsvector('english', coalesce(slug, '') || ' ' || coalesce(title, '') || ' ' || coalesce(description, ''))) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists dua_skill_catalog_search_idx
  on public.dua_skill_catalog using gin (search_tsv);
create index if not exists dua_skill_catalog_category_slug_idx
  on public.dua_skill_catalog (category, slug);

alter table public.dua_skill_catalog enable row level security;
revoke all on public.dua_skill_catalog from public, anon, authenticated;
grant select on public.dua_skill_catalog to authenticated;
grant select, insert, update, delete on public.dua_skill_catalog to service_role;

drop policy if exists dua_skill_catalog_select_authenticated on public.dua_skill_catalog;
create policy dua_skill_catalog_select_authenticated on public.dua_skill_catalog for select to authenticated using (true);

commit;
