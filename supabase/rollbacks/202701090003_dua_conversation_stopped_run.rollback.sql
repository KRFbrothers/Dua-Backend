-- Rollback of 202701090003_dua_conversation_stopped_run.sql.
-- Drops the last stopped run id of each conversation (and its update grant). Conversations and messages
-- are untouched. Until dua-api is rolled back too, Stop answers 503 and replies run to their end.
-- Safe to run twice.
begin;
set local lock_timeout = '10s';

alter table public.dua_conversations drop column if exists stopped_run_id;

notify pgrst, 'reload schema';

commit;
