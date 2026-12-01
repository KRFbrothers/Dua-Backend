-- Rollback for 202612030001_dua_direct_messages.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the members trigger and its function, the chat-only insert policy, the pair
-- constraints and the kind, dm_user_a and dm_user_b columns.
--
-- Data: every DM stays as an ordinary two-person group (the conversation, its member row and its
-- messages are kept). Only the "this is a DM" marker and the one-DM-per-pair rule are lost, so the
-- person who started a DM could then add more people to it.
--
-- Deploy the previous Node API first (the one without /api/conversations/dms), or every conversation
-- read answers 502 because it selects the dropped columns.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612030001_dua_direct_messages.rollback.sql
--
-- Safe to run again: every statement is `drop ... if exists`.

begin;

drop trigger if exists dua_conversation_members_dm_guard on public.dua_conversation_members;
drop function if exists public.dua_conversation_members_dm_guard();
drop policy if exists dua_conversations_insert_chat_only on public.dua_conversations;
alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair_unique;
alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair;
alter table public.dua_conversations drop column if exists dm_user_b;
alter table public.dua_conversations drop column if exists dm_user_a;
alter table public.dua_conversations drop column if exists kind;

commit;
