-- Space Phase 1 (Artifacts + Memories): soft delete, timestamptz row times, memory read state,
-- artifact tags and opened time, and keyset (cursor) pagination with a created_at guard.
--
-- Owner decision 2026-12-13 (Option A): extend the existing owner-scoped tables `dua_artifacts` and
-- `dua_memories` instead of adding `artifacts` / `memories`. No workspaces (AGENTS.md "Goal",
-- docs/MASTER_PLAN.md section 6) and no `visibility` column: every row stays private to its owner, and
-- the existing owner-only RLS policies (202611140002) cover every new column unchanged.
--
-- What it adds, on both tables unless named:
--   1. `created_at` / `updated_at` timestamptz, backfilled from `created_at_ms` / `updated_at_ms`,
--      then `not null default now()`. The `_ms` columns stay for the Android app and older writers.
--   2. `deleted_at` (soft delete). The API never returns a row whose `deleted_at` is set.
--   3. dua_artifacts: `opened_at`, `tags` (at most 10, same rule as memory tags). `saved` stays the
--      bookmark; no `is_bookmarked` column is added.
--      dua_memories: `read_at` (rows that exist today are backfilled as read, so the first launch does
--      not show every old memory as new) and `importance` 0-100, default 50.
--   4. `tags_text`: a stored generated copy of `tags` as one string, so the API can search tags
--      case-insensitively (`ilike`) through PostgREST.
--   5. Keyset indexes `(owner_id, created_at desc, <id> desc)` plus a shape guard on
--      `pg_indexes.indexdef`: `create index if not exists` matches on name only, so a same-named index
--      of the wrong shape would otherwise pass silently.
--   6. `public.space_guard_created_at()` (before update): `created_at` is immutable (SQLSTATE 23514)
--      unless `set local space.allow_created_at_change = on`; `updated_at := now()` when the trigger
--      argument is 'maintain_updated_at' and `space.skip_updated_at` is not 'on'. No per-row
--      BEGIN ... EXCEPTION block.
--
-- Existing writers are unaffected: none of them sets `created_at`, inserts take the defaults, and the
-- upsert in POST /api/artifacts|memories never lists `created_at`, so the guard never fires for them.
-- `updated_at` moves on every update (including a bookmark toggle); `updated_at_ms` still moves only
-- where the API sets it, so the old list order (updated_at_ms desc) is unchanged.
--
-- Safe to run again: every step is `if not exists`, `create or replace` or guarded.
-- Locks: one transaction. The generated columns rewrite both tables (a few hundred rows per owner).
-- Rollback: supabase/rollbacks/202612240001_dua_space_phase1.rollback.sql.

begin;

set local lock_timeout = '10s';

-- 1. Row times (timestamptz), backfilled from the _ms columns -------------------------------------
alter table public.dua_artifacts add column if not exists created_at timestamptz;
alter table public.dua_artifacts add column if not exists updated_at timestamptz;
alter table public.dua_memories add column if not exists created_at timestamptz;
alter table public.dua_memories add column if not exists updated_at timestamptz;

update public.dua_artifacts set created_at = to_timestamp(created_at_ms / 1000.0) where created_at is null;
update public.dua_artifacts set updated_at = to_timestamp(updated_at_ms / 1000.0) where updated_at is null;
update public.dua_memories set created_at = to_timestamp(created_at_ms / 1000.0) where created_at is null;
update public.dua_memories set updated_at = to_timestamp(updated_at_ms / 1000.0) where updated_at is null;

alter table public.dua_artifacts alter column created_at set default now(), alter column created_at set not null;
alter table public.dua_artifacts alter column updated_at set default now(), alter column updated_at set not null;
alter table public.dua_memories alter column created_at set default now(), alter column created_at set not null;
alter table public.dua_memories alter column updated_at set default now(), alter column updated_at set not null;

-- 2. Soft delete ----------------------------------------------------------------------------------
alter table public.dua_artifacts add column if not exists deleted_at timestamptz;
alter table public.dua_memories add column if not exists deleted_at timestamptz;

