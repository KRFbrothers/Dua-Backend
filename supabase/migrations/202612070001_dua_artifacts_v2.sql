-- Artifacts v2: fixed kinds, a Saved bookmark, and a link to the chat and agent that made one.
--
-- What it adds to public.dua_artifacts (all nullable or defaulted, so old rows and the old API keep working):
--   kind             website | document | image | code | data | other. Backfilled from the free-text `type`.
--   saved            the owner's bookmark. Saved rows are never pruned.
--   source           manual (the app or POST /api/artifacts) | chat (auto-saved from a chat reply).
--   conversation_id  the chat that produced it, which must be the same owner's chat (composite FK);
--                    set to null when that chat is deleted.
--   agent_id         the agent that produced it (same slug rule as dua_agents), free text, no FK.
--
-- It also replaces public.dua_artifacts_prune() so the newest-200 cap skips saved rows.
-- RLS is unchanged: the existing owner-only policies cover the new columns.
--
-- Rollback: supabase/rollbacks/202612070001_dua_artifacts_v2.rollback.sql.
-- Run once in the Supabase SQL Editor. Safe to run again.

begin;

alter table public.dua_artifacts add column if not exists kind text not null default 'other';
alter table public.dua_artifacts add column if not exists saved boolean not null default false;
alter table public.dua_artifacts add column if not exists source text not null default 'manual';
alter table public.dua_artifacts add column if not exists conversation_id uuid;
alter table public.dua_artifacts add column if not exists agent_id text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_kind_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_kind_check
      check (kind in ('website', 'document', 'image', 'code', 'data', 'other'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_source_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_source_check
      check (source in ('manual', 'chat'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_agent_id_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_agent_id_check
      check (agent_id is null or agent_id ~ '^[a-z0-9][a-z0-9-]{0,63}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_conversation_fk') then
    alter table public.dua_artifacts add constraint dua_artifacts_conversation_fk
      foreign key (conversation_id, owner_id) references public.dua_conversations(id, owner_id)
      on delete set null (conversation_id);
  end if;
end $$;

-- Backfill kind from the old free-text type, once: only rows still on the default.
update public.dua_artifacts set kind = case
    when lower(type) ~ '(web|site|page|html|deck|slide)' then 'website'
    when lower(type) ~ '(image|photo|png|jpe?g|svg|picture|media|video)' then 'image'
    when lower(type) ~ '(code|script|kotlin|python|javascript|typescript|repo)' then 'code'
    when lower(type) ~ '(csv|sheet|table|data|json|xlsx)' then 'data'
    when lower(type) ~ '(doc|markdown|md|pdf|note|report|text)' then 'document'
    else 'other'
  end
where kind = 'other';

create index if not exists dua_artifacts_owner_saved
  on public.dua_artifacts (owner_id, updated_at_ms desc) where saved;
create index if not exists dua_artifacts_owner_conversation
  on public.dua_artifacts (owner_id, conversation_id) where conversation_id is not null;

-- Keep the newest 200 unsaved rows per owner. A saved row is the owner's choice, so the cap never removes it.
create or replace function public.dua_artifacts_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_artifacts where owner_id = new.owner_id and not saved and artifact_id in (
    select artifact_id from public.dua_artifacts where owner_id = new.owner_id and not saved
    order by updated_at_ms desc, artifact_id offset 200);
  return null;
end $$;
revoke all on function public.dua_artifacts_prune() from public, anon, authenticated;

commit;
