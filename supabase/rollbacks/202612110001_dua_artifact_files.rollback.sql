-- Rollback for 202612110001_dua_artifact_files.sql
--
-- Hand written. Removes file_path, mime_type and preview from public.dua_artifacts and their checks.
--
-- Data: the link from an artifact to its stored file, and every card preview, are lost. The files stay
-- in the dua-files bucket; artifacts, titles, urls and every version in dua_artifact_versions stay.
--
-- Deploy the previous Node API, engine and worker first, or the artifact routes and auto-save answer
-- 502 because the columns are gone.
--
-- Safe to run again: every statement is `if exists`.

begin;

alter table public.dua_artifacts drop constraint if exists dua_artifacts_preview_check;
alter table public.dua_artifacts drop constraint if exists dua_artifacts_mime_type_check;
alter table public.dua_artifacts drop constraint if exists dua_artifacts_file_path_check;

alter table public.dua_artifacts drop column if exists preview;
alter table public.dua_artifacts drop column if exists mime_type;
alter table public.dua_artifacts drop column if exists file_path;

commit;
