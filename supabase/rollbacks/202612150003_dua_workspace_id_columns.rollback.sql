-- Rollback for 202612150003_dua_workspace_id_columns.sql
--
-- Hand written. For each of the 28 tables: drops the `<table>_set_workspace_id` trigger and the
-- `workspace_id` column (its foreign key and index go with it). Then drops `dua_set_workspace_id`.
--
-- Order: run before the 202612150002 and 202612150001 rollbacks. Only valid while no later phase
-- reads `workspace_id` (no workspace policy, no `not null`).
--
-- Data: the `workspace_id` values only; they can be recomputed from `owner_id` by applying the
-- forward file again. No other column or row is touched.
--
-- Apply with: paste into the Supabase SQL Editor (never `supabase db push`). Safe to run twice.

begin;

set local lock_timeout = '10s';

do $$
declare t text;
begin
  foreach t in array array[
    'agent_notes', 'dua_agent_instructions', 'dua_agent_skills', 'dua_agent_triggers', 'dua_agents',
    'dua_artifact_comments', 'dua_artifact_shares', 'dua_artifact_versions', 'dua_artifacts',
    'dua_cloud_snapshots', 'dua_conversation_agents', 'dua_conversations', 'dua_daily_usage',
    'dua_device_tokens', 'dua_imagine_usage', 'dua_memories', 'dua_memories_scope_history',
    'dua_memory_versions', 'dua_messages', 'dua_notifications', 'dua_task_events', 'dua_tasks',
    'dua_voice_sessions', 'dua_voice_usage', 'dua_workflow_automation', 'dua_workflow_credentials',
    'dua_workflow_executions', 'dua_workflow_runs'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop trigger if exists %I on public.%I', t || '_set_workspace_id', t);
      execute format('alter table public.%I drop column if exists workspace_id', t);
    end if;
  end loop;
end $$;

drop function if exists public.dua_set_workspace_id();

commit;
