-- Phase 1 of the Dual Provider Path plan: one daily token count for plain chat (dua-api) and Agent chat (engine).
--
-- The engine already counts Agent tokens in `dua_adk.owner_usage` (202701100001, read and written by
-- apps/ai-engine/dua_engine/core/token_usage.py with its own database role). dua-api cannot reach that table:
-- `dua_adk` is not an API schema and only `dua_adk_runtime` has rights on it. These two functions let dua-api
-- read and add to the same row, so Node chat and engine chat share one count per owner and IST day.
--
--   dua_chat_tokens_today(owner uuid)            -> today's tokens (0 when there is no row yet)
--   dua_add_chat_tokens(owner uuid, tokens bigint) -> adds tokens, returns the new total
--
-- `owner` is the verified owner's Supabase user id (dua-api resolves it before the call); it is stored as text,
-- the same value the engine writes (`verify_owner` in apps/ai-engine/owner_auth.py returns the user id).
-- `day` is the IST calendar day as YYYY-MM-DD text, the same as `_usage_day` in token_usage.py.
-- SECURITY DEFINER, service_role only, like dua_consume_daily_request (202610040002): a signed-in user cannot
-- read or change the count. No table change, no data change.
--
-- Apply 202701100001 first; this file stops with an error if `dua_adk.owner_usage` is missing.
-- Then deploy dua-api and set DUA_CHAT_DAILY_TOKEN_LIMIT. Until that variable is set, dua-api never calls these.
-- Safe to run again. Apply by the owner in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701120001_dua_chat_token_usage_rpcs.rollback.sql
begin;
set local lock_timeout = '10s';

do $$
begin
  if to_regclass('dua_adk.owner_usage') is null then
    raise exception 'dua_adk.owner_usage is missing: apply 202701100001_dua_adk_owner_usage.sql first';
  end if;
end $$;

create or replace function public.dua_chat_tokens_today(owner uuid)
returns bigint language plpgsql stable security definer set search_path = '' as $$
declare
  usage_day text := pg_catalog.to_char((pg_catalog.now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD');
  used bigint;
begin
  if dua_chat_tokens_today.owner is null then raise exception 'Owner required' using errcode = '22023'; end if;
  select u.tokens into used from dua_adk.owner_usage u where u.owner = dua_chat_tokens_today.owner::text and u.day = usage_day;
  return coalesce(used, 0);
end $$;

create or replace function public.dua_add_chat_tokens(owner uuid, tokens bigint)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  usage_day text := pg_catalog.to_char((pg_catalog.now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD');
  total bigint;
begin
  if dua_add_chat_tokens.owner is null or dua_add_chat_tokens.tokens is null
     or dua_add_chat_tokens.tokens < 1 or dua_add_chat_tokens.tokens > 10000000 then
    raise exception 'Invalid chat token usage' using errcode = '22023';
  end if;
  insert into dua_adk.owner_usage as u (owner, day, tokens) values (dua_add_chat_tokens.owner::text, usage_day, dua_add_chat_tokens.tokens)
  on conflict on constraint owner_usage_pkey do update set tokens = u.tokens + excluded.tokens
  returning u.tokens into total;
  return total;
end $$;

revoke all on function public.dua_chat_tokens_today(uuid) from public, anon, authenticated;
revoke all on function public.dua_add_chat_tokens(uuid, bigint) from public, anon, authenticated;
grant execute on function public.dua_chat_tokens_today(uuid) to service_role;
grant execute on function public.dua_add_chat_tokens(uuid, bigint) to service_role;

commit;
