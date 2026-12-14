-- Rollback for 202612290001_dua_memories_forget_source.sql. Safe to run twice.

begin;

set local lock_timeout = '10s';

drop index if exists public.dua_memories_owner_active_idx;

alter table public.dua_memories
  drop constraint if exists dua_memories_source_type_check,
  drop constraint if exists dua_memories_source_label_check;

alter table public.dua_memories
  drop column if exists forgotten,
  drop column if exists forgotten_at,
  drop column if exists source_type,
  drop column if exists source_label;

notify pgrst, 'reload schema';

commit;
