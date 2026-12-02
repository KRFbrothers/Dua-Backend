-- Rollback for 202612100001_dua_artifact_shares.sql. Removes shares and comments (their rows are lost)
-- and the two additive read policies, so every artifact is owner-only again. Safe to run twice.

begin;

drop policy if exists dua_artifact_versions_select_shared on public.dua_artifact_versions;
drop policy if exists dua_artifacts_select_shared on public.dua_artifacts;
drop table if exists public.dua_artifact_comments cascade;
drop table if exists public.dua_artifact_shares cascade;
drop function if exists public.dua_can_read_artifact(uuid, text);

commit;
