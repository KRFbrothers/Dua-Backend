-- Rollback for 202701120001_dua_chat_token_usage_rpcs.sql.
-- Drops the two chat token functions. `dua_adk.owner_usage` and its saved counts stay (the engine keeps using it).
-- Unset DUA_CHAT_DAILY_TOKEN_LIMIT on dua-api first: with it set and no functions, dua-api counts in memory per
-- instance and logs one warning. Safe to run twice.
begin;
set local lock_timeout = '10s';

drop function if exists public.dua_add_chat_tokens(uuid, bigint);
drop function if exists public.dua_chat_tokens_today(uuid);

commit;
