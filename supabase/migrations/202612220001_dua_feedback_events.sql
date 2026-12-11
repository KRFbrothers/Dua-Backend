-- Phase 1 feedback capture: thumbs up/down and regenerate on an assistant reply, joinable to engine logs.
--
-- 1. `dua_messages.trace_id`: the W3C trace id (32 lowercase hex) of the engine request that wrote an
--    assistant reply. The engine fills it on agent replies (`agent_context.save_conversation_message`), so
--    a thumbs-down can be matched to that request's `skill_router.shadow` and model log rows. Null for
--    every older row and for replies that did not come from an engine trace.
-- 2. `dua_messages_id_owner_key`: unique (id, owner_id), only as the target of the composite foreign key
--    below. `id` is already the primary key, so this never rejects an existing row.
-- 3. `dua_feedback_events`: append-only signals. The owner inserts and reads their own rows; nobody
--    updates them, and only service_role deletes. The composite foreign key means a row can only point at
--    a message with the same owner_id (FK checks bypass RLS), and it disappears with that message, its
--    conversation or the account (`on delete cascade`). The latest thumbs_* row is the current rating;
--    thumbs_cleared undoes a rating.
--
-- Read and written only by `POST/GET /api/messages/:id/feedback` (`apps/api/src/core/feedback.mjs`),
-- which admits only the AI owner. No message text is stored here.
-- Rollback: supabase/rollbacks/202612220001_dua_feedback_events.rollback.sql
begin;
set local lock_timeout = '10s';

alter table public.dua_messages add column if not exists trace_id text;
alter table public.dua_messages drop constraint if exists dua_messages_trace_id_check;
alter table public.dua_messages add constraint dua_messages_trace_id_check
  check (trace_id is null or trace_id ~ '^[0-9a-f]{32}$');
-- 202611260002 narrowed the authenticated INSERT on dua_messages to named columns. The engine saves agent
-- replies with the owner's token, so trace_id needs its own column grant. Additive: the other grants stay.
grant insert (trace_id) on public.dua_messages to authenticated;

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conname = 'dua_messages_id_owner_key' and conrelid = 'public.dua_messages'::regclass) then
    alter table public.dua_messages add constraint dua_messages_id_owner_key unique (id, owner_id);
  end if;
end $$;

create table if not exists public.dua_feedback_events (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  message_id uuid not null,
  kind text not null check (kind in ('thumbs_up', 'thumbs_down', 'thumbs_cleared', 'regenerate')),
  created_at timestamptz not null default now(),
  foreign key (message_id, owner_id) references public.dua_messages (id, owner_id) on delete cascade
);
create index if not exists dua_feedback_events_message_created
  on public.dua_feedback_events (message_id, created_at desc);
create index if not exists dua_feedback_events_owner_created
  on public.dua_feedback_events (owner_id, created_at desc);

alter table public.dua_feedback_events enable row level security;
revoke all on public.dua_feedback_events from public, anon, authenticated;
grant select, insert on public.dua_feedback_events to authenticated;
grant select, insert, delete on public.dua_feedback_events to service_role;

drop policy if exists dua_feedback_events_select_own on public.dua_feedback_events;
create policy dua_feedback_events_select_own on public.dua_feedback_events
  for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists dua_feedback_events_insert_own on public.dua_feedback_events;
create policy dua_feedback_events_insert_own on public.dua_feedback_events
  for insert to authenticated with check (owner_id = (select auth.uid()));

commit;
