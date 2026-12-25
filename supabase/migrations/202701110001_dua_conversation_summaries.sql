-- Chat summary: one running summary per conversation of the older turns the app no longer sends
-- (owner decision 2026-12-25, "Chat summary").
--
-- What it does: creates the owner-scoped table dua_conversation_summaries. The engine
-- (apps/ai-engine/dua_engine/agent/chat_summary.py) writes one row per conversation with the summary of the
-- older dua_messages turns and how far it reaches (covered_count, covered_until_id, covered_until_at), and
-- reads it back into the prompt. The row follows its conversation: deleting the conversation deletes its
-- summary. Nothing here changes conversations, messages, memories or tasks.
--
-- Order: the owner applies this file before setting DUA_ENABLE_CHAT_SUMMARY=1 on dua-ai-engine. With the
-- switch off (the default) nothing reads or writes this table.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701110001_dua_conversation_summaries.rollback.sql.

begin;

set local lock_timeout = '10s';

create table public.dua_conversation_summaries (
  conversation_id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  summary text not null check (char_length(summary) between 1 and 12000),
  covered_count integer not null check (covered_count between 1 and 100000),
  covered_until_id uuid not null,
  covered_until_at timestamptz not null,
  model text check (model is null or char_length(model) between 1 and 120),
  updated_at timestamptz not null default now(),
  unique (conversation_id, owner_id),
  foreign key (conversation_id, owner_id) references public.dua_conversations (id, owner_id)
    on delete cascade
);

create index dua_conversation_summaries_owner on public.dua_conversation_summaries (owner_id);

alter table public.dua_conversation_summaries enable row level security;
revoke all on public.dua_conversation_summaries from public, anon, authenticated;
grant select, insert, delete on public.dua_conversation_summaries to authenticated;
grant update (summary, covered_count, covered_until_id, covered_until_at, model, updated_at)
  on public.dua_conversation_summaries to authenticated;

create policy dua_conversation_summaries_select_own on public.dua_conversation_summaries
  for select to authenticated using (owner_id = (select auth.uid()));
create policy dua_conversation_summaries_insert_own on public.dua_conversation_summaries
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy dua_conversation_summaries_update_own on public.dua_conversation_summaries
  for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy dua_conversation_summaries_delete_own on public.dua_conversation_summaries
  for delete to authenticated using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;
