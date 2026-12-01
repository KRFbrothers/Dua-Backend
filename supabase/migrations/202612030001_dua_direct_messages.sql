-- Phase 3: DMs. A DM is a two-person group on the Phase 2 tables: a dua_conversations row whose owner
-- is the person who started it, plus one dua_conversation_members row for the other person. Reading
-- and posting reuse the Phase 2 member policies unchanged.
--
-- What changes:
--   1. dua_conversations.kind: 'chat' (every existing row, private chats and groups) or 'dm'.
--   2. dua_conversations.dm_user_a / dm_user_b: the two people of a DM, smaller uuid first. Both are
--      null on a 'chat' row and set on a 'dm' row, and the owner is one of them (check constraint).
--   3. A unique index on (dm_user_a, dm_user_b): one DM per pair of people. Null pairs ('chat' rows)
--      never collide, so the index ignores them.
--   4. A restrictive insert policy: a token can only create kind 'chat' rows. A DM is created by the
--      Node API with the service key, after it checked both people are in the friend circle.
--      authenticated can still only update title and pinned (existing column grant), so kind and the
--      pair can never be changed from a token.
--   5. A trigger on dua_conversation_members: a DM's only member is the other person of the pair, so
--      not even a service-key bug can turn a DM into a group.
--
-- Rollback: supabase/rollbacks/202612030001_dua_direct_messages.rollback.sql.

begin;

alter table public.dua_conversations
  add column kind text not null default 'chat' check (kind in ('chat', 'dm')),
  add column dm_user_a uuid,
  add column dm_user_b uuid;

alter table public.dua_conversations add constraint dua_conversations_dm_pair check (
  (kind = 'chat' and dm_user_a is null and dm_user_b is null)
  or (kind = 'dm' and dm_user_a is not null and dm_user_b is not null and dm_user_a < dm_user_b
      and owner_id in (dm_user_a, dm_user_b))
);

-- A plain (not partial) unique constraint so PostgREST on_conflict=dm_user_a,dm_user_b can use it.
alter table public.dua_conversations add constraint dua_conversations_dm_pair_unique unique (dm_user_a, dm_user_b);

create policy dua_conversations_insert_chat_only on public.dua_conversations as restrictive
  for insert to authenticated with check (kind = 'chat');

create function public.dua_conversation_members_dm_guard()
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

create trigger dua_conversation_members_dm_guard before insert or update on public.dua_conversation_members
  for each row execute function public.dua_conversation_members_dm_guard();

commit;
