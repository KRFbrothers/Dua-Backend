-- Memory pages: a memory becomes a small page with a body, tags and a topic.
--
-- What it adds to public.dua_memories (all defaulted, so old rows and the old API keep working):
--   body   markdown the owner writes on the memory page, up to 20000 characters. Empty by default.
--   tags   up to 10 short labels. Each one is checked by the API (1 to 30 characters, letters,
--          digits, space, `_`, `.`, `-`); the database only caps the count.
--   topic  one short subject that groups memories ("Dua app", "Health"), up to 40 characters.
--          Empty means no topic yet. Chat auto-capture fills it for new memories; old rows stay empty.
--
-- It also replaces public.dua_memories_prune() so the newest-200 cap only removes memories with an
-- empty body: a page the owner wrote is never pruned by a flood of auto-captured facts.
-- RLS is unchanged: the existing owner-only policies cover the new columns.
-- dua_memories_scope_history is untouched: its trigger fires only on scope and source_conversation_id.
--
-- Rollback: supabase/rollbacks/202612080001_dua_memory_pages.rollback.sql.
-- Run once in the Supabase SQL Editor. Safe to run again.

begin;

alter table public.dua_memories add column if not exists body text not null default '';
alter table public.dua_memories add column if not exists tags text[] not null default '{}';
alter table public.dua_memories add column if not exists topic text not null default '';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_body_check') then
    alter table public.dua_memories add constraint dua_memories_body_check
      check (char_length(body) <= 20000);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_tags_check') then
    alter table public.dua_memories add constraint dua_memories_tags_check
      check (cardinality(tags) <= 10);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_topic_check') then
    alter table public.dua_memories add constraint dua_memories_topic_check
      check (char_length(topic) <= 40 and topic = btrim(topic));
  end if;
end $$;

-- Topic chips and the topic filter read (owner_id, topic).
create index if not exists dua_memories_owner_topic
  on public.dua_memories (owner_id, topic, updated_at_ms desc);

create or replace function public.dua_memories_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_memories where owner_id = new.owner_id and memory_id in (
    select memory_id from public.dua_memories
    where owner_id = new.owner_id and body = ''
    order by updated_at_ms desc, memory_id offset 200);
  return null;
end $$;
revoke all on function public.dua_memories_prune() from public, anon, authenticated;

commit;
