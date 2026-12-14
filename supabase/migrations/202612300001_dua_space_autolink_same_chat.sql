-- Space Graph auto-link (owner decision 2026-12-14, "Auto link"): when an artifact or a memory is saved from a
-- chat, link it to the up to 5 newest live items of the SAME chat and the SAME owner, with link kind
-- 'same_chat'. Forward only: 202612250001 (space_edges) is applied and never edited (AGENTS.md 4.11).
--
-- Why a trigger and no code change: every save path ends in one INSERT into dua_artifacts or dua_memories (the
-- engine tools save_space_artifact / save_space_memory and save_chat_artifact, the API autosave and POST
-- /api/artifacts|memories). A trigger covers all of them with no change to a table, route, SSE event or tool.
--   * artifact: source = 'chat' and conversation_id set (the chat that produced it).
--   * memory: source_conversation_id set and source_type 'chat' (or empty), not forgotten.
-- The kill switches DISABLE_ARTIFACT_AUTOSAVE / DISABLE_MEMORY_AUTOSAVE stop the save itself, so no row is
-- inserted and no link is made. They are environment variables of the services and cannot be read in SQL.
--
-- What it adds:
--   1. public.space_autolink_chat(owner, type, id, conversation, before): inserts the links and returns how many
--      were new. The candidates are the owner's live (deleted_at is null) artifacts (conversation_id) and memories
--      (source_conversation_id, not forgotten) of that chat, never the item itself, newest first (created_at desc,
--      id desc, type), at most 5. "before" (a timestamp) keeps only older items; the trigger passes null (the new
--      row is the newest), the backfill passes the row's created_at. Link: from the new item to the older one, kind
--      'same_chat', weight 1. Idempotent: on conflict do nothing on the unique edge key, and no link when the same
--      pair already has a same_chat link the other way round. Security definer (the owner's token cannot write
--      space_edges for a stranger), owner-scoped on every read, never callable through the API.
--   2. public.space_autolink_after_save(): the after-insert trigger function. The link work runs in its own
--      BEGIN ... EXCEPTION block: if linking fails for any reason the save still succeeds and a WARNING with the
--      item id and SQLSTATE (no title, no text) goes to the Postgres log.
--   3. Triggers dua_artifacts_space_autolink and dua_memories_space_autolink (after insert, per row).
--   4. A backfill for the rows that exist today (about one artifact, no memory in prod): each live chat item in
--      created_at order is linked to the up to 5 newest older items of its chat. Safe to run again.
--
-- Degree upkeep is unchanged: trg_space_edges_degree recounts connection_count for both ends of each new link.
-- Safe to run again: create or replace, drop trigger if exists, on conflict do nothing.
-- Needs 202612250001 (space_edges) and 202612290001 (source_type, forgotten); it refuses to run without them.
-- Rollback: supabase/rollbacks/202612300001_dua_space_autolink_same_chat.rollback.sql (keeps the links already made).

begin;

set local lock_timeout = '10s';

do $$
begin
  if to_regclass('public.space_edges') is null then
    raise exception 'apply 202612250001_dua_space_graph.sql first';
  end if;
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'dua_memories' and column_name = 'source_type')
     or not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = 'dua_memories' and column_name = 'forgotten') then
    raise exception 'apply 202612290001_dua_memories_forget_source.sql first';
  end if;
end $$;

