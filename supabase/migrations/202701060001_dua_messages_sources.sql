-- Structured web citation metadata on assistant messages (`dua_messages.sources`).
--
-- Stores `{ sources, queries, citations }` JSONB for web-grounded assistant replies so clients can render
-- source snippets, executed search queries, and inline citation spans on reloaded threads without parsing
-- plain-text `Sources:` footers. Null for user messages, non-web replies, and older rows.
--
-- Rollback: supabase/rollbacks/202701060001_dua_messages_sources.rollback.sql
begin;
set local lock_timeout = '10s';

alter table public.dua_messages add column if not exists sources jsonb;
alter table public.dua_messages drop constraint if exists dua_messages_sources_check;
alter table public.dua_messages add constraint dua_messages_sources_check
  check (
    sources is null
    or (jsonb_typeof(sources) = 'object' and octet_length(sources::text) <= 65536)
  );
-- 202611260002 narrowed authenticated INSERT on dua_messages to named columns.
-- Both the Node API and Python engine save assistant replies with the owner's token under RLS,
-- so `sources` needs its own additive column INSERT grant. Existing grants stay untouched.
grant insert (sources) on public.dua_messages to authenticated;

commit;
