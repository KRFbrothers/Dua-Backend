-- Rollback for 202612160001_dua_workspaces_remove.sql
--
-- Hand written. The undo is the three forward files it removed, applied again in order. Each is
-- idempotent and rebuilds its part from `owner_id`, so no data is lost:
--   1. supabase/migrations/202612150001_dua_workspaces.sql
--   2. supabase/migrations/202612150002_dua_workspaces_backfill.sql
--   3. supabase/migrations/202612150003_dua_workspace_id_columns.sql
--
-- What cannot come back: workspace ids, names and slugs are new values, and a workspace soft deleted
-- before the removal is not restored. Nothing ever read them.
--
-- Apply with: paste each of the three files above into the Supabase SQL Editor, one at a time
-- (never `supabase db push`). This file itself changes nothing.

do $$ begin raise notice 'Re-apply 202612150001, 202612150002 and 202612150003 in that order.'; end $$;
