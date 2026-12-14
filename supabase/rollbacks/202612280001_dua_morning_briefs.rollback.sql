-- Rollback for 202612280001_dua_morning_briefs.sql. Safe to run twice.
begin;

drop table if exists public.dua_morning_briefs cascade;

notify pgrst, 'reload schema';

commit;
