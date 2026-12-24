-- Rollback of 202701060001_dua_messages_status.sql.
-- Lossy: drops dua_messages.status (completed vs partial marker). Message content is untouched.
-- Safe to run twice. Deploy code that no longer selects dua_messages.status before running this.
begin;
set local lock_timeout = '10s';

alter table public.dua_messages
  drop constraint if exists dua_messages_status_check;

alter table public.dua_messages
  drop column if exists status;

notify pgrst, 'reload schema';

commit;
