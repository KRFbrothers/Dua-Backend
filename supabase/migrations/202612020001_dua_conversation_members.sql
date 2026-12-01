-- Phase 2: shared groups. A conversation's owner can add people from the friend circle; every member
-- can read the conversation and its messages and post their own messages.
--
-- What changes:
--   1. dua_conversation_members: (conversation_id, user_id). Writes are service_role only: the Node API
--      adds or removes a member only after checking the caller owns the conversation and the person is
--      in the friend circle (owner, DUA_FRIEND_EMAILS or dua_members). A token cannot add anyone.
--      A member can read the member list of a conversation they are in.
--   2. dua_messages.sender_id: who wrote a message (defaults to auth.uid()). Old rows stay null, which
--      the API shows as the conversation owner.
--   3. Additive RLS policies: a member may SELECT the conversation and its messages and INSERT a
--      message with role 'user' and sender_id = auth.uid(). Existing owner policies are untouched,
--      so nothing an owner can do today changes. Members cannot rename, pin, delete, or add agents.
--   4. dua_is_conversation_member(conversation uuid): security definer helper used by the policies, so a
--      policy on dua_conversation_members never queries itself through RLS.
--
-- Messages still carry owner_id = the conversation owner (the existing composite foreign key), so the
-- touch trigger keeps updating the preview for everyone.
--
-- Rollback: supabase/rollbacks/202612020001_dua_conversation_members.rollback.sql.

begin;

create table public.dua_conversation_members (
  conversation_id uuid not null references public.dua_conversations(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  added_at timestamptz not null default now(),
  primary key (conversation_id, user_id)
);
create index dua_conversation_members_user on public.dua_conversation_members (user_id);

alter table public.dua_messages add column sender_id uuid default auth.uid() references auth.users(id) on delete set null;

create function public.dua_is_conversation_member(conversation uuid)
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

create policy dua_conversation_members_select on public.dua_conversation_members for select to authenticated
  using (
    public.dua_is_conversation_member(conversation_id)
    or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
  );

create policy dua_conversations_select_member on public.dua_conversations for select to authenticated
  using (public.dua_is_conversation_member(id));

create policy dua_messages_select_member on public.dua_messages for select to authenticated
  using (public.dua_is_conversation_member(conversation_id));

create policy dua_messages_insert_member on public.dua_messages for insert to authenticated
  with check (
    role = 'user'
    and sender_id = (select auth.uid())
    and public.dua_is_conversation_member(conversation_id)
  );

commit;
