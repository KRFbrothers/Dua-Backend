-- Expand dua-files stored MIME allowlist (.docx, .pptx, and inline text/code MIME types)
-- and add owner-scoped dua_file_metadata to preserve original filenames for GET /api/files/list.
--
-- Additive only: existing bucket objects, UUID storage paths, and storage.objects policies stay unchanged.
-- Order: apply 202610080001_dua_files_storage.sql first, then this file, then deploy the API code.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701070001_dua_files_types_and_metadata.rollback.sql.

begin;
set local lock_timeout = '10s';

-- 1) Append .docx, .pptx, and source-code/text MIME types to the private dua-files bucket allowlist.
--    If allowed_mime_types was cleared (null = every type allowed), leave it alone.
update storage.buckets
   set allowed_mime_types = (
     select array_agg(distinct mime)
       from unnest(allowed_mime_types || array[
         'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
         'application/vnd.openxmlformats-officedocument.presentationml.presentation',
         'text/tab-separated-values',
         'text/x-markdown',
         'application/xml',
         'text/xml',
         'application/yaml',
         'application/x-yaml',
         'text/yaml',
         'text/x-yaml',
         'text/html',
         'text/css',
         'text/javascript',
         'application/javascript',
         'text/x-python',
         'text/x-java',
         'text/x-kotlin',
         'text/x-c',
         'text/x-c++',
         'text/x-go',
         'text/x-rust',
         'text/x-swift',
         'application/sql',
         'text/x-sql',
         'application/x-sh',
         'text/x-shellscript',
         'text/x-log',
         'application/toml',
         'text/x-toml'
       ]) as mime
   )
 where id = 'dua-files'
   and allowed_mime_types is not null;

-- 2) Owner-scoped metadata table for original filenames of stored files.
create table if not exists public.dua_file_metadata (
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  path text not null check (char_length(path) between 1 and 200 and path !~ '[[:cntrl:]]'),
  original_name text not null check (char_length(btrim(original_name)) between 1 and 200 and original_name !~ '[[:cntrl:]]'),
  mime_type text not null check (char_length(mime_type) between 1 and 120 and mime_type !~ '[[:cntrl:]]'),
  size_bytes bigint not null check (size_bytes >= 0),
  created_at timestamptz not null default now(),
  primary key (owner_id, path)
);

alter table public.dua_file_metadata enable row level security;
revoke all on public.dua_file_metadata from public, anon;
grant select, insert, update, delete on public.dua_file_metadata to authenticated;
grant all on public.dua_file_metadata to service_role;

drop policy if exists dua_file_metadata_select_own on public.dua_file_metadata;
create policy dua_file_metadata_select_own on public.dua_file_metadata
  for select to authenticated using (owner_id = (select auth.uid()));

drop policy if exists dua_file_metadata_insert_own on public.dua_file_metadata;
create policy dua_file_metadata_insert_own on public.dua_file_metadata
  for insert to authenticated with check (owner_id = (select auth.uid()));

drop policy if exists dua_file_metadata_update_own on public.dua_file_metadata;
create policy dua_file_metadata_update_own on public.dua_file_metadata
  for update to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

drop policy if exists dua_file_metadata_delete_own on public.dua_file_metadata;
create policy dua_file_metadata_delete_own on public.dua_file_metadata
  for delete to authenticated using (owner_id = (select auth.uid()));

notify pgrst, 'reload schema';

commit;
