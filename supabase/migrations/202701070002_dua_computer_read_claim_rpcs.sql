-- Single-call RPCs for Dua helper read claiming and heartbeat check-ins.
--
-- 1. public.dua_computer_claim_reads(p_token_hash, p_since):
--    Combines helper token lookup on public.dua_computers and queued-read claiming on
--    public.dua_computer_reads into one database round-trip for POST /api/computers/reads/next.
-- 2. public.dua_computer_heartbeat_and_claim(p_token_hash, p_folders, p_since):
--    Updates last_seen_at and folders on public.dua_computers and atomically claims any waiting
--    reads in the same round-trip so deep-idle heartbeats wake the helper into burst mode at once.
--
-- Both functions are security invoker with search_path = '' and executable by service_role only,
-- preserving service_role isolation on public.dua_computers and public.dua_computer_reads.
-- Additive only: no existing table, column, policy or function changes.
-- Apply by the owner, one file at a time, in the Supabase SQL Editor (AGENTS.md 4.12).
-- Rollback: supabase/rollbacks/202701070002_dua_computer_read_claim_rpcs.rollback.sql.

begin;
set local lock_timeout = '10s';

create or replace function public.dua_computer_claim_reads(
  p_token_hash text,
  p_since timestamptz
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_computer_id uuid;
  v_reads jsonb;
begin
  select id into v_computer_id
  from public.dua_computers
  where token_hash = p_token_hash
  limit 1;

  if v_computer_id is null then
    return jsonb_build_object('found', false, 'reads', '[]'::jsonb);
  end if;

  with claimed as (
    update public.dua_computer_reads
    set status = 'sent'
    where computer_id = v_computer_id
      and status = 'queued'
      and created_at > p_since
    returning id, kind, folder, path, created_at
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object('id', id, 'kind', kind, 'folder', folder, 'path', path)
      order by created_at asc
    ),
    '[]'::jsonb
  ) into v_reads
  from claimed;

  return jsonb_build_object(
    'found', true,
    'computer_id', v_computer_id,
    'reads', v_reads
  );
end $$;

revoke all on function public.dua_computer_claim_reads(text, timestamptz) from public, anon, authenticated;
grant execute on function public.dua_computer_claim_reads(text, timestamptz) to service_role;

create or replace function public.dua_computer_heartbeat_and_claim(
  p_token_hash text,
  p_folders text[],
  p_since timestamptz
) returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_computer record;
  v_reads jsonb;
begin
  update public.dua_computers
  set last_seen_at = now(),
      folders = coalesce(p_folders, '{}'::text[])
  where token_hash = p_token_hash
  returning id, name, platform, folders, paired_at, last_seen_at, token_hash
  into v_computer;

  if not found then
    return jsonb_build_object('found', false);
  end if;

  with claimed as (
    update public.dua_computer_reads
    set status = 'sent'
    where computer_id = v_computer.id
      and status = 'queued'
      and created_at > p_since
    returning id, kind, folder, path, created_at
  )
  select coalesce(
    jsonb_agg(
      jsonb_build_object('id', id, 'kind', kind, 'folder', folder, 'path', path)
      order by created_at asc
    ),
    '[]'::jsonb
  ) into v_reads
  from claimed;

  return jsonb_build_object(
    'found', true,
    'computer', jsonb_build_object(
      'id', v_computer.id,
      'name', v_computer.name,
      'platform', v_computer.platform,
      'folders', v_computer.folders,
      'paired_at', v_computer.paired_at,
      'last_seen_at', v_computer.last_seen_at,
      'token_hash', v_computer.token_hash
    ),
    'reads', v_reads
  );
end $$;

revoke all on function public.dua_computer_heartbeat_and_claim(text, text[], timestamptz) from public, anon, authenticated;
grant execute on function public.dua_computer_heartbeat_and_claim(text, text[], timestamptz) to service_role;

notify pgrst, 'reload schema';

commit;
