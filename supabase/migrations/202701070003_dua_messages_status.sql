-- Persist partial assistant replies on stream end with status metadata.
--
-- Adds `dua_messages.status` ('completed' default, or 'partial' for interrupted assistant streams)
-- and grants `authenticated` column-level INSERT access to `status` (matching 202611260002's
-- narrowed INSERT grant). Existing rows default to 'completed'. Owner-only RLS policies and the
-- single-insert model (no UPDATE on content or status) stay unchanged.
-- Rollback: supabase/rollbacks/202701070003_dua_messages_status.rollback.sql
begin;
set local lock_timeout = '10s';

alter table public.dua_messages
  add column if not exists status text not null default 'completed';

alter table public.dua_messages
  drop constraint if exists dua_messages_status_check;

alter table public.dua_messages
  add constraint dua_messages_status_check
  check (status in ('completed', 'partial'));

-- 202611260002 narrowed authenticated INSERT on dua_messages to named columns.
-- Additive: existing column grants stay; no UPDATE grant is added.
grant insert (status) on public.dua_messages to authenticated;

notify pgrst, 'reload schema';

commit;
