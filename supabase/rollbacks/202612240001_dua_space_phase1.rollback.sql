-- Rollback of 202612240001_dua_space_phase1.sql.
-- Removes the created_at guard, the keyset indexes, the tag-search column and function, and every
-- column the forward file added. dua_memories.tags (202612080001) and every _ms column stay.
--
-- Lossy, on purpose: rows the owner soft-deleted (deleted_at set) are deleted for real first, so a
-- rollback never brings a deleted artifact or memory back into the app. The memory history trigger
-- (dua_memory_versions_forget) removes their versions. Read state, importance, artifact tags and
-- opened times are dropped. Roll back the API first: the Space list, PATCH and read routes need these
-- columns. Safe to run twice: every step is `if exists` or guarded.
begin;
set local lock_timeout = '10s';

drop trigger if exists dua_artifacts_guard_created_at on public.dua_artifacts;
drop trigger if exists dua_memories_guard_created_at on public.dua_memories;
drop function if exists public.space_guard_created_at();

do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'dua_artifacts' and column_name = 'deleted_at') then
    delete from public.dua_artifacts where deleted_at is not null;
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'dua_memories' and column_name = 'deleted_at') then
    delete from public.dua_memories where deleted_at is not null;
  end if;
end $$;

drop index if exists public.dua_artifacts_owner_created_id;
drop index if exists public.dua_memories_owner_created_id;

alter table public.dua_artifacts drop column if exists tags_text;
alter table public.dua_memories drop column if exists tags_text;
drop function if exists public.dua_space_tags_text(text[]);

alter table public.dua_artifacts drop constraint if exists dua_artifacts_tags_check;
alter table public.dua_memories drop constraint if exists dua_memories_importance_check;

alter table public.dua_artifacts
  drop column if exists tags,
  drop column if exists opened_at,
  drop column if exists deleted_at,
  drop column if exists updated_at,
  drop column if exists created_at;
alter table public.dua_memories
  drop column if exists importance,
  drop column if exists read_at,
  drop column if exists deleted_at,
  drop column if exists updated_at,
  drop column if exists created_at;

notify pgrst, 'reload schema';
commit;
