-- Remove the workspace phases 1-3 (202612150001, 202612150002, 202612150003). Owner decision
-- 2026-12-07: no per-user workspaces. One shared friend circle (`dua_members`, owner + 20 friends);
-- private chats, messages, memories, usage, device tokens and notifications stay on `owner_id`.
-- Those three files were already applied live, so this is a forward fix; they stay in the repo.
--
-- What it removes:
--   1. On the 28 owner-scoped tables: the `<table>_set_workspace_id` trigger and the `workspace_id`
--      column (its foreign key and index go with it).
--   2. Functions `dua_set_workspace_id`, `dua_ensure_owner_workspace`, `dua_workspace_role`,
--      `dua_is_dua_ai_owner`, `dua_ai_owner`. Nothing in the API calls them; the Dua AI owner check
--      lives in the API (`isDuaAiOwner`, `DUA_AI_OWNER_USER_ID`).
--   3. Tables `dua_workspace_members` and `dua_workspaces` with every row.
--
-- Untouched: every `owner_id` column, policy, foreign key and row in the 28 tables, and `dua_members`.
-- The live API never read or wrote workspaces, so nothing a user sees changes.
--
-- Safe on a database where 150001-150003 never ran: every step is `if exists`.
-- Locks: one transaction; dropping a column is a catalog change. A lock timeout applies nothing:
-- run it again.
--
-- Rollback: `supabase/rollbacks/202612160001_dua_workspaces_remove.rollback.sql`.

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
drop function if exists public.dua_ensure_owner_workspace(uuid);
drop table if exists public.dua_workspace_members;
drop table if exists public.dua_workspaces;
drop function if exists public.dua_workspace_role(uuid);
drop function if exists public.dua_is_dua_ai_owner();
drop function if exists public.dua_ai_owner();

commit;
