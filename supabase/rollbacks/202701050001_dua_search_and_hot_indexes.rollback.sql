-- Rollback of 202701050001_dua_search_and_hot_indexes.sql.
-- Drops all search and hot-path indexes added by 202701050001 and restores the prior
-- public.agent_notes RLS policies from 202610160001_dua_agent_notes.sql.
-- Intentionally leaves the pg_trgm extension installed because other database objects may
-- depend on it. No data or API contract is changed.
-- Safe to run twice.

begin;

set local lock_timeout = '10s';

drop index if exists public.dua_memories_owner_unread_idx;
drop index if exists public.dua_memories_owner_source_conv_created_idx;
drop index if exists public.dua_workflow_executions_owner_updated_idx;
drop index if exists public.dua_memories_tags_gin_idx;
drop index if exists public.dua_conversations_title_trgm_idx;
drop index if exists public.dua_memories_tags_text_trgm_idx;
drop index if exists public.dua_memories_summary_trgm_idx;
drop index if exists public.dua_memories_topic_trgm_idx;
drop index if exists public.dua_memories_title_trgm_idx;
drop index if exists public.dua_artifacts_tags_text_trgm_idx;
drop index if exists public.dua_artifacts_title_trgm_idx;

drop policy if exists agent_notes_select on public.agent_notes;
create policy agent_notes_select on public.agent_notes
  for select to authenticated using (owner_id = auth.uid());

drop policy if exists agent_notes_insert on public.agent_notes;
create policy agent_notes_insert on public.agent_notes
  for insert to authenticated with check (owner_id = auth.uid());

drop policy if exists agent_notes_delete on public.agent_notes;
create policy agent_notes_delete on public.agent_notes
  for delete to authenticated using (owner_id = auth.uid());

notify pgrst, 'reload schema';

commit;
