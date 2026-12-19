-- Rollback for 202701020001_dua_chat_channels.sql. Safe to run twice.
--
-- What it undoes: removes the chat channel tables, their indexes and policies.
-- Data: every channel mark and every saved channel rule is deleted. The conversations and their
-- messages stay; a channel becomes an ordinary chat again.
-- Deploy the previous API first, or /api/chat-channels answers 503.
--
-- Apply by the owner in the Supabase SQL Editor only after the API rollback.

begin;

set local lock_timeout = '10s';

drop table if exists public.dua_chat_channel_rules;
drop table if exists public.dua_chat_channels;

notify pgrst, 'reload schema';

commit;
