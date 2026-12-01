-- Rollback for 202612010001_dua_friend_invites.sql
--
-- Hand written, not generated: the migration replaces no existing function, so
-- `apps/api/scripts/generate-function-rollback.mjs` has nothing to restore.
--
-- What it undoes: the whole migration. The redeem function and both tables are
-- dropped. No other table, function, policy or grant is touched.
--
-- Data loss: every invite and every invited member row is deleted. Friends who
-- joined with a code lose access until they are invited again or listed in
-- DUA_FRIEND_EMAILS. Their own conversations, agents and memories are NOT deleted:
-- those rows belong to their auth user, not to dua_members.
--
-- Deploy the previous Node API first (the one without /api/invites), or invite
-- routes answer 503 after this runs.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612010001_dua_friend_invites.rollback.sql
--
-- Safe to run again: every statement is `drop ... if exists`.

begin;

drop function if exists public.dua_redeem_invite(text, uuid, text, integer);
drop table if exists public.dua_members;
drop table if exists public.dua_invites;

commit;
