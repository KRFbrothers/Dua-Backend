-- Remove the friends part (owner decision, 2026-12-15): friend sign-in invites and the friend circle
-- (dua_invites, dua_members), people in group chats (dua_conversation_members, dua_messages.sender_id),
-- 1:1 DMs (dua_conversations.kind, dm_user_a, dm_user_b) and Space shares and comments
-- (dua_artifact_shares, dua_artifact_comments). Agent group chats and agent teams stay:
-- dua_conversations, dua_messages and dua_conversation_agents keep every other column and row.
--
-- RUN BY HAND in the Supabase SQL Editor, and ONLY AFTER the API (dua-api) and the engine
-- (dua-ai-engine) from the "Delete friends part from API and engine (owner-only sign in)" PR are
-- deployed and tested. Older code still reads these tables and columns and fails once they are gone.
-- TAKE A BACKUP FIRST. Deleted rows cannot be brought back: the rollback re-creates empty tables only.
-- Never `supabase db push` (SUPABASE.md).
--
-- What it does, in this order, in one transaction:
--   a. Deletes DM conversations (kind = 'dm') and friend-group conversations (agent_id =
--      'friend-group'); their messages go with them by cascade. Skipped when dua_conversations.kind
--      no longer exists (for example on a second run). Agent team chats that had people in them are
--      NOT deleted: they only lose their people list (step d).
--   b. The statements of supabase/rollbacks/202612100001_dua_artifact_shares.rollback.sql.
--   c. The statements of supabase/rollbacks/202612030001_dua_direct_messages.rollback.sql.
--   d. The statements of supabase/rollbacks/202612020001_dua_conversation_members.rollback.sql.
--   e. The statements of supabase/rollbacks/202612010001_dua_friend_invites.rollback.sql.
-- Steps b to e are copied unchanged from those files.
--
-- Safe to run twice: every step is `if exists`. A lock timeout applies nothing: run it again.
--
-- Rollback: supabase/rollbacks/202701010001_dua_remove_friends.rollback.sql (empty tables only).

begin;

set local lock_timeout = '10s';

-- a. DM and friend-group conversations.
do $$
begin
  if exists (select 1 from information_schema.columns
              where table_schema = 'public' and table_name = 'dua_conversations' and column_name = 'kind') then
    execute $sql$delete from public.dua_conversations where kind = 'dm' or agent_id = 'friend-group'$sql$;
  end if;
end $$;

-- b. 202612100001_dua_artifact_shares.rollback.sql
drop policy if exists dua_artifact_versions_select_shared on public.dua_artifact_versions;
drop policy if exists dua_artifacts_select_shared on public.dua_artifacts;
drop table if exists public.dua_artifact_comments cascade;
drop table if exists public.dua_artifact_shares cascade;
drop function if exists public.dua_can_read_artifact(uuid, text);

-- c. 202612030001_dua_direct_messages.rollback.sql
drop trigger if exists dua_conversation_members_dm_guard on public.dua_conversation_members;
drop function if exists public.dua_conversation_members_dm_guard();
drop policy if exists dua_conversations_insert_chat_only on public.dua_conversations;
alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair_unique;
alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair;
alter table public.dua_conversations drop column if exists dm_user_b;
alter table public.dua_conversations drop column if exists dm_user_a;
alter table public.dua_conversations drop column if exists kind;

-- d. 202612020001_dua_conversation_members.rollback.sql
drop policy if exists dua_messages_insert_member on public.dua_messages;
drop policy if exists dua_messages_select_member on public.dua_messages;
drop policy if exists dua_conversations_select_member on public.dua_conversations;
drop policy if exists dua_conversation_members_select on public.dua_conversation_members;
drop table if exists public.dua_conversation_members;
drop function if exists public.dua_is_conversation_member(uuid);
alter table public.dua_messages drop column if exists sender_id;

-- e. 202612010001_dua_friend_invites.rollback.sql
drop function if exists public.dua_redeem_invite(text, uuid, text, integer);
drop table if exists public.dua_members;
drop table if exists public.dua_invites;

commit;
