-- Workspaces, phase 2 of the workspace plan: one workspace for every user who owns rows today.
-- Needs 202612150001 (tables and helpers).
--
-- What it does:
--   1. `dua_ensure_owner_workspace(user)`: returns the live workspace whose `legacy_user_id` is that
--      user, creating it (kind 'workspace', name from the user's `full_name` or 'Workspace') with the
--      user as its only 'owner' member if it is missing. Returns null for null or for a user id that is
--      not in `auth.users` (an orphan row): such rows get no workspace and stay as they are.
--      Security definer, execute for service_role only. Phase 3's insert trigger calls it.
--   2. Calls it once for every distinct `owner_id` in the 28 owner-scoped tables.
--
-- Not done on purpose: friends in `dua_members` are NOT added to anyone's workspace. `dua_members`
-- has no owner column, so with more than one owner there is no correct mapping (plan gap G2.1), and
-- once policies move to workspaces (phase 5) a member would see the owner's rows. Each user keeps
-- exactly today's privacy: one workspace each, alone in it. Joining friends into one shared
-- workspace is an owner decision for a later phase.
--
-- Nothing reads workspaces yet, so the live API behaves the same before and after.
--
-- Idempotent: an existing workspace is reused, membership inserts skip conflicts.
--
-- Rollback: `supabase/rollbacks/202612150002_dua_workspaces_backfill.rollback.sql`.

begin;

create or replace function public.dua_ensure_owner_workspace(p_user uuid)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_name text;
  v_slug text;
begin
  if p_user is null then return null; end if;

  select w.id into v_id from public.dua_workspaces w
   where w.legacy_user_id = p_user and w.deleted_at is null;

  if v_id is null then
    select left(coalesce(nullif(btrim(u.raw_user_meta_data->>'full_name'), ''), 'Workspace'), 120)
      into v_name from auth.users u where u.id = p_user;
    if not found then return null; end if;

    v_slug := 'ws-' || replace(p_user::text, '-', '');
    -- A soft-deleted workspace of the same user keeps its slug; add a suffix then.
    if exists (select 1 from public.dua_workspaces w where w.slug = v_slug) then
      v_slug := v_slug || '-' || left(replace(gen_random_uuid()::text, '-', ''), 8);
    end if;

    insert into public.dua_workspaces (slug, name, kind, legacy_user_id)
    values (v_slug, v_name, 'workspace', p_user)
    on conflict do nothing
    returning id into v_id;

    -- Lost a race with a concurrent call: read the winner.
    if v_id is null then
      select w.id into v_id from public.dua_workspaces w
       where w.legacy_user_id = p_user and w.deleted_at is null;
      if v_id is null then
        raise exception 'dua_ensure_owner_workspace: could not create a workspace';
      end if;
    end if;
  end if;

  -- Usually already there: skip the write on the hot path (phase 3 calls this on every insert).
  if not exists (select 1 from public.dua_workspace_members m where m.workspace_id = v_id and m.user_id = p_user) then
    insert into public.dua_workspace_members (workspace_id, user_id, role)
    values (v_id, p_user, 'owner')
    on conflict do nothing;
  end if;

  return v_id;
end $$;
revoke all on function public.dua_ensure_owner_workspace(uuid) from public, anon, authenticated;
grant execute on function public.dua_ensure_owner_workspace(uuid) to service_role;

do $$
declare
  t text;
  made int := 0;
  orphans int := 0;
  r record;
begin
  for r in
    select o.owner_id from (
      select owner_id from public.agent_notes
      union select owner_id from public.dua_agent_instructions
      union select owner_id from public.dua_agent_skills
      union select owner_id from public.dua_agent_triggers
      union select owner_id from public.dua_agents
      union select owner_id from public.dua_artifact_comments
      union select owner_id from public.dua_artifact_shares
      union select owner_id from public.dua_artifact_versions
      union select owner_id from public.dua_artifacts
      union select owner_id from public.dua_cloud_snapshots
      union select owner_id from public.dua_conversation_agents
      union select owner_id from public.dua_conversations
      union select owner_id from public.dua_daily_usage
      union select owner_id from public.dua_device_tokens
      union select owner_id from public.dua_imagine_usage
      union select owner_id from public.dua_memories
      union select owner_id from public.dua_memories_scope_history
      union select owner_id from public.dua_memory_versions
      union select owner_id from public.dua_messages
      union select owner_id from public.dua_notifications
      union select owner_id from public.dua_task_events
      union select owner_id from public.dua_tasks
      union select owner_id from public.dua_voice_sessions
      union select owner_id from public.dua_voice_usage
      union select owner_id from public.dua_workflow_automation
      union select owner_id from public.dua_workflow_credentials
      union select owner_id from public.dua_workflow_executions
      union select owner_id from public.dua_workflow_runs
    ) o where o.owner_id is not null
  loop
    if public.dua_ensure_owner_workspace(r.owner_id) is null then
      orphans := orphans + 1;
    else
      made := made + 1;
    end if;
  end loop;
  raise notice 'dua workspaces backfill: % owners have a workspace, % owner ids are not in auth.users', made, orphans;
end $$;

commit;
