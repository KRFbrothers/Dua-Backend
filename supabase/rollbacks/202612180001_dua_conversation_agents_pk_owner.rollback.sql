-- Rollback for 202612180001_dua_conversation_agents_pk_owner.sql
--
-- Hand written. What it undoes: puts the primary key back to (conversation_id, agent_id).
--
-- Refuses (and changes nothing) if two rows share (conversation_id, agent_id) with different
-- owner_id: that can only happen after the 202612140001 foreign key was removed. Delete the rows
-- whose owner_id is not the conversation's owner first (the query is in 202612140001).
--
-- The API works with either key, so no deploy is needed.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612180001_dua_conversation_agents_pk_owner.rollback.sql
--
-- Safe to run again: the key is swapped only while it has three columns.

begin;

set local lock_timeout = '10s';

do $$
declare
  pk_name text;
  pk_cols int;
begin
  if exists (
    select 1 from public.dua_conversation_agents
    group by conversation_id, agent_id having count(*) > 1
  ) then
    raise exception 'dua_conversation_agents has rows sharing (conversation_id, agent_id); remove the non-owner rows first';
  end if;

  select c.conname, array_length(c.conkey, 1) into pk_name, pk_cols
  from pg_constraint c
  where c.conrelid = 'public.dua_conversation_agents'::regclass and c.contype = 'p';

  if pk_name is null or pk_cols <> 2 then
    if pk_name is not null then
      execute format('alter table public.dua_conversation_agents drop constraint %I', pk_name);
    end if;
    alter table public.dua_conversation_agents
      add constraint dua_conversation_agents_pkey primary key (conversation_id, agent_id);
  end if;
end $$;

notify pgrst, 'reload schema';

commit;
