-- Rollback for 202701100001_dua_adk_owner_usage.sql.
-- Drops dua_adk.owner_usage. Loses only the saved daily token counts; the engine goes back to counting
-- in the memory of each instance and logs a warning. No engine rollback is needed. Safe to run twice.
begin;
set local lock_timeout = '10s';

drop table if exists dua_adk.owner_usage;

commit;
