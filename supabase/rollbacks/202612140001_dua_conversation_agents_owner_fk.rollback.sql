-- Rollback for 202612140001_dua_conversation_agents_owner_fk.sql
--
-- Hand written. What it undoes:
--   1. Drops the composite foreign key `dua_conversation_agents_conversation_owner_fk`.
--   2. Puts the insert policy back to the 202611190004 version (`owner_id = auth.uid()` only).
--
-- Data: the forward file deleted rows whose `owner_id` was not the conversation's owner. Those rows
-- were never written by the API and never read by dispatch, and they are not restored here.
--
-- Warning: after this rollback the gap described in the forward file is open again.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612140001_dua_conversation_agents_owner_fk.rollback.sql
--
-- Safe to run again: the constraint is dropped only if present and the policy is dropped and created.

begin;

alter table public.dua_conversation_agents drop constraint if exists dua_conversation_agents_conversation_owner_fk;

drop policy if exists dua_conversation_agents_insert_own on public.dua_conversation_agents;
create policy dua_conversation_agents_insert_own on public.dua_conversation_agents
  for insert to authenticated with check (owner_id = (select auth.uid()));

commit;
