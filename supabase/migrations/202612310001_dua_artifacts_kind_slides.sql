-- Slides artifacts (owner decision, Make sheet "Slides" tile): dua_artifacts.kind may now also be 'slides'.
-- Forward only: 202612070001 (dua_artifacts_v2, which created dua_artifacts_kind_check) is applied and never
-- edited (AGENTS.md 4.11). The old kinds stay valid, so every existing row passes the new check.
--
-- What it does: drops dua_artifacts_kind_check and adds it again with 'slides' in the list. No column, index,
-- policy, function or data change; old rows are not backfilled (a past "deck" stays a website).
--
-- Order: apply this file BEFORE the Node API that can save kind 'slides' is deployed. Until then an insert or
-- update with kind 'slides' fails the check. Tested on a throwaway local Postgres only.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).

begin;

set local lock_timeout = '10s';

alter table public.dua_artifacts drop constraint if exists dua_artifacts_kind_check;
alter table public.dua_artifacts add constraint dua_artifacts_kind_check
  check (kind in ('website', 'slides', 'document', 'image', 'code', 'data', 'other'));

notify pgrst, 'reload schema';

commit;
