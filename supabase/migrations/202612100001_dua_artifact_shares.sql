-- Step 6: share an artifact into a group, and comment on it.
--
-- What it adds:
--   1. dua_artifact_shares (owner_id, artifact_id, conversation_id): the artifact's owner puts it into a
--      conversation they own or are a member of. Only the owner writes or removes their own shares.
--   2. dua_can_read_artifact(owner, artifact): security definer helper. True for the artifact's owner, and
--      for anyone who owns or is a member of a conversation the artifact is shared into. Policies use it
--      so a policy never queries a table through its own RLS.
--   3. Additive SELECT policies on dua_artifacts and dua_artifact_versions through that helper, so a group
--      member can read a shared artifact and its versions. Writes stay owner-only: a member can never
--      rename, revise or delete someone else's artifact. Existing owner policies are untouched.
--   4. dua_artifact_comments: a comment on an artifact by anyone who can read it. The author deletes
--      their own comment; the artifact's owner can delete any comment on their artifact.
-- Removing a share, or the sharer or the reader leaving the group, ends read access at once (the helper is
-- evaluated per query).
-- Comments stay with the artifact and are removed with it.
--
-- Rollback: supabase/rollbacks/202612100001_dua_artifact_shares.rollback.sql.
-- Needs 202612020001_dua_conversation_members.sql (dua_is_conversation_member). Run once in the
-- Supabase SQL Editor.

begin;

create table public.dua_artifact_shares (
  owner_id uuid not null default auth.uid(),
  artifact_id text not null,
  conversation_id uuid not null references public.dua_conversations(id) on delete cascade,
  shared_at timestamptz not null default now(),
  primary key (owner_id, artifact_id, conversation_id),
  foreign key (owner_id, artifact_id) references public.dua_artifacts(owner_id, artifact_id) on delete cascade
);
create index dua_artifact_shares_conversation on public.dua_artifact_shares (conversation_id, shared_at desc);

create function public.dua_can_read_artifact(p_owner uuid, p_artifact text)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_owner = (select auth.uid()) or exists (
    select 1 from public.dua_artifact_shares s
     where s.owner_id = p_owner and s.artifact_id = p_artifact
       -- The sharer must still be in that conversation: leaving or being removed ends the share.
       and (
         exists (select 1 from public.dua_conversation_members m
                  where m.conversation_id = s.conversation_id and m.user_id = s.owner_id)
         or exists (select 1 from public.dua_conversations c
                     where c.id = s.conversation_id and c.owner_id = s.owner_id)
       )
       and (
         exists (select 1 from public.dua_conversation_members m
                  where m.conversation_id = s.conversation_id and m.user_id = (select auth.uid()))
         or exists (select 1 from public.dua_conversations c
                     where c.id = s.conversation_id and c.owner_id = (select auth.uid()))
       )
  );
$$;
revoke all on function public.dua_can_read_artifact(uuid, text) from public, anon;
grant execute on function public.dua_can_read_artifact(uuid, text) to authenticated, service_role;

alter table public.dua_artifact_shares enable row level security;
revoke all on public.dua_artifact_shares from public, anon, authenticated;
grant select, insert, delete on public.dua_artifact_shares to authenticated;
grant all on public.dua_artifact_shares to service_role;

create policy dua_artifact_shares_select on public.dua_artifact_shares for select to authenticated
  using (
    owner_id = (select auth.uid())
    or public.dua_is_conversation_member(conversation_id)
    or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
  );

create policy dua_artifact_shares_insert_own on public.dua_artifact_shares for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and (
      public.dua_is_conversation_member(conversation_id)
      or exists (select 1 from public.dua_conversations c where c.id = conversation_id and c.owner_id = (select auth.uid()))
    )
  );

create policy dua_artifact_shares_delete_own on public.dua_artifact_shares for delete to authenticated
  using (owner_id = (select auth.uid()));

create policy dua_artifacts_select_shared on public.dua_artifacts for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

create policy dua_artifact_versions_select_shared on public.dua_artifact_versions for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

create table public.dua_artifact_comments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  artifact_id text not null,
  author_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  body text not null check (char_length(body) between 1 and 2000 and body = btrim(body)),
  created_at timestamptz not null default now(),
  foreign key (owner_id, artifact_id) references public.dua_artifacts(owner_id, artifact_id) on delete cascade
);
create index dua_artifact_comments_artifact on public.dua_artifact_comments (owner_id, artifact_id, created_at);

alter table public.dua_artifact_comments enable row level security;
revoke all on public.dua_artifact_comments from public, anon, authenticated;
grant select, insert, delete on public.dua_artifact_comments to authenticated;
grant all on public.dua_artifact_comments to service_role;

create policy dua_artifact_comments_select on public.dua_artifact_comments for select to authenticated
  using (public.dua_can_read_artifact(owner_id, artifact_id));

create policy dua_artifact_comments_insert on public.dua_artifact_comments for insert to authenticated
  with check (author_id = (select auth.uid()) and public.dua_can_read_artifact(owner_id, artifact_id));

create policy dua_artifact_comments_delete on public.dua_artifact_comments for delete to authenticated
  using (author_id = (select auth.uid()) or owner_id = (select auth.uid()));

commit;
