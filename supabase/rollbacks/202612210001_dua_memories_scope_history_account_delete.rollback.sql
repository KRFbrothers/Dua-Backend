-- Rollback for 202612210001_dua_memories_scope_history_account_delete.sql
--
-- Hand written. What it undoes: drops the foreign key `dua_memories_scope_history_owner_fk` and
-- restores the guard function body from `202611280005_dua_memories_scope_history.sql`, which
-- refuses every UPDATE and every DELETE.
--
-- Effect: deleting an account leaves its memory scope history behind again. No data is changed by
-- this file. The leftover rows the forward file deleted (owners already gone from `auth.users`) are
-- not restored.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612210001_dua_memories_scope_history_account_delete.rollback.sql
--
-- Safe to run again: `drop constraint if exists` and `create or replace function`.

begin;

set local lock_timeout = '10s';

alter table public.dua_memories_scope_history
  drop constraint if exists dua_memories_scope_history_owner_fk;

create or replace function public.dua_memories_scope_history_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'dua_memories_scope_history is append-only';
end $$;

commit;
