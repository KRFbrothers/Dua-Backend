-- Rollback for 202612310001_dua_artifacts_kind_slides.sql. Safe to run twice.
--
-- What it undoes: puts dua_artifacts_kind_check back to the 202612070001 list (no 'slides').
--
-- Data: a slides artifact is a self-contained HTML page, so before the check is restored every row with
-- kind 'slides' is moved to kind 'website' (title, versions and content stay; only the kind label changes,
-- so it opens as a page again). Slides rows cannot be told apart from websites afterwards.
--
-- Deploy the previous Node API first (the one without kind 'slides'), or a slides save answers 502.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612310001_dua_artifacts_kind_slides.rollback.sql

begin;

set local lock_timeout = '10s';

update public.dua_artifacts set kind = 'website' where kind = 'slides';

alter table public.dua_artifacts drop constraint if exists dua_artifacts_kind_check;
alter table public.dua_artifacts add constraint dua_artifacts_kind_check
  check (kind in ('website', 'document', 'image', 'code', 'data', 'other'));

notify pgrst, 'reload schema';

commit;
