-- Space audit fixes (14 Dec 2026, audit P1-1, P1-4 and the P2 ORDER BY tie-breaker). Forward only:
-- 202612070001, 202612080001 and 202612250001 are applied and never edited (AGENTS.md 4.11).
--
-- 1. public.space_graph gets its own statement_timeout of 3000ms, the same as space_graph_view.
--    Authenticated users can call it directly through PostgREST (/rest/v1/rpc/space_graph), and before this
--    file only the view carried a timeout. PostgREST applies a function's statement_timeout to the request
--    transaction (it is in db-hoisted-tx-settings by default since PostgREST v12), so both entry points are now
--    bounded the same way. A plain SQL call does not apply a function-level SET to the statement that is
--    already running; the role-level statement_timeout of the API roles still bounds those. The execute grant
--    stays: space_graph_view is security invoker and calls space_graph as the signed-in user, so revoking it
--    from authenticated would break GET /api/graph.
--    The node order gains a last tie-breaker on the node type (k.t), so an artifact and a memory with the same
--    id, degree and created_at always come back in the same order. The body is otherwise unchanged.
-- 2. public.dua_artifacts_prune() and public.dua_memories_prune() count and remove live rows only
--    (deleted_at is null). Before, a soft-deleted row still took one of the newest-200 places, so 150 live
--    rows plus 60 soft-deleted ones made the next insert hard-delete live rows. Soft-deleted rows are left
--    alone: they do not count toward the cap and are never pruned here, so the undo path (POST with
--    deleted_at: null, see artifacts-memories.mjs) keeps working. Saved artifacts and memories with a body
--    stay exempt, as before.
--
-- Needs 202612240001 (deleted_at) and 202612250001 (space_graph); it refuses to run without them.
-- Safe to run again: create or replace only.
-- Rollback: supabase/rollbacks/202612260001_dua_space_graph_timeout_live_prune.rollback.sql. Run it BEFORE the 202612250001 and 202612240001
-- rollbacks (the prune bodies here read deleted_at, which the 202612240001 rollback drops).

begin;

set local lock_timeout = '10s';

do $$
begin
  if to_regprocedure('public.space_graph(uuid, text, text, integer, integer)') is null then
    raise exception 'apply 202612250001_dua_space_graph.sql first';
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'dua_memories' and column_name = 'deleted_at')
     or not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = 'dua_artifacts' and column_name = 'deleted_at') then
    raise exception 'apply 202612240001_dua_space_phase1.sql first';
  end if;
end $$;

-- 1. Graph rows: own timeout, deterministic order ------------------------------------------------
create or replace function public.space_graph(
  p_owner_id uuid, p_focus_type text, p_focus_id text, p_depth integer default 2, p_max_nodes integer default 300)
returns table (id text, node_type text, label text, degree integer, node_depth integer, total_nodes integer)
language plpgsql stable security invoker set search_path = '' set statement_timeout = '3000ms' as $$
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
   order by (k.t = p_focus_type and k.nid = p_focus_id) desc, k.deg desc, k.created desc, k.nid desc, k.t
   limit greatest(1, least(coalesce(p_max_nodes, 300), 300));
end $$;

revoke all on function public.space_graph(uuid, text, text, integer, integer) from public, anon;
grant execute on function public.space_graph(uuid, text, text, integer, integer) to authenticated, service_role;

-- 2. Newest-200 caps count live rows only ---------------------------------------------------------
-- Keep the newest 200 live unsaved artifacts per owner. Saved and soft-deleted rows are never removed here.
create or replace function public.dua_artifacts_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_artifacts
   where owner_id = new.owner_id and not saved and deleted_at is null and artifact_id in (
    select artifact_id from public.dua_artifacts
     where owner_id = new.owner_id and not saved and deleted_at is null
     order by updated_at_ms desc, artifact_id offset 200);
  return null;
end $$;
revoke all on function public.dua_artifacts_prune() from public, anon, authenticated;

-- Keep the newest 200 live memories with an empty body per owner. Pages (a body) and soft-deleted rows stay.
create or replace function public.dua_memories_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_memories
   where owner_id = new.owner_id and body = '' and deleted_at is null and memory_id in (
    select memory_id from public.dua_memories
     where owner_id = new.owner_id and body = '' and deleted_at is null
     order by updated_at_ms desc, memory_id offset 200);
  return null;
end $$;
revoke all on function public.dua_memories_prune() from public, anon, authenticated;

notify pgrst, 'reload schema';

commit;
