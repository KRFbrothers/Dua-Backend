-- Rollback for 202701080001_dua_message_versions_edit.sql.
-- Safe to run twice. Does not delete messages or remove pinned/pinned_at grants or policies.
begin;
set local lock_timeout = '10s';

drop trigger if exists dua_messages_sync_preview_delete on public.dua_messages;
drop trigger if exists dua_messages_sync_preview_update on public.dua_messages;
drop function if exists public.dua_messages_sync_conversation_preview();

drop table if exists public.dua_message_versions;

revoke update (content, model, token_count, usage) on public.dua_messages from authenticated;
alter table public.dua_messages drop column if exists edited_at;

notify pgrst, 'reload schema';
commit;
