-- Space Phase 9 (Graph View): typed links between the owner's artifacts and memories, a cached
-- degree on every node, and one owner-scoped, cycle-safe read for GET /api/graph.
--
-- Owner decision 2026-12-14 (Space Week 3, options 1A, 2A and 8A): no new node table. A node is a row
-- of the existing dua_artifacts (node type 'artifact', key artifact_id) or dua_memories (type
-- 'memory', key memory_id). Both keys are TEXT and unique only per owner and per table, so a node is
-- always addressed as (owner_id, type, text id) and a walk path holds 'type:id' strings.
--
-- What it adds:
--   1. connection_count integer not null default 0 (>= 0) on both tables, plus the degree indexes
--      (owner_id, connection_count desc, created_at desc, <id> desc). It counts the node's links
--      whose other end is live (deleted_at is null); a soft-deleted node counts 0.
--   2. public.space_edges: owner_id uuid, from/to type ('artifact' | 'memory') and TEXT id, kind,
--      weight (> 0, finite), created_at. No self link; one row per (owner, from, to, kind) (unique
--      index), and two traversal indexes. RLS: the owner only, like every other owner table.
--      There is no foreign key (a link is polymorphic): the degree trigger refuses a link whose ends
--      are not the same owner's live rows (SQLSTATE 23503).
--   3. trg_space_edges_degree (after insert, update, delete): recounts both ends. It saves
--      space.skip_updated_at, sets it to 'on' for the recount and then restores it, so the Phase 1
--      space_guard_created_at() trigger does not move updated_at for a degree change.
--   4. After delete on dua_artifacts / dua_memories: the node's links are deleted, which recounts
--      the neighbours (prune triggers, account delete and hard deletes all pass through here).
--      After update of deleted_at: the node and its neighbours are recounted (soft delete, restore).
--   5. A backfill of connection_count under "set local space.skip_updated_at = 'on'".
--   6. public.space_graph(p_owner_id, p_focus_type, p_focus_id, p_depth, p_max_nodes): the node rows
--      (id, node_type, label, degree, node_depth, total_nodes). Security invoker (RLS applies) and
--      p_owner_id must equal auth.uid() (42501 otherwise). Polymorphic, owner-scoped on the seed and
--      on every neighbour join, cycle-safe (path array of 'type:id'), soft-deleted rows skipped. The
--      focus comes first, then degree desc, created_at desc, id desc. depth 0..3 (22023 otherwise).
--   7. public.space_graph_view(p_focus, p_depth, p_max_nodes): { nodes, edges, total_nodes } as
--      jsonb for GET /api/graph. STABLE, so PostgREST runs it through GET in a read-only transaction,
--      and "set statement_timeout = '3000ms'" on the function. The owner is auth.uid(), never a client
--      value. No nodes: the edges query is skipped. Edges have both ends among the shown nodes, order
--      (touches focus) desc, weight desc, created_at desc, then the key, limit 601 (the API returns
--      600 and reports the 601st as truncated).
--
-- Safe to run again: every step is "if not exists", "create or replace" or guarded.
-- Locks: one transaction. Adding a column with a constant default does not rewrite the tables.
-- Rollback: supabase/rollbacks/202612250001_dua_space_graph.rollback.sql.

begin;

set local lock_timeout = '10s';

