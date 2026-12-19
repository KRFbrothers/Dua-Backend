-- Chat channels: topic threads the owner keeps apart (Design, Email Checker, Daily Planning), in groups,
-- plus one "Everything" channel, and the rules Dua saves for a channel (owner decision 2026-12-19).
--
-- What it does: creates two owner-scoped tables. dua_chat_channels marks one of the owner's conversations
-- as a channel (group, icon key, colour key, subtitle; at most one Everything channel per owner).
-- dua_chat_channel_rules holds the rules saved for a channel ("only important mails, skip ads"). Both
-- follow their conversation: deleting the conversation deletes its channel and its rules. Memory stays
-- one shared pool; nothing here separates or copies memories, messages or tasks.
--
-- Order: the owner applies this file before deploying the API code that reads /api/chat-channels.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701020001_dua_chat_channels.rollback.sql.

begin;

set local lock_timeout = '10s';

create table public.dua_chat_channels (
  conversation_id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  group_name text check (group_name is null or char_length(group_name) between 1 and 40),
  icon text not null default 'chat' check (icon ~ '^[a-z0-9_]{1,32}$'),
  color text not null default 'clay' check (color ~ '^[a-z]{1,16}$'),
  subtitle text not null default '' check (char_length(subtitle) <= 120),
  is_everything boolean not null default false,
  created_at timestamptz not null default now(),
  unique (conversation_id, owner_id),
  foreign key (conversation_id, owner_id) references public.dua_conversations (id, owner_id)
    on delete cascade
);

create unique index dua_chat_channels_one_everything on public.dua_chat_channels (owner_id) where is_everything;
create index dua_chat_channels_owner_created_at on public.dua_chat_channels (owner_id, created_at);

alter table public.dua_chat_channels enable row level security;
revoke all on public.dua_chat_channels from public, anon, authenticated;
grant select, insert, delete on public.dua_chat_channels to authenticated;
grant update (group_name, icon, color, subtitle) on public.dua_chat_channels to authenticated;

create policy dua_chat_channels_select_own on public.dua_chat_channels
  for select to authenticated using (owner_id = (select auth.uid()));
create policy dua_chat_channels_insert_own on public.dua_chat_channels
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy dua_chat_channels_update_own on public.dua_chat_channels
  for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy dua_chat_channels_delete_own on public.dua_chat_channels
  for delete to authenticated using (owner_id = (select auth.uid()));

create table public.dua_chat_channel_rules (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  conversation_id uuid not null,
  rule text not null check (char_length(rule) between 1 and 2000),
  created_at timestamptz not null default now(),
  foreign key (conversation_id, owner_id) references public.dua_chat_channels (conversation_id, owner_id)
    on delete cascade
);

create index dua_chat_channel_rules_channel_created_at
  on public.dua_chat_channel_rules (conversation_id, created_at);

alter table public.dua_chat_channel_rules enable row level security;
revoke all on public.dua_chat_channel_rules from public, anon, authenticated;
grant select, insert, delete on public.dua_chat_channel_rules to authenticated;

create policy dua_chat_channel_rules_select_own on public.dua_chat_channel_rules
  for select to authenticated using (owner_id = (select auth.uid()));
create policy dua_chat_channel_rules_insert_own on public.dua_chat_channel_rules
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy dua_chat_channel_rules_delete_own on public.dua_chat_channel_rules
  for delete to authenticated using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;
