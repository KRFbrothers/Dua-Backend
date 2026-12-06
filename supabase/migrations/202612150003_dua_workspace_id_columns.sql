-- Workspaces, phase 3 of the workspace plan: a nullable `workspace_id` on every owner-scoped table.
-- Needs 202612150001 and 202612150002.
--
-- What it does, for each of the 28 tables that carry `owner_id`:
--   1. Adds `workspace_id uuid` (nullable), a foreign key to `dua_workspaces(id)` with
--      `on delete restrict` (a workspace is soft deleted; a hard delete must not wipe 28 tables), and
--      an index.
--   2. Fills it from the owner's workspace (`dua_workspaces.legacy_user_id = owner_id`), with that
--      table's own triggers switched off for the fill only (append-only guards and memory history
--      would refuse or record it). Rows whose owner is not in `auth.users` keep null.
--   3. Adds a `before insert or update of owner_id, workspace_id` trigger: `workspace_id` is always
--      set to the owner's workspace (created on first use by `dua_ensure_owner_workspace`). A value
--      sent by a client is ignored, so in this phase `workspace_id` is a pure function of `owner_id`
--      and nobody can point a row at someone else's workspace.
--
-- Why a trigger and no API change: the API that is live today never sends `workspace_id`, and every
-- row it writes still gets the right value, whichever order the owner applies this file and deploys.
-- The API does not read the column (responses are built field by field), and every `on_conflict`
-- target stays the same, so no client shape changes. Policies still check `owner_id` only.
--
-- Not here, on purpose (later phases, after owner decisions): `not null`, workspace RLS, the
-- `dua_agents` kind columns and any change to primary keys or unique constraints.
--
-- Locks: one transaction; each table is briefly locked while its column is added and filled. If the
-- API holds a lock longer than `lock_timeout`, the file stops with nothing applied: run it again.
--
-- Idempotent: `if not exists`, constraints and triggers added only if missing, and
-- the fill only touches rows that are still null.
--
-- Rollback: `supabase/rollbacks/202612150003_dua_workspace_id_columns.rollback.sql`.

begin;

set local lock_timeout = '10s';
set local statement_timeout = '15min';

create or replace function public.dua_set_workspace_id()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  new.workspace_id := public.dua_ensure_owner_workspace(new.owner_id);
  return new;
end $$;
revoke all on function public.dua_set_workspace_id() from public, anon, authenticated;

do $$
declare
  t text;
  n bigint;
begin
  foreach t in array array[
    'agent_notes', 'dua_agent_instructions', 'dua_agent_skills', 'dua_agent_triggers', 'dua_agents',
    'dua_artifact_comments', 'dua_artifact_shares', 'dua_artifact_versions', 'dua_artifacts',
    'dua_cloud_snapshots', 'dua_conversation_agents', 'dua_conversations', 'dua_daily_usage',
    'dua_device_tokens', 'dua_imagine_usage', 'dua_memories', 'dua_memories_scope_history',
    'dua_memory_versions', 'dua_messages', 'dua_notifications', 'dua_task_events', 'dua_tasks',
    'dua_voice_sessions', 'dua_voice_usage', 'dua_workflow_automation', 'dua_workflow_credentials',
    'dua_workflow_executions', 'dua_workflow_runs'
  ] loop
    execute format('alter table public.%I add column if not exists workspace_id uuid', t);

    if not exists (select 1 from pg_constraint where conname = t || '_workspace_fk') then
      execute format(
        'alter table public.%I add constraint %I foreign key (workspace_id) references public.dua_workspaces (id) on delete restrict',
        t, t || '_workspace_fk');
    end if;
    execute format('create index if not exists %I on public.%I (workspace_id)', t || '_workspace_idx', t);

    -- Owners without a workspace yet (rows written after phase 2): create theirs first.
    execute format(
      'select count(public.dua_ensure_owner_workspace(o.owner_id)) from (select distinct owner_id from public.%I where workspace_id is null and owner_id is not null) o',
      t);

    -- Fill with the table's own triggers off: the append-only guards (`dua_task_events`,
    -- `dua_memories_scope_history`, `dua_memory_versions`) refuse every update, and the
    -- `dua_memories` history triggers must not record a fill as a page edit. Foreign keys stay on.
    execute format('alter table public.%I disable trigger user', t);
    execute format(
      'update public.%I x set workspace_id = w.id from public.dua_workspaces w where w.legacy_user_id = x.owner_id and w.deleted_at is null and x.workspace_id is null',
      t);
    get diagnostics n = row_count;
    execute format('alter table public.%I enable trigger user', t);
    if n > 0 then
      raise notice 'dua workspace_id: % rows filled in %', n, t;
    end if;

    if not exists (select 1 from pg_trigger where tgname = t || '_set_workspace_id' and tgrelid = ('public.' || t)::regclass) then
      execute format(
      'create trigger %I before insert or update of owner_id, workspace_id on public.%I for each row execute function public.dua_set_workspace_id()',
      t || '_set_workspace_id', t);
    end if;
  end loop;
end $$;

commit;