-- 1. Degree column and indexes -------------------------------------------------------------------
alter table public.dua_artifacts add column if not exists connection_count integer not null default 0;
alter table public.dua_memories add column if not exists connection_count integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_connection_count_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_connection_count_check check (connection_count >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_connection_count_check') then
    alter table public.dua_memories add constraint dua_memories_connection_count_check check (connection_count >= 0);
  end if;
end $$;

create index if not exists dua_artifacts_owner_degree
  on public.dua_artifacts (owner_id, connection_count desc, created_at desc, artifact_id desc);
create index if not exists dua_memories_owner_degree
  on public.dua_memories (owner_id, connection_count desc, created_at desc, memory_id desc);

-- 2. Links -----------------------------------------------------------------------------------------
create table if not exists public.space_edges (
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  from_type text not null,
  from_id text not null,
  to_type text not null,
  to_id text not null,
  kind text not null default 'related',
  weight real not null default 1,
  created_at timestamptz not null default now(),
  constraint space_edges_from_type_check check (from_type in ('artifact', 'memory')),
  constraint space_edges_to_type_check check (to_type in ('artifact', 'memory')),
  constraint space_edges_from_id_check check (from_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  constraint space_edges_to_id_check check (to_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$'),
  constraint space_edges_kind_check check (kind ~ '^[a-z][a-z0-9_]{0,31}$'),
  -- NaN and Infinity sort above every number in Postgres, so the upper bound also refuses them.
  constraint space_edges_weight_check check (weight > 0 and weight <= 1000000),
  constraint space_edges_no_self check (not (from_type = to_type and from_id = to_id))
);
comment on table public.space_edges is
  'Space Graph View links between one owner''s dua_artifacts and dua_memories rows (202612250001).';

create unique index if not exists space_edges_owner_edge_key
  on public.space_edges (owner_id, from_type, from_id, to_type, to_id, kind);
create index if not exists space_edges_owner_from
  on public.space_edges (owner_id, from_type, from_id);
create index if not exists space_edges_owner_to
  on public.space_edges (owner_id, to_type, to_id);

alter table public.space_edges enable row level security;
revoke all on public.space_edges from public, anon;
grant select, insert, update, delete on public.space_edges to authenticated;
grant select, insert, update, delete on public.space_edges to service_role;

drop policy if exists space_edges_select_own on public.space_edges;
create policy space_edges_select_own on public.space_edges for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists space_edges_insert_own on public.space_edges;
create policy space_edges_insert_own on public.space_edges for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists space_edges_update_own on public.space_edges;
create policy space_edges_update_own on public.space_edges for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
drop policy if exists space_edges_delete_own on public.space_edges;
create policy space_edges_delete_own on public.space_edges for delete to authenticated using (owner_id = (select auth.uid()));

-- 3. Degree upkeep ---------------------------------------------------------------------------------
-- Internal helpers: only the security definer triggers below call them.
create or replace function public.space_node_live(p_owner uuid, p_type text, p_id text)
returns boolean language sql stable set search_path = '' as $$
  select case p_type
    when 'artifact' then exists (select 1 from public.dua_artifacts a
                                  where a.owner_id = p_owner and a.artifact_id = p_id and a.deleted_at is null)
    when 'memory' then exists (select 1 from public.dua_memories m
                                where m.owner_id = p_owner and m.memory_id = p_id and m.deleted_at is null)
    else false
  end
$$;

-- Links of one node whose other end is live.
create or replace function public.space_degree(p_owner uuid, p_type text, p_id text)
returns integer language sql stable set search_path = '' as $$
  select count(*)::integer from (
    select e.to_type as t, e.to_id as i from public.space_edges e
     where e.owner_id = p_owner and e.from_type = p_type and e.from_id = p_id
    union all
    select e.from_type, e.from_id from public.space_edges e
     where e.owner_id = p_owner and e.to_type = p_type and e.to_id = p_id
  ) nb
  where public.space_node_live(p_owner, nb.t, nb.i)
$$;

-- Sets connection_count of one node to its live degree (0 when the node itself is soft-deleted).
-- Callers set space.skip_updated_at first; a node that no longer exists is skipped.
create or replace function public.space_recount(p_owner uuid, p_type text, p_id text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  n integer := case when public.space_node_live(p_owner, p_type, p_id)
                    then public.space_degree(p_owner, p_type, p_id) else 0 end;
begin
  if p_type = 'artifact' then
    update public.dua_artifacts a set connection_count = n
     where a.owner_id = p_owner and a.artifact_id = p_id and a.connection_count is distinct from n;
  elsif p_type = 'memory' then
    update public.dua_memories m set connection_count = n
     where m.owner_id = p_owner and m.memory_id = p_id and m.connection_count is distinct from n;
  end if;
end $$;

create or replace function public.space_edges_degree()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  prev text;
begin
  if tg_op in ('INSERT', 'UPDATE') then
    if not public.space_node_live(new.owner_id, new.from_type, new.from_id)
       or not public.space_node_live(new.owner_id, new.to_type, new.to_id) then
      raise exception 'space_edges: both ends must be live rows of the same owner'
        using errcode = '23503';
    end if;
  end if;
  if tg_op = 'UPDATE'
     and (new.owner_id, new.from_type, new.from_id, new.to_type, new.to_id)
         is not distinct from (old.owner_id, old.from_type, old.from_id, old.to_type, old.to_id) then
    return null;  -- kind or weight only: no degree changes
  end if;

  -- Degree upkeep must not look like an edit: keep updated_at (space_guard_created_at, 202612240001).
  prev := coalesce(current_setting('space.skip_updated_at', true), '');
  perform set_config('space.skip_updated_at', 'on', true);
  if tg_op in ('UPDATE', 'DELETE') then
    perform public.space_recount(old.owner_id, old.from_type, old.from_id);
    perform public.space_recount(old.owner_id, old.to_type, old.to_id);
  end if;
  if tg_op in ('INSERT', 'UPDATE') then
    perform public.space_recount(new.owner_id, new.from_type, new.from_id);
    perform public.space_recount(new.owner_id, new.to_type, new.to_id);
  end if;
  perform set_config('space.skip_updated_at', prev, true);
  return null;
end $$;

drop trigger if exists trg_space_edges_degree on public.space_edges;
create trigger trg_space_edges_degree
  after insert or update or delete on public.space_edges
  for each row execute function public.space_edges_degree();

-- 4. Node delete and soft delete -------------------------------------------------------------------
-- tg_argv[0] is the node type; the id column is read through to_jsonb so one function serves both tables.
create or replace function public.space_edges_forget_node()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  node_type text := tg_argv[0];
  node_id text := to_jsonb(old) ->> (case when tg_argv[0] = 'artifact' then 'artifact_id' else 'memory_id' end);
begin
  delete from public.space_edges e
   where e.owner_id = old.owner_id
     and ((e.from_type = node_type and e.from_id = node_id) or (e.to_type = node_type and e.to_id = node_id));
  return null;
end $$;

drop trigger if exists dua_artifacts_space_edges_forget on public.dua_artifacts;
create trigger dua_artifacts_space_edges_forget
  after delete on public.dua_artifacts
  for each row execute function public.space_edges_forget_node('artifact');
drop trigger if exists dua_memories_space_edges_forget on public.dua_memories;
create trigger dua_memories_space_edges_forget
  after delete on public.dua_memories
  for each row execute function public.space_edges_forget_node('memory');

create or replace function public.space_edges_node_visibility()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  node_type text := tg_argv[0];
  node_id text := to_jsonb(new) ->> (case when tg_argv[0] = 'artifact' then 'artifact_id' else 'memory_id' end);
  prev text := coalesce(current_setting('space.skip_updated_at', true), '');
  nb record;
begin
  perform set_config('space.skip_updated_at', 'on', true);
  perform public.space_recount(new.owner_id, node_type, node_id);
  for nb in
    select e.to_type as t, e.to_id as i from public.space_edges e
     where e.owner_id = new.owner_id and e.from_type = node_type and e.from_id = node_id
    union
    select e.from_type, e.from_id from public.space_edges e
     where e.owner_id = new.owner_id and e.to_type = node_type and e.to_id = node_id
  loop
    perform public.space_recount(new.owner_id, nb.t, nb.i);
  end loop;
  perform set_config('space.skip_updated_at', prev, true);
  return null;
end $$;

drop trigger if exists dua_artifacts_space_visibility on public.dua_artifacts;
create trigger dua_artifacts_space_visibility
  after update of deleted_at on public.dua_artifacts
  for each row when (old.deleted_at is distinct from new.deleted_at)
  execute function public.space_edges_node_visibility('artifact');
drop trigger if exists dua_memories_space_visibility on public.dua_memories;
create trigger dua_memories_space_visibility
  after update of deleted_at on public.dua_memories
  for each row when (old.deleted_at is distinct from new.deleted_at)
  execute function public.space_edges_node_visibility('memory');

revoke all on function public.space_node_live(uuid, text, text) from public, anon, authenticated;
revoke all on function public.space_degree(uuid, text, text) from public, anon, authenticated;
revoke all on function public.space_recount(uuid, text, text) from public, anon, authenticated;
revoke all on function public.space_edges_degree() from public, anon, authenticated;
revoke all on function public.space_edges_forget_node() from public, anon, authenticated;
revoke all on function public.space_edges_node_visibility() from public, anon, authenticated;

-- 5. Backfill --------------------------------------------------------------------------------------
set local space.skip_updated_at = 'on';
update public.dua_artifacts a
   set connection_count = case when a.deleted_at is null then public.space_degree(a.owner_id, 'artifact', a.artifact_id) else 0 end
 where a.connection_count is distinct from
       (case when a.deleted_at is null then public.space_degree(a.owner_id, 'artifact', a.artifact_id) else 0 end);
update public.dua_memories m
   set connection_count = case when m.deleted_at is null then public.space_degree(m.owner_id, 'memory', m.memory_id) else 0 end
 where m.connection_count is distinct from
       (case when m.deleted_at is null then public.space_degree(m.owner_id, 'memory', m.memory_id) else 0 end);
set local space.skip_updated_at = 'off';

-- 6. Graph rows ------------------------------------------------------------------------------------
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

revoke all on function public.space_graph(uuid, text, text, integer, integer) from public, anon;
grant execute on function public.space_graph(uuid, text, text, integer, integer) to authenticated, service_role;

-- 7. GET /api/graph --------------------------------------------------------------------------------
create or replace function public.space_graph_view(p_focus text, p_depth integer default 2, p_max_nodes integer default 300)
returns jsonb
language plpgsql stable security invoker set search_path = '' set statement_timeout = '3000ms' as $$
declare
  v_owner uuid := auth.uid();
  v_type text := split_part(coalesce(p_focus, ''), ':', 1);
  v_id text := substr(coalesce(p_focus, ''), length(split_part(coalesce(p_focus, ''), ':', 1)) + 2);
  v_nodes jsonb;
  v_keys text[];
  v_total integer;
  v_edges jsonb;
begin
  if v_owner is null then
    raise exception 'space_graph_view: sign in first' using errcode = '42501';
  end if;
  if v_type not in ('artifact', 'memory') or v_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' then
    return jsonb_build_object('nodes', '[]'::jsonb, 'edges', '[]'::jsonb, 'total_nodes', 0);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'node_type', g.node_type, 'label', g.label,
                                               'degree', g.degree, 'node_depth', g.node_depth) order by g.ord), '[]'::jsonb),
         coalesce(array_agg(g.node_type || ':' || g.id), '{}'::text[]),
         coalesce(max(g.total_nodes), 0)
    into v_nodes, v_keys, v_total
    from public.space_graph(v_owner, v_type, v_id, p_depth, p_max_nodes)
         with ordinality as g(id, node_type, label, degree, node_depth, total_nodes, ord);

  if jsonb_array_length(v_nodes) = 0 then
    return jsonb_build_object('nodes', v_nodes, 'edges', '[]'::jsonb, 'total_nodes', 0);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('from_type', e.from_type, 'from_id', e.from_id,
                                               'to_type', e.to_type, 'to_id', e.to_id, 'kind', e.kind,
                                               'weight', e.weight, 'created_at', e.created_at) order by e.rk), '[]'::jsonb)
    into v_edges
    from (
      select x.from_type, x.from_id, x.to_type, x.to_id, x.kind, x.weight, x.created_at,
             row_number() over (
               order by ((x.from_type = v_type and x.from_id = v_id) or (x.to_type = v_type and x.to_id = v_id)) desc,
                        x.weight desc, x.created_at desc, x.from_type, x.from_id, x.to_type, x.to_id, x.kind) as rk
        from public.space_edges x
       where x.owner_id = v_owner
         and (x.from_type || ':' || x.from_id) = any (v_keys)
         and (x.to_type || ':' || x.to_id) = any (v_keys)
    ) e
   where e.rk <= 601;

  return jsonb_build_object('nodes', v_nodes, 'edges', v_edges, 'total_nodes', v_total);
end $$;

revoke all on function public.space_graph_view(text, integer, integer) from public, anon;
grant execute on function public.space_graph_view(text, integer, integer) to authenticated, service_role;

notify pgrst, 'reload schema';

commit;
