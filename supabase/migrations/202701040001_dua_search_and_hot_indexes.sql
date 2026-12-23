-- Search, workflow history, auto-link, unread-count indexes and agent_notes RLS initplan fix.
--
-- Eliminates unindexed sequential scans on growing personal tables without changing any API
-- contract, column, table, or applied migration (AGENTS.md 4.11):
--   1. Enables pg_trgm (resolving gin_trgm_ops cleanly whether pg_trgm lives in public or
--      Supabase's extensions schema) and adds partial GIN trigram indexes for wildcard ilike
--      search on dua_artifacts (title, tags_text), dua_memories (title, topic, summary,
--      tags_text), and dua_conversations (title).
--   2. Adds a partial GIN index on dua_memories (tags) for tags=cs containment filters.
--   3. Adds B-tree indexes for dua_workflow_executions (owner_id, updated_at desc),
--      space_autolink_chat on dua_memories (owner_id, source_conversation_id, created_at desc),
--      and unreadCount on dua_memories (owner_id, memory_id) where unread.
--   4. Recreates agent_notes_select, agent_notes_insert, and agent_notes_delete on
--      public.agent_notes using owner_id = (select auth.uid()) so Postgres evaluates auth.uid()
--      once per statement (InitPlan) instead of per row.
--
-- Safe to run again: every step uses `if not exists` or `drop policy if exists`.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701040001_dua_search_and_hot_indexes.rollback.sql.

begin;

set local lock_timeout = '10s';
set local search_path = public, extensions;

create extension if not exists pg_trgm;

-- 1. Partial GIN trigram indexes for wildcard ilike search ----------------------------------------
create index if not exists dua_artifacts_title_trgm_idx
  on public.dua_artifacts using gin (title gin_trgm_ops)
  where deleted_at is null;

create index if not exists dua_artifacts_tags_text_trgm_idx
  on public.dua_artifacts using gin (tags_text gin_trgm_ops)
  where deleted_at is null;

create index if not exists dua_memories_title_trgm_idx
  on public.dua_memories using gin (title gin_trgm_ops)
  where deleted_at is null and forgotten is not true;

create index if not exists dua_memories_topic_trgm_idx
  on public.dua_memories using gin (topic gin_trgm_ops)
  where deleted_at is null and forgotten is not true;

create index if not exists dua_memories_summary_trgm_idx
  on public.dua_memories using gin (summary gin_trgm_ops)
  where deleted_at is null and forgotten is not true;

create index if not exists dua_memories_tags_text_trgm_idx
  on public.dua_memories using gin (tags_text gin_trgm_ops)
  where deleted_at is null and forgotten is not true;

create index if not exists dua_conversations_title_trgm_idx
  on public.dua_conversations using gin (title gin_trgm_ops);

-- 2. Partial GIN index for memory tag containment (tags=cs) ---------------------------------------
create index if not exists dua_memories_tags_gin_idx
  on public.dua_memories using gin (tags)
  where deleted_at is null and forgotten is not true;

-- 3. Hot-path B-tree indexes (workflow history, auto-link, unread count) --------------------------
create index if not exists dua_workflow_executions_owner_updated_idx
  on public.dua_workflow_executions (owner_id, updated_at desc);

create index if not exists dua_memories_owner_source_conv_created_idx
  on public.dua_memories (owner_id, source_conversation_id, created_at desc)
  where source_conversation_id is not null and deleted_at is null and not forgotten;

create index if not exists dua_memories_owner_unread_idx
  on public.dua_memories (owner_id, memory_id)
  where deleted_at is null and forgotten is not true and read_at is null;

-- 4. agent_notes RLS initplan fix: evaluate auth.uid() once per statement -------------------------
drop policy if exists agent_notes_select on public.agent_notes;
create policy agent_notes_select on public.agent_notes
  for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists agent_notes_insert on public.agent_notes;
create policy agent_notes_insert on public.agent_notes
  for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists agent_notes_delete on public.agent_notes;
create policy agent_notes_delete on public.agent_notes
  for delete to authenticated using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;
