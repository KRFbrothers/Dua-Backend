-- Rollback for 202612120001_dua_memory_versions.sql
--
-- Hand written. Takes both triggers off `dua_memories`, drops the three functions and the
-- `dua_memory_versions` table. `dua_memories` itself is not touched: every live page stays as it is.
--
-- Data: every earlier version of every memory page is deleted. The current pages are kept.
--
-- Deploy the previous Node API first, or GET /api/memories/:id/versions and
-- POST /api/memories/:id/restore answer 502 because the table is gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612120001_dua_memory_versions.rollback.sql
--
-- Safe to run again: every statement is `drop ... if exists`.

begin;

-- 1. Stop recording and forgetting. Triggers go before the functions they call.
drop trigger if exists dua_memory_versions_record on public.dua_memories;
drop trigger if exists dua_memory_versions_forget on public.dua_memories;

-- 2. The guard on the versions table.
drop trigger if exists dua_memory_versions_no_update on public.dua_memory_versions;

-- 3. The functions this migration created.
drop function if exists public.dua_memory_versions_record();
drop function if exists public.dua_memory_versions_forget();
drop function if exists public.dua_memory_versions_immutable();

-- 4. The table. Its index and select policy go with it.
drop table if exists public.dua_memory_versions;

commit;
