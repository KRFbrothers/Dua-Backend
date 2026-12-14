-- Rollback for 202612250001_dua_space_graph.sql (Space Phase 9, Graph View).
-- Lives in supabase/rollbacks/ so supabase db push never applies it. Safe to run twice.
--
-- Lossy: every link in public.space_edges and every connection_count value is dropped. Roll back the
-- API first (GET /api/graph answers 500 once space_graph_view is gone). Artifacts and memories
-- themselves are untouched.

begin;

set local lock_timeout = '10s';

drop function if exists public.space_graph_view(text, integer, integer);
drop function if exists public.space_graph(uuid, text, text, integer, integer);

drop trigger if exists dua_artifacts_space_visibility on public.dua_artifacts;
drop trigger if exists dua_memories_space_visibility on public.dua_memories;
drop trigger if exists dua_artifacts_space_edges_forget on public.dua_artifacts;
drop trigger if exists dua_memories_space_edges_forget on public.dua_memories;

-- Drops trg_space_edges_degree, the policies and the indexes with it.
drop table if exists public.space_edges;

drop function if exists public.space_edges_node_visibility();
drop function if exists public.space_edges_forget_node();
drop function if exists public.space_edges_degree();
drop function if exists public.space_recount(uuid, text, text);
drop function if exists public.space_degree(uuid, text, text);
drop function if exists public.space_node_live(uuid, text, text);

drop index if exists public.dua_artifacts_owner_degree;
drop index if exists public.dua_memories_owner_degree;

alter table public.dua_artifacts drop constraint if exists dua_artifacts_connection_count_check;
alter table public.dua_memories drop constraint if exists dua_memories_connection_count_check;
alter table public.dua_artifacts drop column if exists connection_count;
alter table public.dua_memories drop column if exists connection_count;

notify pgrst, 'reload schema';

commit;
