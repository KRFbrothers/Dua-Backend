-- Rollback for supabase/migrations/202701060002_dua_computer_read_claim_rpcs.sql.
-- Safe to run twice. Computers routes fall back to the multi-call REST path on 404.

begin;
set local lock_timeout = '10s';

drop function if exists public.dua_computer_heartbeat_and_claim(text, text[], timestamptz);
drop function if exists public.dua_computer_claim_reads(text, timestamptz);

notify pgrst, 'reload schema';

commit;
