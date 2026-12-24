-- Rollback of 202701060001_dua_conversation_search_archive.sql.
-- Drops the owner-scoped message search RPC, the generated content_tsv column and GIN index
-- on public.dua_messages, and the archived_at column and partial index on public.dua_conversations.
-- Dropping archived_at also revokes the column-level update grant cleanly on repeated runs.
-- Conversations and messages themselves are untouched.
-- Safe to run twice.

begin;

set local lock_timeout = '10s';

drop function if exists public.dua_search_messages(text, boolean, integer, integer);
drop index if exists public.dua_messages_content_tsv_gin_idx;
alter table public.dua_messages drop column if exists content_tsv;

drop index if exists public.dua_conversations_owner_active_recent;
alter table public.dua_conversations drop column if exists archived_at;

notify pgrst, 'reload schema';

commit;
