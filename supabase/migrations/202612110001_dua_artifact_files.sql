-- Artifact files and previews.
--
-- What it adds to public.dua_artifacts (all nullable, so old rows and the old API keep working):
--   file_path  an object in the private dua-files bucket (202610080001_dua_files_storage.sql) that holds
--              this artifact's file, e.g. an Imagine image or an uploaded PDF. It must sit in the owner's
--              own folder ("<owner_id>/<uuid>.<ext>"), the same rule the bucket's RLS enforces.
--   mime_type  that file's type. Set together with file_path, or both are null.
--   preview    up to 300 characters of plain text from the newest version, for the library card.
--
-- No new bucket and no Storage policy change: files stay owner-only. A group member who can read a
-- shared artifact (202612100001) sees its preview text, not its file.
-- RLS on dua_artifacts is unchanged: the existing policies cover the new columns.
--
-- Rollback: supabase/rollbacks/202612110001_dua_artifact_files.rollback.sql.
-- Run once in the Supabase SQL Editor. Safe to run again.

begin;

alter table public.dua_artifacts add column if not exists file_path text;
alter table public.dua_artifacts add column if not exists mime_type text;
alter table public.dua_artifacts add column if not exists preview text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_file_path_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_file_path_check
      check (file_path is null or file_path ~ ('^' || owner_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{2,5}$'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_mime_type_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_mime_type_check
      check ((file_path is null) = (mime_type is null)
        and (mime_type is null or mime_type ~ '^[a-z]+/[a-z0-9.+-]{1,100}$'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'dua_artifacts_preview_check') then
    alter table public.dua_artifacts add constraint dua_artifacts_preview_check
      check (preview is null or char_length(preview) <= 300);
  end if;
end $$;

commit;
