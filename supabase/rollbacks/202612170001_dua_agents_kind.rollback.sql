-- Rollback for 202612170001_dua_agents_kind.sql
--
-- Hand written. What it undoes: drops the `dua_agents_team_idx` index, the two check constraints
-- and the `kind` column.
--
-- Data: every agent becomes a plain agent of its owner again. Team agents stay in the owner's own
-- list; friends stop seeing them. Deploy the API that predates team agents first, or the API just
-- shows no team agents (it treats a missing column as "no team agents").
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612170001_dua_agents_kind.rollback.sql
--
-- Safe to run again: every object is dropped only if present.

begin;

drop index if exists public.dua_agents_team_idx;
alter table public.dua_agents drop constraint if exists dua_agents_official_personal_check;
alter table public.dua_agents drop constraint if exists dua_agents_kind_check;
alter table public.dua_agents drop column if exists kind;

commit;
