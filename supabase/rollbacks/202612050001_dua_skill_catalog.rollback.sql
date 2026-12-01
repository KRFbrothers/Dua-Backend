-- Rollback for 202612050001_dua_skill_catalog.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the dua_skill_catalog table, which also drops its two indexes and its select policy.
--
-- Data: every catalog row is deleted. Skills a user already installed are copies in their own
-- dua_agent_skills rows, so they keep working in chat; only browsing, preview and new installs stop.
--
-- Deploy the previous Node API first (the one without /api/skills/catalog and /api/skills/install),
-- or those routes answer 503 because the table is gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612050001_dua_skill_catalog.rollback.sql
--
-- Safe to run again: the statement is `drop ... if exists`.

begin;

drop table if exists public.dua_skill_catalog cascade;

commit;
