-- Rollback of 202701030001_dua_computer_reads.sql.
-- Lossy only for reads still waiting (at most a few seconds old); results are never kept.
-- Deploy code that no longer calls /api/computers/:id/files or /api/computers/reads* before running
-- this, or those routes answer 502. dua_computers and its linked computers stay.
-- Safe to run twice.
begin;
set local lock_timeout = '10s';

drop table if exists public.dua_computer_reads;

notify pgrst, 'reload schema';

commit;
