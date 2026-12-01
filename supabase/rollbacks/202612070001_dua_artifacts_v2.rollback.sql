-- Rollback for 202612070001_dua_artifacts_v2.sql
--
-- Hand written. The migration replaced one function, public.dua_artifacts_prune(); its previous body
-- is copied below from 202611140002_dua_artifacts_memories.sql (the newest-200 cap over every row).
--
-- What it undoes: the kind, saved, source, conversation_id and agent_id columns on public.dua_artifacts,
-- their constraints and the two partial indexes, and the saved-aware prune.
--
-- Data: the Saved bookmark, the kind, and the chat/agent link of every artifact are lost. Titles, urls,
-- sizes and every version in dua_artifact_versions stay. After this rollback the old prune can remove
-- rows that were saved, the next time the owner adds an artifact past 200.
--
-- Deploy the previous Node API and engine first (the ones without PUT /api/artifacts/:id and chat
-- auto-save), or those code paths answer 502 because the columns are gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612070001_dua_artifacts_v2.rollback.sql
--
-- Safe to run again: every statement is `if exists` or `create or replace`.

begin;

drop index if exists public.dua_artifacts_owner_saved;
drop index if exists public.dua_artifacts_owner_conversation;

alter table public.dua_artifacts drop constraint if exists dua_artifacts_conversation_fk;
alter table public.dua_artifacts drop constraint if exists dua_artifacts_agent_id_check;
alter table public.dua_artifacts drop constraint if exists dua_artifacts_source_check;
alter table public.dua_artifacts drop constraint if exists dua_artifacts_kind_check;

alter table public.dua_artifacts drop column if exists agent_id;
alter table public.dua_artifacts drop column if exists conversation_id;
alter table public.dua_artifacts drop column if exists source;
alter table public.dua_artifacts drop column if exists saved;
alter table public.dua_artifacts drop column if exists kind;

create or replace function public.dua_artifacts_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_artifacts where owner_id = new.owner_id and artifact_id in (
    select artifact_id from public.dua_artifacts where owner_id = new.owner_id order by updated_at_ms desc, artifact_id offset 200);
  return null;
end $$;
revoke all on function public.dua_artifacts_prune() from public, anon, authenticated;

commit;
