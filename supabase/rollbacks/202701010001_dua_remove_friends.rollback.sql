-- Rollback for 202701010001_dua_remove_friends.sql
--
-- Hand written. It re-creates, EMPTY, what the forward file dropped, copied from the four original
-- migrations (in their original order):
--   1. supabase/migrations/202612010001_dua_friend_invites.sql       (dua_invites, dua_members, dua_redeem_invite)
--   2. supabase/migrations/202612020001_dua_conversation_members.sql (dua_conversation_members,
--      dua_messages.sender_id, dua_is_conversation_member, the four member policies)
--   3. supabase/migrations/202612030001_dua_direct_messages.sql      (dua_conversations.kind, dm_user_a,
--      dm_user_b, the pair constraints, the chat-only insert policy, the DM guard trigger)
--   4. supabase/migrations/202612100001_dua_artifact_shares.sql      (dua_artifact_shares,
--      dua_artifact_comments, dua_can_read_artifact, the shared read policies)
-- Only guards were added so it is safe to run twice: `if not exists`, `create or replace`, and
-- `drop ... if exists` right before each policy, constraint and trigger is created again.
--
-- THIS BRINGS BACK EMPTY TABLES ONLY, NEVER THE DELETED DATA: invites, friends, group members, DMs,
-- message senders, shares and comments deleted by the forward file are gone (restore them from the
-- backup taken before it ran). The old friend code (the API and engine from before the "Delete friends
-- part" PR) must be deployed again before any of this is useful; the current code never reads it.
--
-- Apply with: paste into the Supabase SQL Editor (never `supabase db push`).

begin;

-- 1. 202612010001_dua_friend_invites.sql
create table if not exists public.dua_invites (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_by uuid references auth.users(id) on delete set null,
  used_at timestamptz,
  revoked_at timestamptz
);

create table if not exists public.dua_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null check (char_length(email) between 3 and 254),
  invite_id uuid references public.dua_invites(id) on delete set null,
  joined_at timestamptz not null default now()
);

alter table public.dua_invites enable row level security;
alter table public.dua_members enable row level security;
revoke all on public.dua_invites from public, anon, authenticated;
revoke all on public.dua_members from public, anon, authenticated;
grant all on public.dua_invites to service_role;
grant all on public.dua_members to service_role;

create or replace function public.dua_redeem_invite(p_code_hash text, p_user uuid, p_email text, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
 v_invite uuid;
begin
 if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' or p_user is null
    or p_email is null or p_limit is null or p_limit < 1 then
  return jsonb_build_object('ok', false, 'reason', 'invalid');
 end if;
 if exists (select 1 from public.dua_members where user_id = p_user) then
  return jsonb_build_object('ok', true, 'reason', 'already_member');
 end if;
 select id into v_invite from public.dua_invites
  where code_hash = p_code_hash and used_at is null and revoked_at is null
    and expires_at > pg_catalog.now()
  for update;
 if v_invite is null then
  return jsonb_build_object('ok', false, 'reason', 'invalid');
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('public.dua_members'));
 if (select count(*) from public.dua_members) >= p_limit then
  return jsonb_build_object('ok', false, 'reason', 'full');
 end if;
 insert into public.dua_members (user_id, email, invite_id)
  values (p_user, pg_catalog.lower(p_email), v_invite);
 update public.dua_invites set used_by = p_user, used_at = pg_catalog.now() where id = v_invite;
 return jsonb_build_object('ok', true, 'reason', 'joined');
end;
$$;

