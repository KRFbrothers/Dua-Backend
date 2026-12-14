-- Unified Single Memory (202612290001): add `forgotten`, `forgotten_at`, `source_type` and `source_label`
-- columns to `public.dua_memories`.
--
-- Supports:
--   - `POST /api/memories/:id/forget` marking a memory forgotten immediately without losing the fact text
--     so auto-extraction can skip re-saving the same fact with zero model calls.
--   - Showing "how Dua knows this" provenance (`source_type`: 'chat' | 'task', `source_label`: chat or task title).
--
-- Safe to run again: every step uses `if not exists` or `pg_constraint` checks.
-- Rollback: supabase/rollbacks/202612290001_dua_memories_forget_source.rollback.sql.

begin;

set local lock_timeout = '10s';

alter table public.dua_memories add column if not exists forgotten boolean not null default false;
alter table public.dua_memories add column if not exists forgotten_at timestamptz;
alter table public.dua_memories add column if not exists source_type text;
alter table public.dua_memories add column if not exists source_label text not null default '';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_source_type_check') then
    alter table public.dua_memories add constraint dua_memories_source_type_check
      check (source_type is null or source_type in ('chat', 'task'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_memories_source_label_check') then
    alter table public.dua_memories add constraint dua_memories_source_label_check
      check (char_length(source_label) <= 200);
  end if;
end $$;

create index if not exists dua_memories_owner_active_idx
  on public.dua_memories (owner_id, updated_at_ms desc)
  where deleted_at is null and forgotten is false;

notify pgrst, 'reload schema';

commit;
