-- Rollback for 202612310002_dua_team_runs.sql. Safe to run twice.
--
-- What it undoes: removes the owner-scoped team-run record table and its index and policies.
-- Data: every saved team-run metadata row is deleted; no chat messages are touched.
-- Deploy the previous API first. Team-run replies remain available if a best-effort insert cannot find the table.
--
-- Apply by the owner in the Supabase SQL Editor only after the API rollback.

begin;

set local lock_timeout = '10s';

drop table if exists public.dua_team_runs;

notify pgrst, 'reload schema';

commit;