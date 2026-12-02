-- Rollback for 202612090001_dua_team_templates.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the dua_team_templates table, which also drops its index and its select policy.
--
-- Data: every template row is deleted. Teams already created are ordinary groups (dua_conversations,
-- dua_conversation_agents, dua_conversation_members) with installed agent copies in dua_agents, so
-- they keep working; only browsing templates and creating a team from a template stop.
--
-- Deploy the previous Node API first (the one without /api/teams), or GET /api/teams/templates and
-- POST /api/teams with a templateSlug answer 503 because the table is gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612090001_dua_team_templates.rollback.sql
--
-- Safe to run again: the statement is `drop ... if exists`.

begin;

drop table if exists public.dua_team_templates cascade;

commit;
