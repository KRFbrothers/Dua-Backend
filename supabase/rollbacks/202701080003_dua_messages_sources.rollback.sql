-- Rollback of 202701080003_dua_messages_sources.sql.
-- Lossy: stored structured citation metadata in dua_messages.sources is dropped.
-- Messages themselves and their plain-text Sources footers are kept. Safe to run twice.
begin;
set local lock_timeout = '10s';

alter table public.dua_messages drop constraint if exists dua_messages_sources_check;
alter table public.dua_messages drop column if exists sources;

commit;