-- 3. Artifact and memory fields -------------------------------------------------------------------
alter table public.dua_artifacts add column if not exists opened_at timestamptz;
alter table public.dua_artifacts add column if not exists tags text[] not null default '{}';
alter table public.dua_memories add column if not exists importance integer not null default 50;

do $$
begin
  -- read_at: rows that exist when the column is first added count as read.
  if not exists (select 1 from information_schema.columns
                 where table_schema = 'public' and table_name = 'dua_memories' and column_name = 'read_at') then
    alter table public.dua_memories add column read_at timestamptz;
    update public.dua_memories set read_at = updated_at where read_at is null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_tags_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_tags_check check (cardinality(tags) <= 10);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_importance_check') then
    alter table public.dua_memories add constraint dua_memories_importance_check check (importance between 0 and 100);
  end if;
end $$;

-- 4. Case-insensitive tag search ------------------------------------------------------------------
-- array_to_string is only STABLE, so a generated column needs this IMMUTABLE wrapper (text[] in,
-- text out, no locale or setting involved).
create or replace function public.dua_space_tags_text(tags text[])
returns text language sql immutable parallel safe set search_path = '' as $$
  select coalesce(pg_catalog.array_to_string(tags, ' '), '')
$$;
revoke all on function public.dua_space_tags_text(text[]) from public, anon;
grant execute on function public.dua_space_tags_text(text[]) to authenticated, service_role;

alter table public.dua_artifacts add column if not exists tags_text text
  generated always as (public.dua_space_tags_text(tags)) stored;
alter table public.dua_memories add column if not exists tags_text text
  generated always as (public.dua_space_tags_text(tags)) stored;

-- 5. Keyset indexes and their shape guard ---------------------------------------------------------
-- WHERE owner_id = :me AND (created_at, id) < (:ca, :id) ORDER BY created_at DESC, id DESC
create index if not exists dua_artifacts_owner_created_id
  on public.dua_artifacts (owner_id, created_at desc, artifact_id desc);
create index if not exists dua_memories_owner_created_id
  on public.dua_memories (owner_id, created_at desc, memory_id desc);

do $$
declare
  expected constant text[][] := array[
    array['dua_artifacts_owner_created_id', '(owner_id, created_at DESC, artifact_id DESC)'],
    array['dua_memories_owner_created_id', '(owner_id, created_at DESC, memory_id DESC)']
  ];
  i int;
  def text;
begin
  for i in 1 .. array_length(expected, 1) loop
    select indexdef into def from pg_indexes
      where schemaname = 'public' and indexname = expected[i][1];
    if def is null then
      raise exception 'index % missing after create', expected[i][1];
    elsif position(expected[i][2] in def) = 0 then
      raise exception 'index % has wrong shape: %', expected[i][1], def
        using hint = 'drop index public.' || expected[i][1] || '; then run this migration again';
    end if;
  end loop;
end $$;

-- 6. created_at guard and updated_at upkeep -------------------------------------------------------
create or replace function public.space_guard_created_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.created_at is distinct from old.created_at then
    if coalesce(current_setting('space.allow_created_at_change', true), 'off') <> 'on' then
      raise exception 'created_at is immutable on %', tg_table_name
        using errcode = '23514',
              hint = 'Cursor pagination depends on a stable created_at. '
                     'For a deliberate backfill: set local space.allow_created_at_change = on';
    end if;
  end if;

  if coalesce(tg_argv[0], 'maintain_updated_at') = 'maintain_updated_at'
     and coalesce(current_setting('space.skip_updated_at', true), 'off') <> 'on' then
    new.updated_at := now();
  end if;

  return new;
end $$;
revoke all on function public.space_guard_created_at() from public, anon, authenticated;

drop trigger if exists dua_artifacts_guard_created_at on public.dua_artifacts;
create trigger dua_artifacts_guard_created_at
  before update on public.dua_artifacts
  for each row execute function public.space_guard_created_at('maintain_updated_at');

drop trigger if exists dua_memories_guard_created_at on public.dua_memories;
create trigger dua_memories_guard_created_at
  before update on public.dua_memories
  for each row execute function public.space_guard_created_at('maintain_updated_at');

notify pgrst, 'reload schema';

commit;
