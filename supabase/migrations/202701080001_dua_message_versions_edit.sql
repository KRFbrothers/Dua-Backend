-- Linear prompt edit-and-truncate and versioned assistant replies.
--
-- 1. `dua_messages.edited_at`: records when a user prompt was edited or an assistant reply was
--    regenerated in place.
-- 2. Column-level `update` grant on `dua_messages` (`content`, `edited_at`, `model`, `token_count`,
--    `usage`) for `authenticated`, guarded by the owner-only `dua_messages_update_own` RLS policy.
-- 3. `dua_message_versions`: stores archived and regenerated versions of an assistant reply (capped
--    at 20 per message by the API), linked to `dua_messages (id, owner_id)` with `on delete cascade`
--    so deleting or truncating a message deletes its versions too.
-- 4. `dua_messages_sync_conversation_preview`: after-update (of `content`) and after-delete triggers
--    on `dua_messages` so `dua_conversations.last_message_preview` and `last_message_at` stay
--    accurate after edits, truncation, message deletion, regeneration, or version selection.
--
-- Rollback: supabase/rollbacks/202701080001_dua_message_versions_edit.rollback.sql
begin;
set local lock_timeout = '10s';

-- 1. Add edited_at and column-level update grants on dua_messages.
alter table public.dua_messages add column if not exists edited_at timestamptz;

grant update (content, edited_at, model, token_count, usage) on public.dua_messages to authenticated;
drop policy if exists dua_messages_update_own on public.dua_messages;
create policy dua_messages_update_own on public.dua_messages
  for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- Ensure composite unique key exists for the foreign key below (added in 202612220001).
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'dua_messages_id_owner_key'
       and conrelid = 'public.dua_messages'::regclass
  ) then
    alter table public.dua_messages add constraint dua_messages_id_owner_key unique (id, owner_id);
  end if;
end $$;

-- 2. Create dua_message_versions for versioned assistant replies.
create table if not exists public.dua_message_versions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  message_id uuid not null,
  version_number integer not null check (version_number >= 1),
  content text not null check (char_length(content) <= 200000),
  model text check (model is null or char_length(model) between 1 and 120),
  token_count integer check (token_count is null or token_count >= 0),
  usage jsonb check (usage is null or (jsonb_typeof(usage) = 'object' and pg_column_size(usage) <= 8192)),
  trace_id text check (trace_id is null or trace_id ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default now(),
  unique (owner_id, message_id, version_number),
  foreign key (message_id, owner_id) references public.dua_messages (id, owner_id) on delete cascade
);

create index if not exists dua_message_versions_message_idx
  on public.dua_message_versions (owner_id, message_id, version_number asc);

alter table public.dua_message_versions enable row level security;
revoke all on public.dua_message_versions from public, anon, authenticated;
grant select, insert, delete on public.dua_message_versions to authenticated;
grant select, insert, update, delete on public.dua_message_versions to service_role;

drop policy if exists dua_message_versions_select_own on public.dua_message_versions;
create policy dua_message_versions_select_own on public.dua_message_versions
  for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists dua_message_versions_insert_own on public.dua_message_versions;
create policy dua_message_versions_insert_own on public.dua_message_versions
  for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists dua_message_versions_delete_own on public.dua_message_versions;
create policy dua_message_versions_delete_own on public.dua_message_versions
  for delete to authenticated using (owner_id = (select auth.uid()));

-- 3. Keep conversation preview and last_message_at accurate after edits, truncation, or version switches.
create or replace function public.dua_messages_sync_conversation_preview()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_conv_id uuid;
  v_owner_id uuid;
  v_latest record;
begin
  if tg_op = 'DELETE' then
    v_conv_id := old.conversation_id;
    v_owner_id := old.owner_id;
  else
    v_conv_id := new.conversation_id;
    v_owner_id := new.owner_id;
  end if;

  select m.content, m.created_at
    into v_latest
    from public.dua_messages m
   where m.conversation_id = v_conv_id
     and m.owner_id = v_owner_id
   order by m.created_at desc, m.id desc
   limit 1;

  if found then
    update public.dua_conversations c
       set last_message_at = v_latest.created_at,
           last_message_preview = left(regexp_replace(v_latest.content, '\s+', ' ', 'g'), 200)
     where c.id = v_conv_id and c.owner_id = v_owner_id;
  else
    update public.dua_conversations c
       set last_message_at = c.created_at,
           last_message_preview = ''
     where c.id = v_conv_id and c.owner_id = v_owner_id;
  end if;
  return null;
end $$;
revoke all on function public.dua_messages_sync_conversation_preview() from public, anon, authenticated;

drop trigger if exists dua_messages_sync_preview_update on public.dua_messages;
create trigger dua_messages_sync_preview_update
  after update of content on public.dua_messages
  for each row
  when (old.content is distinct from new.content)
  execute function public.dua_messages_sync_conversation_preview();

drop trigger if exists dua_messages_sync_preview_delete on public.dua_messages;
create trigger dua_messages_sync_preview_delete
  after delete on public.dua_messages
  for each row
  execute function public.dua_messages_sync_conversation_preview();

notify pgrst, 'reload schema';
commit;
