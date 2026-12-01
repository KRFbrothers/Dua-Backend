-- Rollback for 202612060001_dua_agent_catalog.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the dua_agent_catalog table, which also drops its two indexes and its select policy.
--
-- Data: every catalog row is deleted. Agents a user already installed are copies in their own
-- dua_agents rows, so their chats keep working; only browsing, preview and new installs stop.
--
-- Deploy the previous Node API first (the one without /api/agents/catalog and /api/agents/install),
-- or those routes answer 503 because the table is gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612060001_dua_agent_catalog.rollback.sql
--
-- Safe to run again: the statement is `drop ... if exists`.

begin;

drop table if exists public.dua_agent_catalog cascade;

commit;
