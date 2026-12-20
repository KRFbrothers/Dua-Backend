-- Computers Phase 2: Dua AI reads files in the folders the owner shared from a linked computer.
-- Read only: Dua can list a shared folder and read one text file in it. Nothing is written, moved,
-- deleted or run on the computer (that is Phase 3, with a yes for each action).
--
-- Flow (apps/api/src/core/computers.mjs):
--   1. Dua AI (owner token) calls POST /api/computers/:id/files with a folder NAME and a relative path.
--      The API checks the owner and that the computer is linked, on and shares that folder, then stores
--      one row here (kind list or read, status queued) and waits up to 20 seconds.
--   2. The Dua helper on that computer asks POST /api/computers/reads/next every few seconds with its
--      token; the API marks its queued rows sent and hands them over.
--   3. The helper lists or reads inside that shared folder only and answers POST /api/computers/reads/:id;
--      the API stores the result (at most 256 KB of text) with status done or failed.
--   4. The API returns the result to Dua AI and deletes the row at once. Rows older than 10 minutes are
--      deleted on the next request too, so file text never stays here.
--
-- dua_computer_reads is service_role only, like dua_computers: no policy exists for anon or
-- authenticated, so no app token can read a result or queue a read directly.
--
-- Additive only: no existing table, function, policy or grant changes.
-- Order: apply 202612270001_dua_computers.sql first (this table points at it), then this file, then
-- deploy the API code that answers /api/computers/:id/files.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701030001_dua_computer_reads.rollback.sql.

begin;
set local lock_timeout = '10s';

create table public.dua_computer_reads (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  computer_id uuid not null references public.dua_computers(id) on delete cascade,
  kind text not null check (kind in ('list', 'read')),
  folder text not null check (char_length(folder) between 1 and 100 and folder !~ '[[:cntrl:]/\\]'),
  path text not null default '' check (char_length(path) <= 1000 and path !~ '[[:cntrl:]]'),
  status text not null default 'queued' check (status in ('queued', 'sent', 'done', 'failed')),
  result text check (result is null or char_length(result) <= 262144),
  error text check (error is null or char_length(error) <= 300),
  created_at timestamptz not null default now(),
  done_at timestamptz
);

create index dua_computer_reads_computer_status on public.dua_computer_reads (computer_id, status, created_at);
create index dua_computer_reads_created on public.dua_computer_reads (created_at);

alter table public.dua_computer_reads enable row level security;
revoke all on public.dua_computer_reads from public, anon, authenticated;
grant all on public.dua_computer_reads to service_role;

notify pgrst, 'reload schema';

commit;
