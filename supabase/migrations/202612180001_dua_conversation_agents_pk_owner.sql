-- Hardening for `dua_conversation_agents` (owner review, 2026-12-07; plan v7 "202612140002").
--
-- 202612140001 closed agent slot squatting with a composite foreign key (conversation_id, owner_id)
-- -> dua_conversations (id, owner_id). The primary key stayed (conversation_id, agent_id), so if
-- that foreign key is ever dropped (for example by its rollback), a row from someone else could
-- again block the real owner from adding that agent to their own chat.
--
-- This file makes the primary key (conversation_id, agent_id, owner_id). Then a row someone else
-- writes can never collide with the owner's row, with or without the foreign key.
--
-- Safe on live data: the old key is stricter, so no duplicate can exist for the new one. While the
-- foreign key holds, owner_id is the same for every row of one conversation, so nothing the API
-- reads changes. The API's add-agent call now upserts on the table's primary key (no on_conflict
-- column list), so it works with either key, in either deploy order.
--
-- Untouched: the foreign keys, every policy (the delete policy already allows only owner_id =
-- auth.uid()), the grants, the owner index.
--
-- Idempotent: the key is swapped only while it still has two columns.
--
-- Rollback: `supabase/rollbacks/202612180001_dua_conversation_agents_pk_owner.rollback.sql`.

begin;

set local lock_timeout = '10s';

do $$
declare
  pk_name text;
  pk_cols int;
begin
  select c.conname, array_length(c.conkey, 1) into pk_name, pk_cols
  from pg_constraint c
  where c.conrelid = 'public.dua_conversation_agents'::regclass and c.contype = 'p';

  if pk_name is null or pk_cols <> 3 then
    if pk_name is not null then
      execute format('alter table public.dua_conversation_agents drop constraint %I', pk_name);
    end if;
    alter table public.dua_conversation_agents
      add constraint dua_conversation_agents_pkey primary key (conversation_id, agent_id, owner_id);
  end if;
end $$;

-- PostgREST picks the new key for upserts after a schema reload.
notify pgrst, 'reload schema';

commit;
