-- Rollback for 202612190001_dua_agents_avatar.sql
--
-- Hand written. What it undoes: drops the `dua_agents_avatar_check` constraint and the `avatar` column.
--
-- Data: every agent goes back to the generated avatar. Chosen presets and uploaded pictures are lost
-- (they are stored nowhere else). The API treats a missing column as "no avatar" on reads, but an
-- avatar save then fails, so deploy the API that predates avatars first.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612190001_dua_agents_avatar.rollback.sql
--
-- Safe to run again: every object is dropped only if present.

begin;

alter table public.dua_agents drop constraint if exists dua_agents_avatar_check;
alter table public.dua_agents drop column if exists avatar;

commit;
