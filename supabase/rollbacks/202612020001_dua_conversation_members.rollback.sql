-- Rollback for 202612020001_dua_conversation_members.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the four member policies, the helper function, the members table and the
-- dua_messages.sender_id column. The owner policies were never changed, so owners keep everything.
--
-- Data loss: every group membership is deleted, so members lose access to groups they did not create.
-- Who wrote each group message (sender_id) is deleted; the message text stays, owned by the group owner.
--
-- Deploy the previous Node API first (the one without /members routes), or group routes answer 503.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612020001_dua_conversation_members.rollback.sql
--
-- Safe to run again: every statement is `drop ... if exists`.

begin;

drop policy if exists dua_messages_insert_member on public.dua_messages;
drop policy if exists dua_messages_select_member on public.dua_messages;
drop policy if exists dua_conversations_select_member on public.dua_conversations;
drop policy if exists dua_conversation_members_select on public.dua_conversation_members;
drop table if exists public.dua_conversation_members;
drop function if exists public.dua_is_conversation_member(uuid);
alter table public.dua_messages drop column if exists sender_id;

commit;
