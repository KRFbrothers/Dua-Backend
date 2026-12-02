-- Memory page edit history: every time the owner changes a memory page, the version it replaced is
-- kept, so an edit can be looked at again and put back.
--
-- What counts as an edit: a change to title, summary, body, tags or topic. A scope change is not a
-- page edit; `dua_memories_scope_history` (202611280005) already records those.
--
-- Shape: one row per replaced version, a copy of the page as it was before the update. The live
-- page stays in `dua_memories`. The API restores a version by writing its fields back to
-- `dua_memories`, so the restore itself is recorded and can be undone the same way.
--
-- Size: at most 30 versions per memory. The recorder deletes older ones after each insert. When a
-- memory row is deleted (by the owner, or by the prune in 202611140002 / 202612080001), its
-- versions go with it: a deleted memory leaves no copy of its text behind.
--
-- Writes: only the two security definer triggers below. The owner has a select policy and no
-- insert, update or delete grant, so a version cannot be forged or rewritten through PostgREST.
--
-- Idempotent: `if not exists`, `create or replace` and `drop ... if exists` throughout; no backfill,
-- because a memory that was never edited after this file has no earlier version to keep.
--
-- Rollback: `supabase/rollbacks/202612120001_dua_memory_versions.rollback.sql`.

begin;

-- ---------------------------------------------------------------------------
-- 1. The versions table
-- ---------------------------------------------------------------------------
-- `memory_id` is text, matching `dua_memories.memory_id`. No foreign key: `dua_memories` is keyed on
-- (owner_id, memory_id) and the delete trigger below removes versions with the memory instead.
create table if not exists public.dua_memory_versions (
  id bigint generated always as identity primary key,
  owner_id uuid not null,
  memory_id text not null check (char_length(memory_id) between 1 and 64),
  title text not null default '' check (char_length(title) <= 200),
  summary text not null default '' check (char_length(summary) <= 2000),
  body text not null default '' check (char_length(body) <= 20000),
  tags text[] not null default '{}' check (cardinality(tags) <= 10),
  topic text not null default '' check (char_length(topic) <= 40),
  -- `updated_at_ms` of the replaced version: when it was last saved.
  edited_at_ms bigint not null default 0,
  -- clock_timestamp(), not now(), so two edits in one transaction still order by time.
  recorded_at timestamptz not null default clock_timestamp()
);

comment on table public.dua_memory_versions is
  'Earlier versions of each memory page (title, summary, body, tags, topic), newest 30 per memory, written only by triggers on dua_memories.';

-- Newest first for one memory: the history list and the prune both read this.
create index if not exists dua_memory_versions_memory
  on public.dua_memory_versions (owner_id, memory_id, id desc);

-- ---------------------------------------------------------------------------
-- 2. Row level security
-- ---------------------------------------------------------------------------
alter table public.dua_memory_versions enable row level security;
revoke all on public.dua_memory_versions from public, anon;
grant select on public.dua_memory_versions to authenticated;
grant all on public.dua_memory_versions to service_role;

drop policy if exists dua_memory_versions_select_own on public.dua_memory_versions;
create policy dua_memory_versions_select_own on public.dua_memory_versions
  for select to authenticated using (owner_id = (select auth.uid()));

-- ---------------------------------------------------------------------------
-- 3. A version is never rewritten
-- ---------------------------------------------------------------------------
-- Update only. Deletes stay possible for the two triggers below (prune and memory delete).
create or replace function public.dua_memory_versions_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'dua_memory_versions rows cannot be changed';
end $$;
revoke all on function public.dua_memory_versions_immutable() from public, anon, authenticated;

drop trigger if exists dua_memory_versions_no_update on public.dua_memory_versions;
create trigger dua_memory_versions_no_update
  before update on public.dua_memory_versions
  for each row execute function public.dua_memory_versions_immutable();

-- ---------------------------------------------------------------------------
-- 4. The recorder
-- ---------------------------------------------------------------------------
-- `after update`, so it cannot change what the write returns. `security definer` because
-- `authenticated` has no insert grant on the versions table. Every name is schema qualified.
create or replace function public.dua_memory_versions_record()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.dua_memory_versions (owner_id, memory_id, title, summary, body, tags, topic, edited_at_ms)
  values (
    old.owner_id,
    old.memory_id,
    coalesce(old.title, ''),
    coalesce(old.summary, ''),
    coalesce(old.body, ''),
    coalesce(old.tags, '{}'),
    coalesce(old.topic, ''),
    coalesce(old.updated_at_ms, 0)
  );
  delete from public.dua_memory_versions v
  where v.owner_id = old.owner_id
    and v.memory_id = old.memory_id
    and v.id not in (
      select k.id from public.dua_memory_versions k
      where k.owner_id = old.owner_id and k.memory_id = old.memory_id
      order by k.id desc
      limit 30
    );
  return null;
end $$;
revoke all on function public.dua_memory_versions_record() from public, anon, authenticated;

drop trigger if exists dua_memory_versions_record on public.dua_memories;
create trigger dua_memory_versions_record
  after update of title, summary, body, tags, topic on public.dua_memories
  for each row
  when (old.title is distinct from new.title
     or old.summary is distinct from new.summary
     or old.body is distinct from new.body
     or old.tags is distinct from new.tags
     or old.topic is distinct from new.topic)
  execute function public.dua_memory_versions_record();

-- ---------------------------------------------------------------------------
-- 5. A deleted memory takes its versions with it
-- ---------------------------------------------------------------------------
create or replace function public.dua_memory_versions_forget()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_memory_versions v
  where v.owner_id = old.owner_id and v.memory_id = old.memory_id;
  return null;
end $$;
revoke all on function public.dua_memory_versions_forget() from public, anon, authenticated;

drop trigger if exists dua_memory_versions_forget on public.dua_memories;
create trigger dua_memory_versions_forget
  after delete on public.dua_memories
  for each row execute function public.dua_memory_versions_forget();

commit;
