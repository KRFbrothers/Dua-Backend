-- The owner's Stop for a running reply (`dua_conversations.stopped_run_id`).
--
-- The app sends its own `runId` with a chat request, and Stop writes that id here through
-- POST /api/conversations/:id/stop. The process writing the reply (dua-api or dua-ai-engine, any
-- instance) polls the value and ends the run it names. An id, not a time: an older Stop can never end
-- a newer reply. Null until the first Stop; only the last stopped run is kept.
--
-- The existing owner-only RLS policies of dua_conversations decide who reads and writes it.
-- Safe to run again. Apply by the owner in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701090003_dua_conversation_stopped_run.rollback.sql
begin;
set local lock_timeout = '10s';

alter table public.dua_conversations add column if not exists stopped_run_id uuid;
grant update (stopped_run_id) on public.dua_conversations to authenticated;

notify pgrst, 'reload schema';

commit;
