-- Rollback of 202612270001_dua_computers.sql.
-- Lossy: every linked computer and pending pair code is deleted; each Dua helper's token stops working.
-- Deploy code that no longer calls /api/computers* before running this, or those routes answer 502.
-- Safe to run twice.
begin;
set local lock_timeout = '10s';

drop table if exists public.dua_computers;

notify pgrst, 'reload schema';

commit;
