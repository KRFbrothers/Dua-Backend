-- Rollback for 202701110001_dua_conversation_summaries.sql. Safe to run twice.
--
-- What it undoes: removes the chat summary table, its index and policies.
-- Data: every saved chat summary is deleted. The conversations and their messages stay; Dua AI only
-- sees the turns the app sends again.
-- Set DUA_ENABLE_CHAT_SUMMARY off on dua-ai-engine first. With it on and no table, the engine reads
-- nothing and saves nothing (it fails open), so chat still works.
--
-- Apply by the owner in the Supabase SQL Editor only after the switch is off.

begin;

set local lock_timeout = '10s';

drop table if exists public.dua_conversation_summaries;

notify pgrst, 'reload schema';

commit;
