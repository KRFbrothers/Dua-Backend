-- Rollback for 202612260001_dua_space_graph_timeout_live_prune.sql (Space audit fixes).
-- Lives in supabase/rollbacks/ so supabase db push never applies it. Safe to run twice. No data change.
--
-- Puts back the bodies this file replaced:
--   public.space_graph          as 202612250001 left it (no statement_timeout, no k.t tie-breaker). Only
--                               when the function still exists, so running this after the 202612250001
--                               rollback does not bring a dropped function back.
--   public.dua_artifacts_prune  as 202612070001 left it (soft-deleted rows count toward the cap again).
--   public.dua_memories_prune   as 202612080001 left it (same).
-- Order: run this first, then the 202612250001 rollback, then the 202612240001 rollback.

begin;

set local lock_timeout = '10s';

do $rollback$
begin
  if to_regprocedure('public.space_graph(uuid, text, text, integer, integer)') is not null then
    execute $ddl$
create or replace function public.space_graph(
  p_owner_id uuid, p_focus_type text, p_focus_id text, p_depth integer default 2, p_max_nodes integer default 300)
returns table (id text, node_type text, label text, degree integer, node_depth integer, total_nodes integer)
language plpgsql stable security invoker set search_path = '' as $$
#variable_conflict use_column
begin
  if auth.uid() is null or p_owner_id is distinct from auth.uid() then
    raise exception 'space_graph: the owner must be the signed-in user' using errcode = '42501';
  end if;
  if p_depth is null or p_depth < 0 or p_depth > 3 then
    raise exception 'space_graph: depth must be 0 to 3' using errcode = '22023';
  end if;
  return query
  with recursive
  nodes as (
    select 'artifact'::text as t, a.artifact_id as nid, a.title as lbl, a.connection_count as deg, a.created_at as created
      from public.dua_artifacts a
     where a.owner_id = p_owner_id and a.deleted_at is null
    union all
    select 'memory'::text, m.memory_id, m.title, m.connection_count, m.created_at
      from public.dua_memories m
     where m.owner_id = p_owner_id and m.deleted_at is null
  ),
  links as (
    -- Undirected and de-duplicated: two kinds between the same pair are one step.
    select e.from_type as a_t, e.from_id as a_id, e.to_type as b_t, e.to_id as b_id
      from public.space_edges e where e.owner_id = p_owner_id
    union
    select e.to_type, e.to_id, e.from_type, e.from_id
      from public.space_edges e where e.owner_id = p_owner_id
  ),
  walk (t, nid, depth, path) as (
    select n.t, n.nid, 0, array[n.t || ':' || n.nid]
      from nodes n
     where n.t = p_focus_type and n.nid = p_focus_id
    union all
    select nb.t, nb.nid, w.depth + 1, w.path || (nb.t || ':' || nb.nid)
      from walk w
      join links l on l.a_t = w.t and l.a_id = w.nid
      join nodes nb on nb.t = l.b_t and nb.nid = l.b_id
     where w.depth < p_depth
       and not ((nb.t || ':' || nb.nid) = any (w.path))
  ),
  reached as (
    select w.t, w.nid, min(w.depth) as d from walk w group by w.t, w.nid
  ),
  ranked as (
    select n.nid, n.t, n.lbl, n.deg, r.d, n.created, count(*) over () as total
      from reached r join nodes n on n.t = r.t and n.nid = r.nid
  )
  select k.nid, k.t, k.lbl, k.deg, k.d, k.total::integer
    from ranked k
   order by (k.t = p_focus_type and k.nid = p_focus_id) desc, k.deg desc, k.created desc, k.nid desc
   limit greatest(1, least(coalesce(p_max_nodes, 300), 300));
end $$;
    $ddl$;
    execute 'revoke all on function public.space_graph(uuid, text, text, integer, integer) from public, anon';
    execute 'grant execute on function public.space_graph(uuid, text, text, integer, integer) to authenticated, service_role';
  end if;
end $rollback$;

create or replace function public.dua_artifacts_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_artifacts where owner_id = new.owner_id and not saved and artifact_id in (
    select artifact_id from public.dua_artifacts where owner_id = new.owner_id and not saved
    order by updated_at_ms desc, artifact_id offset 200);
  return null;
end $$;
revoke all on function public.dua_artifacts_prune() from public, anon, authenticated;

create or replace function public.dua_memories_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_memories where owner_id = new.owner_id and memory_id in (
    select memory_id from public.dua_memories
    where owner_id = new.owner_id and body = ''
    order by updated_at_ms desc, memory_id offset 200);
  return null;
end $$;
revoke all on function public.dua_memories_prune() from public, anon, authenticated;

notify pgrst, 'reload schema';

commit;
