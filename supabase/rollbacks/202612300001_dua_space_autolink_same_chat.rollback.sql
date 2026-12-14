-- Rollback for 202612300001_dua_space_autolink_same_chat.sql (Space Graph auto-link).
-- Lives in supabase/rollbacks/ so supabase db push never applies it. Safe to run twice.
--
-- Drops the two after-insert triggers and the two functions, so new saves stop making links. The links
-- already made stay (kind 'same_chat' in public.space_edges). To remove them as well, run once:
--   delete from public.space_edges where kind = 'same_chat';
-- (the degree trigger recounts connection_count). That line is not run here on purpose: a link may be one
-- the owner wants to keep.
-- Order: run this before the 202612250001 rollback (that one drops space_edges and its helpers).

begin;

set local lock_timeout = '10s';

drop trigger if exists dua_artifacts_space_autolink on public.dua_artifacts;
drop trigger if exists dua_memories_space_autolink on public.dua_memories;
drop function if exists public.space_autolink_after_save();
drop function if exists public.space_autolink_chat(uuid, text, text, uuid, timestamptz);

notify pgrst, 'reload schema';

commit;
