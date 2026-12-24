-- Rollback of 202701070001_dua_files_types_and_metadata.sql.
-- Lossy for saved original filenames in public.dua_file_metadata (GET /api/files/list falls back to
-- UUID basenames). Existing files in storage.objects stay untouched, but new uploads of the removed
-- MIME types will be rejected by Supabase Storage until re-applied.
-- Safe to run twice.

begin;
set local lock_timeout = '10s';

drop table if exists public.dua_file_metadata;

update storage.buckets
   set allowed_mime_types = coalesce((
     select array_agg(mime)
       from unnest(allowed_mime_types) as mime
      where mime <> all(array[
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
      ])
   ), array[]::text[])
 where id = 'dua-files'
   and allowed_mime_types is not null;

notify pgrst, 'reload schema';

commit;
