-- Full-text message search, conversation archive timestamp, and owner-scoped search RPC.
--
-- What changes:
--   1. public.dua_conversations.archived_at (nullable timestamptz) + partial index
--      dua_conversations_owner_active_recent for listing non-archived threads, plus
--      authenticated column update grant on archived_at (existing owner-only update RLS
--      policy dua_conversations_update_own enforces owner_id = (select auth.uid())).
--   2. public.dua_messages.content_tsv (stored generated tsvector using 'english') + GIN
--      index dua_messages_content_tsv_gin_idx for stemmed full-text and phrase search.
--   3. public.dua_search_messages(p_query, p_include_archived, p_limit, p_offset):
--      security invoker RPC that enforces RLS and explicit owner_id = auth.uid() filters,
--      ranks matches with ts_rank_cd, and returns highlighted snippets via ts_headline.
--
-- Safe to run again: uses if not exists and create or replace.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701060001_dua_conversation_search_archive.rollback.sql.

begin;

set local lock_timeout = '10s';

-- 1. Conversation archive timestamp --------------------------------------------------------------
alter table public.dua_conversations
  add column if not exists archived_at timestamptz;

create index if not exists dua_conversations_owner_active_recent
  on public.dua_conversations (owner_id, pinned desc, last_message_at desc, id desc)
  where archived_at is null;

grant update (archived_at) on public.dua_conversations to authenticated;

-- 2. Full-text search generated column and GIN index on dua_messages -----------------------------
alter table public.dua_messages
  add column if not exists content_tsv tsvector
  generated always as (to_tsvector('english', coalesce(content, ''))) stored;

create index if not exists dua_messages_content_tsv_gin_idx
  on public.dua_messages using gin (content_tsv);

-- 3. Owner-scoped full-text message search RPC ---------------------------------------------------
create or replace function public.dua_search_messages(
  p_query text,
  p_include_archived boolean default false,
  p_limit integer default 20,
  p_offset integer default 0
) returns table (
  message_id uuid,
  conversation_id uuid,
  conversation_title text,
  conversation_agent_id text,
  conversation_archived_at timestamptz,
  role text,
  agent_id text,
  snippet text,
  rank real,
  created_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
set statement_timeout = '3000ms'
as $$
  with q as (
    select pg_catalog.websearch_to_tsquery('pg_catalog.english', coalesce(pg_catalog.btrim(p_query), '')) as tsq
  ),
  caller as (
    select auth.uid() as uid
  )
  select
    m.id as message_id,
    m.conversation_id,
    c.title as conversation_title,
    c.agent_id as conversation_agent_id,
    c.archived_at as conversation_archived_at,
    m.role,
    m.agent_id,
    pg_catalog.ts_headline(
      'pg_catalog.english',
      m.content,
      q.tsq,
      'StartSel=<mark>, StopSel=</mark>, MaxWords=35, MinWords=15, MaxFragments=2, FragmentDelimiter= ... '
    ) as snippet,
    pg_catalog.ts_rank_cd(m.content_tsv, q.tsq) as rank,
    m.created_at
  from public.dua_messages m
  join public.dua_conversations c
    on c.id = m.conversation_id
   and c.owner_id = m.owner_id
  cross join q
  cross join caller
  where caller.uid is not null
    and m.owner_id = caller.uid
    and c.owner_id = caller.uid
    and pg_catalog.numnode(q.tsq) > 0
    and m.content_tsv @@ q.tsq
    and (coalesce(p_include_archived, false) or c.archived_at is null)
  order by rank desc, m.created_at desc, m.id desc
  limit least(greatest(coalesce(p_limit, 20), 1), 101)
  offset least(greatest(coalesce(p_offset, 0), 0), 10000);
$$;

revoke all on function public.dua_search_messages(text, boolean, integer, integer) from public, anon;
grant execute on function public.dua_search_messages(text, boolean, integer, integer) to authenticated, service_role;

notify pgrst, 'reload schema';

commit;
