-- Computers Phase 1: the owner links a computer (Windows, macOS or Linux) to Dua with a one-time
-- pair code, and the app shows whether it is on and the names of the folders the owner shared.
-- Phase 1 only records presence: no file contents, no paths and no commands ever reach this table.
--
-- Flow (apps/api/src/core/computers.mjs):
--   1. The owner taps "Add a computer": the API stores the SHA-256 hex of a new code in
--      pair_code_hash with a 10 minute pair_expires_at, and shows the code once.
--   2. The Dua helper on the computer sends that code: the API sets token_hash (SHA-256 hex of a new
--      secret token returned once to the helper), paired_at, name and platform, and clears the code.
--      One PATCH whose filter needs token_hash is null, so a code can pair only one computer.
--   3. The helper sends a heartbeat with its token every minute: last_seen_at and folders update.
--   4. The owner removes a computer: the row is deleted, so its token stops working at once.
--
-- dua_computers is service_role only: no policy exists for anon or authenticated, so no app token
-- can read a hash or write a row directly. The Node API checks the owner (resolveOwner, then
-- isAiOwner) before every owner route, and a stored token hash before every heartbeat.
--
-- Additive only: no existing table, function, policy or grant changes.
--
-- Rollback: supabase/rollbacks/202612270001_dua_computers.rollback.sql.

begin;

create table public.dua_computers (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null default '' check (char_length(name) <= 80),
  platform text not null default '' check (platform in ('', 'windows', 'macos', 'linux')),
  pair_code_hash text unique check (pair_code_hash ~ '^[0-9a-f]{64}$'),
  pair_expires_at timestamptz,
  token_hash text unique check (token_hash ~ '^[0-9a-f]{64}$'),
  folders text[] not null default '{}'
    check (cardinality(folders) <= 20 and char_length(array_to_string(folders, '/')) <= 2400),
  created_at timestamptz not null default now(),
  paired_at timestamptz,
  last_seen_at timestamptz,
  constraint dua_computers_paired_check check ((token_hash is null) = (paired_at is null)),
  constraint dua_computers_code_check check (
    token_hash is not null or (pair_code_hash is not null and pair_expires_at is not null))
);

create index dua_computers_owner_created on public.dua_computers (owner_id, created_at);

alter table public.dua_computers enable row level security;
revoke all on public.dua_computers from public, anon, authenticated;
grant all on public.dua_computers to service_role;

notify pgrst, 'reload schema';

commit;
