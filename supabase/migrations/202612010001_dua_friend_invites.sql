-- Friend circle invites: the owner creates a one-time invite code in the app and
-- shares it; a friend who signs up or signs in with that code becomes a member.
-- Replaces typing every friend's email into DUA_FRIEND_EMAILS (which still works).
--
-- dua_invites stores only the SHA-256 hex of a code, never the code itself, so a
-- database read cannot be turned into a working invite.
-- dua_members is the friend list the Node API checks on every friend request.
--
-- Both tables are service_role only: no policy exists for anon or authenticated,
-- so a friend's token cannot read the list, create an invite or add themselves.
-- The Node API checks the owner (DUA_ALLOWED_EMAIL) before it touches either table.
--
-- dua_redeem_invite is the only way in: it locks the invite row, refuses a used,
-- revoked or expired code, enforces the member limit under an advisory lock and
-- records the member and the use in one transaction. EXECUTE is service_role only.
--
-- Additive only: no existing table, function, policy or grant changes.
--
-- Rollback: supabase/rollbacks/202612010001_dua_friend_invites.rollback.sql.

begin;

create table public.dua_invites (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_by uuid references auth.users(id) on delete set null,
  used_at timestamptz,
  revoked_at timestamptz
);

create table public.dua_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  email text not null check (char_length(email) between 3 and 254),
  invite_id uuid references public.dua_invites(id) on delete set null,
  joined_at timestamptz not null default now()
);

alter table public.dua_invites enable row level security;
alter table public.dua_members enable row level security;
revoke all on public.dua_invites from public, anon, authenticated;
revoke all on public.dua_members from public, anon, authenticated;
grant all on public.dua_invites to service_role;
grant all on public.dua_members to service_role;

create function public.dua_redeem_invite(p_code_hash text, p_user uuid, p_email text, p_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
 v_invite uuid;
begin
 if p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' or p_user is null
    or p_email is null or p_limit is null or p_limit < 1 then
  return jsonb_build_object('ok', false, 'reason', 'invalid');
 end if;
 if exists (select 1 from public.dua_members where user_id = p_user) then
  return jsonb_build_object('ok', true, 'reason', 'already_member');
 end if;
 select id into v_invite from public.dua_invites
  where code_hash = p_code_hash and used_at is null and revoked_at is null
    and expires_at > pg_catalog.now()
  for update;
 if v_invite is null then
  return jsonb_build_object('ok', false, 'reason', 'invalid');
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('public.dua_members'));
 if (select count(*) from public.dua_members) >= p_limit then
  return jsonb_build_object('ok', false, 'reason', 'full');
 end if;
 insert into public.dua_members (user_id, email, invite_id)
  values (p_user, pg_catalog.lower(p_email), v_invite);
 update public.dua_invites set used_by = p_user, used_at = pg_catalog.now() where id = v_invite;
 return jsonb_build_object('ok', true, 'reason', 'joined');
end;
$$;

revoke all on function public.dua_redeem_invite(text, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.dua_redeem_invite(text, uuid, text, integer) to service_role;

commit;
