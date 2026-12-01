-- Rollback for 202612080001_dua_memory_pages.sql
--
-- Hand written. The migration replaced one function, public.dua_memories_prune(); its previous body
-- is copied below from 202611140002_dua_artifacts_memories.sql (the newest-200 cap over every row).
--
-- What it undoes: the body, tags and topic columns on public.dua_memories, their constraints and the
-- topic index, and the body-aware prune.
--
-- Data: every memory page body, every tag and every topic is lost. Titles, summaries, categories,
-- scopes and the scope history stay. After this rollback the old prune can remove a memory the owner
-- wrote a page for, the next time a memory is added past 200.
--
-- Deploy the previous Node API first (the one without body, tags, topic and GET /api/memories/topics),
-- or those code paths answer 502 because the columns are gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612080001_dua_memory_pages.rollback.sql
--
-- Safe to run again: every statement is `if exists` or `create or replace`.

begin;

drop index if exists public.dua_memories_owner_topic;

alter table public.dua_memories drop constraint if exists dua_memories_topic_check;
alter table public.dua_memories drop constraint if exists dua_memories_tags_check;
alter table public.dua_memories drop constraint if exists dua_memories_body_check;

alter table public.dua_memories drop column if exists topic;
alter table public.dua_memories drop column if exists tags;
alter table public.dua_memories drop column if exists body;

create or replace function public.dua_memories_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_memories where owner_id = new.owner_id and memory_id in (
    select memory_id from public.dua_memories where owner_id = new.owner_id order by updated_at_ms desc, memory_id offset 200);
  return null;
end $$;
revoke all on function public.dua_memories_prune() from public, anon, authenticated;

commit;
