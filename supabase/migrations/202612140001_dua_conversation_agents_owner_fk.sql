-- Close a gap in `dua_conversation_agents` (202611190004): a signed-in user could attach a row to
-- someone else's conversation.
--
-- The problem: the insert policy only checked `owner_id = auth.uid()`. It never checked that the
-- caller owns `conversation_id`, and the only foreign key was `conversation_id -> dua_conversations(id)`.
-- So anyone who knew a conversation's id (every group member does) could insert, straight through
-- PostgREST, `{ conversation_id: <that chat>, agent_id: 'dua-ai', owner_id: <themselves> }`. The
-- primary key is (conversation_id, agent_id), so that row then blocked the real owner from adding
-- `dua-ai` to their own chat, and dispatch (which reads rows with the conversation owner's
-- `owner_id`) never saw it. The API route itself was already owner only; this was the direct path.
--
-- The fix, same shape as `dua_messages` (202611190001) and `dua_artifacts` (202612070001):
--   1. Delete rows whose `owner_id` is not the conversation's owner. The API never writes such a
--      row, dispatch never reads one, so nothing that works today is lost. Check first with:
--        select count(*) from public.dua_conversation_agents ca
--        where not exists (select 1 from public.dua_conversations c
--                          where c.id = ca.conversation_id and c.owner_id = ca.owner_id);
--   2. A composite foreign key (conversation_id, owner_id) -> dua_conversations (id, owner_id), so
--      such a row cannot exist again, whoever writes it. Foreign keys skip RLS, so this holds even
--      for a service role write.
--   3. The insert policy also checks the caller owns the conversation, so a direct insert is a
--      clean 403 instead of a foreign key error.
--
-- Untouched on purpose: the primary key, the select and delete policies, the grants, and every
-- other table. No API change is needed: the API already only inserts as the conversation owner.
--
-- Idempotent: the delete is a no-op the second time, the constraint is added only if missing and
-- the policy is dropped and created.
--
-- Rollback: `supabase/rollbacks/202612140001_dua_conversation_agents_owner_fk.rollback.sql`.

begin;

-- 1. Rows that were never valid.
delete from public.dua_conversation_agents ca
where not exists (
  select 1 from public.dua_conversations c
  where c.id = ca.conversation_id and c.owner_id = ca.owner_id
);

-- 2. The row's owner must be the conversation's owner.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_conversation_agents_conversation_owner_fk') then
    alter table public.dua_conversation_agents add constraint dua_conversation_agents_conversation_owner_fk
      foreign key (conversation_id, owner_id) references public.dua_conversations (id, owner_id)
      on delete cascade;
  end if;
end $$;

-- 3. Insert only into a conversation you own.
drop policy if exists dua_conversation_agents_insert_own on public.dua_conversation_agents;
create policy dua_conversation_agents_insert_own on public.dua_conversation_agents
  for insert to authenticated with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.dua_conversations c
      where c.id = conversation_id and c.owner_id = (select auth.uid())
    )
  );

commit;