-- 1. The linker ------------------------------------------------------------------------------------
create or replace function public.space_autolink_chat(
  p_owner uuid, p_type text, p_id text, p_conversation uuid, p_before timestamptz default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  made integer;
begin
  if p_owner is null or p_id is null or p_conversation is null or p_type not in ('artifact', 'memory') then
    return 0;
  end if;
  if not public.space_node_live(p_owner, p_type, p_id) then
    return 0;
  end if;
  with candidates as (
    select 'artifact'::text as t, a.artifact_id as nid, a.created_at as created
      from public.dua_artifacts a
     where a.owner_id = p_owner and a.conversation_id = p_conversation and a.deleted_at is null
       and not (p_type = 'artifact' and a.artifact_id = p_id)
    union all
    select 'memory'::text, m.memory_id, m.created_at
      from public.dua_memories m
     where m.owner_id = p_owner and m.source_conversation_id = p_conversation
       and m.deleted_at is null and not m.forgotten
       and not (p_type = 'memory' and m.memory_id = p_id)
  ),
  newest as (
    select c.t, c.nid from candidates c
     where p_before is null or c.created < p_before
     order by c.created desc, c.nid desc, c.t
     limit 5
  ),
  ins as (
    insert into public.space_edges (owner_id, from_type, from_id, to_type, to_id, kind, weight)
    select p_owner, p_type, p_id, n.t, n.nid, 'same_chat', 1
      from newest n
     where not exists (select 1 from public.space_edges r
                        where r.owner_id = p_owner and r.kind = 'same_chat'
                          and r.from_type = n.t and r.from_id = n.nid and r.to_type = p_type and r.to_id = p_id)
    on conflict (owner_id, from_type, from_id, to_type, to_id, kind) do nothing
    returning 1
  )
  select count(*)::integer into made from ins;
  return made;
end $$;

-- 2. The trigger function: a failed link never fails the save ---------------------------------------------
-- tg_argv[0] is the node type; the id column is read through to_jsonb so one function serves both tables.
create or replace function public.space_autolink_after_save()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  node_type text := tg_argv[0];
  j jsonb := to_jsonb(new);
  node_id text := j ->> (case when tg_argv[0] = 'artifact' then 'artifact_id' else 'memory_id' end);
  conversation text := j ->> (case when tg_argv[0] = 'artifact' then 'conversation_id' else 'source_conversation_id' end);
begin
  begin
    perform public.space_autolink_chat(new.owner_id, node_type, node_id, conversation::uuid, null);
  exception when others then
    raise warning 'space_autolink: % % not linked (SQLSTATE %)', node_type, node_id, sqlstate;
  end;
  return null;
end $$;

-- 3. Triggers ----------------------------------------------------------------------------------------
drop trigger if exists dua_artifacts_space_autolink on public.dua_artifacts;
create trigger dua_artifacts_space_autolink
  after insert on public.dua_artifacts
  for each row when (new.source = 'chat' and new.conversation_id is not null and new.deleted_at is null)
  execute function public.space_autolink_after_save('artifact');

drop trigger if exists dua_memories_space_autolink on public.dua_memories;
create trigger dua_memories_space_autolink
  after insert on public.dua_memories
  for each row when (new.source_conversation_id is not null and coalesce(new.source_type, 'chat') = 'chat'
                     and new.deleted_at is null and not new.forgotten)
  execute function public.space_autolink_after_save('memory');

revoke all on function public.space_autolink_chat(uuid, text, text, uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.space_autolink_after_save() from public, anon, authenticated;

-- 4. Backfill ----------------------------------------------------------------------------------------
-- Oldest first, so each item links to the older items of its chat. Prod has about one artifact and no memory.
do $backfill$
declare
  x record;
begin
  for x in
    select a.owner_id, 'artifact'::text as t, a.artifact_id as nid, a.conversation_id as conv, a.created_at as created
      from public.dua_artifacts a
     where a.source = 'chat' and a.conversation_id is not null and a.deleted_at is null
    union all
    select m.owner_id, 'memory'::text, m.memory_id, m.source_conversation_id, m.created_at
      from public.dua_memories m
     where m.source_conversation_id is not null and coalesce(m.source_type, 'chat') = 'chat'
       and m.deleted_at is null and not m.forgotten
    order by created, nid
  loop
    perform public.space_autolink_chat(x.owner_id, x.t, x.nid, x.conv, x.created);
  end loop;
end $backfill$;

notify pgrst, 'reload schema';

commit;
