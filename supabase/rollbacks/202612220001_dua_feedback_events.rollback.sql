-- Rollback of 202612220001_dua_feedback_events.sql.
-- Lossy: every feedback row and every stored dua_messages.trace_id is dropped. Messages themselves are kept.
-- Deploy code that no longer calls /api/messages/:id/feedback or writes trace_id before running this.
begin;
set local lock_timeout = '10s';

drop table if exists public.dua_feedback_events;
alter table public.dua_messages drop constraint if exists dua_messages_id_owner_key;
alter table public.dua_messages drop constraint if exists dua_messages_trace_id_check;
alter table public.dua_messages drop column if exists trace_id;

commit;
