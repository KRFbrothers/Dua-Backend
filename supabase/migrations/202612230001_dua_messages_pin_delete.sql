-- Phase 2B message actions: per-message pin/unpin and delete on dua_messages.
-- Owner-only (`owner_id = auth.uid()`): shared-group members keep select and insert only
-- (`202612020001_dua_conversation_members.sql`: members cannot rename, pin, delete, or add agents).
-- Rollback: supabase/rollbacks/202612230001_dua_messages_pin_delete.rollback.sql
begin;
set local lock_timeout = '10s';

alter table public.dua_messages add column if not exists pinned boolean not null default false;
alter table public.dua_messages add column if not exists pinned_at timestamptz;
create index if not exists dua_messages_conversation_pinned
  on public.dua_messages (conversation_id, pinned, created_at)
  where pinned = true;

grant update (pinned, pinned_at) on public.dua_messages to authenticated;
drop policy if exists dua_messages_update_own on public.dua_messages;
create policy dua_messages_update_own on public.dua_messages
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

grant delete on public.dua_messages to authenticated;
drop policy if exists dua_messages_delete_own on public.dua_messages;
create policy dua_messages_delete_own on public.dua_messages
  for delete to authenticated
  using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';
commit;
