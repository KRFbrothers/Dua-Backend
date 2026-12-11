-- Let "Delete my account" remove the owner's memory scope history (follow-up to 202612200001).
--
-- Problem: `dua_memories_scope_history` (`202611280005_dua_memories_scope_history.sql`) has no
-- foreign key on `owner_id`. Deleting an auth user cascades through `dua_memories`, but its history
-- rows stay behind: memory ids, scopes and source conversation ids of an account that no longer
-- exists, although `DELETE /api/account/delete` (`apps/api/src/core/account.mjs`) tells the user the
-- account's server data was deleted. The append-only guard `dua_memories_scope_history_no_update`
-- refuses every DELETE, so those rows cannot be cleared either.
--
-- Fix, same rule as `dua_task_events` in `202612200001_dua_task_events_account_delete.sql`:
--   1. Replace the guard function body only (the trigger is not recreated):
--      - UPDATE: always refused (unchanged).
--      - DELETE while the owner still exists in `auth.users`: refused (unchanged), for every role,
--        service_role and the SQL editor included.
--      - DELETE once the owner row is gone from `auth.users`: allowed. That is the foreign-key
--        cascade below, and the one-time cleanup in step 2.
--   2. Delete the rows already left behind by deleted accounts (owner not in `auth.users`). These
--      rows can only come from deleted accounts: every writer copies `owner_id` from `dua_memories`,
--      whose `owner_id` references `auth.users(id)`.
--   3. Add `owner_id references auth.users(id) on delete cascade`, so no new leftovers can appear.
--      The existing `dua_memories_scope_history_memory` index starts with `owner_id`, so the cascade
--      delete is indexed.
--
-- The history still outlives a deleted or pruned memory row: there is still no foreign key to
-- `dua_memories`, which is the purpose of the table. Only the account's own removal clears it.
--
-- Grants and RLS policies are unchanged. Idempotent: `create or replace function`, the cleanup finds
-- nothing on a second run, and the constraint is dropped if present before it is added.
--
-- Rollback: `supabase/rollbacks/202612210001_dua_memories_scope_history_account_delete.rollback.sql`.
-- It cannot bring back the rows step 2 deleted.

begin;

set local lock_timeout = '10s';

create or replace function public.dua_memories_scope_history_immutable()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' and not exists (
    select 1 from auth.users u where u.id = old.owner_id
  ) then
    return old;
  end if;
  raise exception 'dua_memories_scope_history is append-only';
end $$;

delete from public.dua_memories_scope_history h
where not exists (select 1 from auth.users u where u.id = h.owner_id);

alter table public.dua_memories_scope_history
  drop constraint if exists dua_memories_scope_history_owner_fk;
alter table public.dua_memories_scope_history
  add constraint dua_memories_scope_history_owner_fk
  foreign key (owner_id) references auth.users(id) on delete cascade;

commit;
