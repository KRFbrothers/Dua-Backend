-- Rollback of 202612230001_dua_messages_pin_delete.sql.
-- Messages themselves are kept; only pinned flags, timestamps, and update/delete grants/policies are removed.
begin;
set local lock_timeout = '10s';

drop policy if exists dua_messages_delete_own on public.dua_messages;
revoke delete on public.dua_messages from authenticated;
drop policy if exists dua_messages_update_own on public.dua_messages;
revoke update on public.dua_messages from authenticated;
drop index if exists public.dua_messages_conversation_pinned;
alter table public.dua_messages drop column if exists pinned_at;
alter table public.dua_messages drop column if exists pinned;

notify pgrst, 'reload schema';
commit;