revoke all on function public.dua_redeem_invite(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.dua_redeem_invite(text, uuid, text, integer) to service_role;

-- 2. 202612020001_dua_conversation_members.sql
create table if not exists public.dua_conversation_members (
  conversation_id uuid not null references public.dua_conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index if not exists dua_conversation_members_user on public.dua_conversation_members (user_id);

alter table public.dua_messages add column if not exists sender_id uuid default auth.uid() references auth.users(id) on delete set null;

create or replace function public.dua_is_conversation_member(conversation uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.dua_conversation_members m
     where m.conversation_id = conversation and m.user_id = (select auth.uid())
  );
$$;
revoke all on function public.dua_is_conversation_member(uuid) from public, anon;
grant execute on function public.dua_is_conversation_member(uuid) to authenticated, service_role;

alter table public.dua_conversation_members enable row level security;
revoke all on public.dua_conversation_members from public, anon, authenticated;
grant select on public.dua_conversation_members to authenticated;
grant all on public.dua_conversation_members to service_role;

drop policy if exists dua_conversation_members_select on public.dua_conversation_members;
create policy dua_conversation_members_select on public.dua_conversation_members for select to authenticated
  using (
    public.dua_is_conversation_member(conversation_id)
    or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
  );

drop policy if exists dua_conversations_select_member on public.dua_conversations;
create policy dua_conversations_select_member on public.dua_conversations for select to authenticated
  using (public.dua_is_conversation_member(id));

drop policy if exists dua_messages_select_member on public.dua_messages;
create policy dua_messages_select_member on public.dua_messages for select to authenticated
  using (public.dua_is_conversation_member(conversation_id));

drop policy if exists dua_messages_insert_member on public.dua_messages;
create policy dua_messages_insert_member on public.dua_messages for insert to authenticated
  with check (
    role = 'user'
    and sender_id = (select auth.uid())
    and public.dua_is_conversation_member(conversation_id)
  );

-- 3. 202612030001_dua_direct_messages.sql
alter table public.dua_conversations
  add column if not exists kind text not null default 'chat' check (kind in ('chat', 'dm')),
  add column if not exists dm_user_a uuid,
  add column if not exists dm_user_b uuid;

alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair;
alter table public.dua_conversations add constraint dua_conversations_dm_pair check (
  (kind = 'chat' and dm_user_a is null and dm_user_b is null)
  or (kind = 'dm' and dm_user_a is not null and dm_user_b is not null and dm_user_a < dm_user_b
      and owner_id in (dm_user_a, dm_user_b))
);

-- A plain (not partial) unique constraint so PostgREST on_conflict=dm_user_a,dm_user_b can use it.
alter table public.dua_conversations drop constraint if exists dua_conversations_dm_pair_unique;
alter table public.dua_conversations add constraint dua_conversations_dm_pair_unique unique (dm_user_a, dm_user_b);

drop policy if exists dua_conversations_insert_chat_only on public.dua_conversations;
create policy dua_conversations_insert_chat_only on public.dua_conversations as restrictive
  for insert to authenticated with check (kind = 'chat');

create or replace function public.dua_conversation_members_dm_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  c record;
begin
  select kind, owner_id, dm_user_a, dm_user_b into c from public.dua_conversations where id = new.conversation_id;
  if c.kind = 'dm' and (new.user_id = c.owner_id or new.user_id not in (c.dm_user_a, c.dm_user_b)) then
    raise exception 'A DM has exactly two people.' using errcode = 'check_violation';
  end if;
  return new;
end $$;
revoke all on function public.dua_conversation_members_dm_guard() from public, anon, authenticated;

drop trigger if exists dua_conversation_members_dm_guard on public.dua_conversation_members;
create trigger dua_conversation_members_dm_guard before insert or update on public.dua_conversation_members
  for each row execute function public.dua_conversation_members_dm_guard();

-- 4. 202612100001_dua_artifact_shares.sql
create table if not exists public.dua_artifact_shares (
  owner_id uuid not null default auth.uid(),
  artifact_id text not null,
  conversation_id uuid not null references public.dua_conversations(id) on delete cascade,
  shared_at timestamptz not null default now(),
  primary key (owner_id, artifact_id, conversation_id),
  foreign key (owner_id, artifact_id) references public.dua_artifacts(owner_id, artifact_id) on delete cascade
);
create index if not exists dua_artifact_shares_conversation on public.dua_artifact_shares (conversation_id, shared_at desc);

create or replace function public.dua_can_read_artifact(p_owner uuid, p_artifact text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_owner = (select auth.uid()) or exists (
    select 1 from public.dua_artifact_shares s
     where s.owner_id = p_owner and s.artifact_id = p_artifact
       -- The sharer must still be in that conversation: leaving or being removed ends the share.
       and (
         exists (select 1 from public.dua_conversation_members m
                  where m.conversation_id = s.conversation_id and m.user_id = s.owner_id)
         or exists (select 1 from public.dua_conversations c
                     where c.id = s.conversation_id and c.owner_id = s.owner_id)
       )
       and (
         exists (select 1 from public.dua_conversation_members m
                  where m.conversation_id = s.conversation_id and m.user_id = (select auth.uid()))
         or exists (select 1 from public.dua_conversations c
                     where c.id = s.conversation_id and c.owner_id = (select auth.uid()))
       )
  );
$$;
revoke all on function public.dua_can_read_artifact(uuid, text) from public, anon;
grant execute on function public.dua_can_read_artifact(uuid, text) to authenticated, service_role;

alter table public.dua_artifact_shares enable row level security;
revoke all on public.dua_artifact_shares from public, anon, authenticated;
grant select, insert, delete on public.dua_artifact_shares to authenticated;
grant all on public.dua_artifact_shares to service_role;

drop policy if exists dua_artifact_shares_select on public.dua_artifact_shares;
create policy dua_artifact_shares_select on public.dua_artifact_shares for select to authenticated
  using (
    owner_id = (select auth.uid())
    or public.dua_is_conversation_member(conversation_id)
    or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
  );

drop policy if exists dua_artifact_shares_insert_own on public.dua_artifact_shares;
create policy dua_artifact_shares_insert_own on public.dua_artifact_shares for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and (
      public.dua_is_conversation_member(conversation_id)
      or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
    )
  );

drop policy if exists dua_artifact_shares_delete_own on public.dua_artifact_shares;
create policy dua_artifact_shares_delete_own on public.dua_artifact_shares for delete to authenticated
  using (owner_id = (select auth.uid()));

drop policy if exists dua_artifacts_select_shared on public.dua_artifacts;
create policy dua_artifacts_select_shared on public.dua_artifacts for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

drop policy if exists dua_artifact_versions_select_shared on public.dua_artifact_versions;
create policy dua_artifact_versions_select_shared on public.dua_artifact_versions for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

create table if not exists public.dua_artifact_comments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  artifact_id text not null,
  author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 2000 and body = btrim(body)),
  created_at timestamptz not null default now(),
  foreign key (owner_id, artifact_id) references public.dua_artifacts(owner_id, artifact_id) on delete cascade
);
create index if not exists dua_artifact_comments_artifact on public.dua_artifact_comments (owner_id, artifact_id, created_at);

alter table public.dua_artifact_comments enable row level security;
revoke all on public.dua_artifact_comments from public, anon, authenticated;
grant select, insert, delete on public.dua_artifact_comments to authenticated;
grant all on public.dua_artifact_comments to service_role;

drop policy if exists dua_artifact_comments_select on public.dua_artifact_comments;
create policy dua_artifact_comments_select on public.dua_artifact_comments for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

drop policy if exists dua_artifact_comments_insert on public.dua_artifact_comments;
create policy dua_artifact_comments_insert on public.dua_artifact_comments for insert to authenticated
  with check (author_id = (select auth.uid()) and public.dua_can_read_artifact(owner_id, artifact_id));

drop policy if exists dua_artifact_comments_delete on public.dua_artifact_comments;
create policy dua_artifact_comments_delete on public.dua_artifact_comments for delete to authenticated
  using (author_id = (select auth.uid()) or owner_id = (select auth.uid()));

commit;
