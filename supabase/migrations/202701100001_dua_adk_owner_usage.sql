-- Durable daily Agent token count (`dua_adk.owner_usage`).
--
-- The engine's AGENT_DAILY_TOKEN_LIMIT check reads and adds to this table
-- (apps/ai-engine/dua_engine/core/token_usage.py), but no migration ever created it, so the count
-- lived only in the memory of one engine instance and was lost whenever that instance stopped.
-- One row per owner and IST calendar day, shared by every engine instance and region.
--
-- `day` is text (YYYY-MM-DD), not date: the engine sends it as text, and Postgres has no
-- date = varchar comparison. Server-side only: `dua_adk` is not an API schema, and only the engine's
-- own database role gets rights. No RLS, like the other dua_adk tables.
--
-- Once this is applied, AGENT_DAILY_TOKEN_LIMIT really stops Agent work for the rest of the day.
-- Safe to run again. Apply by the owner in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701100001_dua_adk_owner_usage.rollback.sql
begin;
set local lock_timeout = '10s';

do $$
begin
  if to_regnamespace('dua_adk') is null then
    raise notice 'schema dua_adk does not exist here, so dua_adk.owner_usage was not created';
    return;
  end if;

  create table if not exists dua_adk.owner_usage (
    owner text not null check (char_length(owner) between 1 and 128),
    day text not null check (day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
    tokens bigint not null default 0 check (tokens >= 0),
    primary key (owner, day)
  );

  revoke all on dua_adk.owner_usage from public;
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on dua_adk.owner_usage from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on dua_adk.owner_usage from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'dua_adk_runtime') then
    grant select, insert, update on dua_adk.owner_usage to dua_adk_runtime;
  end if;
end $$;

commit;
