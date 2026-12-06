-- Clean break (owner decision, 2026-12-06, no external users yet):
--   1. One official agent `dua-ai` (Dua AI). Stored `dua-work` and `dua-agent` ids become `dua-ai`.
--   2. The legacy task table `dua_orhan_tasks` becomes `dua_tasks`, with every index, constraint,
--      policy, trigger and function renamed to match. The reaper RPC is now `dua_tasks_reap`.
--   3. The worker kind `orhan` becomes `tasks` in `dua_workers`.
--
-- Not touched: `dua_workflow*` tables and functions (a separate system), `dua_task_events` (it has
-- no foreign key to the task table, only `owner_id` + `task_id` text, so the rename does not affect it).
-- `dua_orhan_tasks` was never in the `supabase_realtime` publication, so nothing changes there either.
-- There was never a `dua_orhan_tasks_lifecycle` view: `202611250001_dua_orhan_tasks_lifecycle.sql`
-- only added columns, and the API maps lifecycle values in code.
--
-- Deploy order: apply this file, then deploy the matching Node API and engine. The old API reads
-- `dua_orhan_tasks` and calls `dua_orhan_tasks_reap`, so it fails until the new API is live.
-- Rollback: `supabase/rollbacks/202612130001_dua_ai_and_tasks_clean.rollback.sql`.
--
-- Safe to run again: every step checks the current state first.

begin;

-- ---------------------------------------------------------------------------
-- 1. Agent ids: dua-work / dua-agent -> dua-ai
-- ---------------------------------------------------------------------------
alter table public.dua_conversations alter column agent_id set default 'dua-ai';
update public.dua_conversations set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');

update public.dua_messages set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');

-- (conversation_id, agent_id) is the primary key: drop a legacy row when the conversation
-- already has dua-ai, and keep one legacy row (the oldest) to rename otherwise.
delete from public.dua_conversation_agents a
where a.agent_id in ('dua-work', 'dua-agent')
  and (
    exists (select 1 from public.dua_conversation_agents b
            where b.conversation_id = a.conversation_id and b.agent_id = 'dua-ai')
    or exists (select 1 from public.dua_conversation_agents b
               where b.conversation_id = a.conversation_id
                 and b.agent_id in ('dua-work', 'dua-agent')
                 and (b.added_at, b.agent_id) < (a.added_at, a.agent_id))
  );
update public.dua_conversation_agents set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');

-- dua_agents keeps the owner's overrides of the official agent; (id, owner_id) is the primary key.
-- Keep the newest legacy row per owner when no dua-ai row exists, drop the rest.
delete from public.dua_agents a
where a.id in ('dua-work', 'dua-agent')
  and (
    exists (select 1 from public.dua_agents b where b.owner_id = a.owner_id and b.id = 'dua-ai')
    or exists (select 1 from public.dua_agents b
               where b.owner_id = a.owner_id
                 and b.id in ('dua-work', 'dua-agent')
                 and (b.updated_at, b.id) > (a.updated_at, a.id))
  );
update public.dua_agents set id = 'dua-ai', name = 'Dua AI' where id in ('dua-work', 'dua-agent');

alter table public.dua_agent_skills alter column agent_id set default 'dua-ai';
update public.dua_agent_skills set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');
update public.dua_agent_instructions set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');
update public.dua_agent_triggers set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');
update public.dua_artifacts set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');
update public.dua_notifications set agent_id = 'dua-ai' where agent_id in ('dua-work', 'dua-agent');

-- The catalog may never hold the official agent's slug.
do $$
begin
  if exists (select 1 from public.dua_agent_catalog where slug = 'dua-ai') then
    raise exception 'dua_agent_catalog already has a row with slug dua-ai; rename or delete it first';
  end if;
end $$;
alter table public.dua_agent_catalog drop constraint if exists dua_agent_catalog_slug_check;
alter table public.dua_agent_catalog add constraint dua_agent_catalog_slug_check
  check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$' and slug not in ('catalog', 'install', 'generate-prompt', 'dua-ai'));

-- ---------------------------------------------------------------------------
-- 2. Tasks: dua_orhan_tasks -> dua_tasks
-- ---------------------------------------------------------------------------
do $$
declare
  pair text[];
begin
  if to_regclass('public.dua_orhan_tasks') is not null and to_regclass('public.dua_tasks') is null then
    alter table public.dua_orhan_tasks rename to dua_tasks;
  end if;

  -- Constraints (the primary key also renames its index).
  foreach pair slice 1 in array array[
    ['dua_orhan_tasks_pkey', 'dua_tasks_pkey'],
    ['dua_orhan_tasks_owner_id_fkey', 'dua_tasks_owner_id_fkey'],
    ['dua_orhan_tasks_task_id_check', 'dua_tasks_task_id_check'],
    ['dua_orhan_tasks_title_check', 'dua_tasks_title_check'],
    ['dua_orhan_tasks_prompt_check', 'dua_tasks_prompt_check'],
    ['dua_orhan_tasks_status_check', 'dua_tasks_status_check'],
    ['dua_orhan_tasks_error_check', 'dua_tasks_error_check'],
    ['dua_orhan_tasks_run_count_check', 'dua_tasks_run_count_check'],
    ['dua_orhan_tasks_started_at_ms_check', 'dua_tasks_started_at_ms_check'],
    ['dua_orhan_tasks_created_at_ms_check', 'dua_tasks_created_at_ms_check'],
    ['dua_orhan_tasks_updated_at_ms_check', 'dua_tasks_updated_at_ms_check'],
    ['dua_orhan_tasks_end_reason_check', 'dua_tasks_end_reason_check'],
    ['dua_orhan_tasks_finished_at_ms_check', 'dua_tasks_finished_at_ms_check'],
    ['dua_orhan_tasks_stopped_at_ms_check', 'dua_tasks_stopped_at_ms_check'],
    ['dua_orhan_tasks_parent_fk', 'dua_tasks_parent_fk'],
    ['dua_orhan_tasks_root_fk', 'dua_tasks_root_fk'],
    ['dua_orhan_tasks_attempt_check', 'dua_tasks_attempt_check'],
    ['dua_orhan_tasks_idempotency_check', 'dua_tasks_idempotency_check']
  ] loop
    if exists (select 1 from pg_constraint where conrelid = 'public.dua_tasks'::regclass and conname = pair[1]) then
      execute format('alter table public.dua_tasks rename constraint %I to %I', pair[1], pair[2]);
    end if;
  end loop;

  -- Plain indexes.
  foreach pair slice 1 in array array[
    ['dua_orhan_tasks_owner_updated', 'dua_tasks_owner_updated'],
    ['dua_orhan_tasks_idempotency', 'dua_tasks_idempotency'],
    ['dua_orhan_tasks_parent', 'dua_tasks_parent'],
    ['dua_orhan_tasks_thread', 'dua_tasks_thread']
  ] loop
    if to_regclass('public.' || pair[1]) is not null then
      execute format('alter index public.%I rename to %I', pair[1], pair[2]);
    end if;
  end loop;

  -- RLS policies (same rules, new names).
  foreach pair slice 1 in array array[
    ['dua_orhan_tasks_select_own', 'dua_tasks_select_own'],
    ['dua_orhan_tasks_insert_own', 'dua_tasks_insert_own'],
    ['dua_orhan_tasks_update_own', 'dua_tasks_update_own']
  ] loop
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'dua_tasks' and policyname = pair[1]) then
      execute format('alter policy %I on public.dua_tasks rename to %I', pair[1], pair[2]);
    end if;
  end loop;
end $$;

-- Prune trigger: the old function body names the old table, so it is replaced, not renamed.
create or replace function public.dua_tasks_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_tasks where owner_id = new.owner_id and task_id in (
    select task_id from public.dua_tasks where owner_id = new.owner_id order by updated_at_ms desc, task_id offset 30);
  return null;
end $$;
revoke all on function public.dua_tasks_prune() from public, anon, authenticated;
drop trigger if exists dua_orhan_tasks_prune on public.dua_tasks;
drop trigger if exists dua_tasks_prune on public.dua_tasks;
create trigger dua_tasks_prune after insert on public.dua_tasks for each row execute function public.dua_tasks_prune();
drop function if exists public.dua_orhan_tasks_prune();

-- Reaper RPC: same body and grants as dua_orhan_tasks_reap (202611270001), new table and name.
drop function if exists public.dua_orhan_tasks_reap(integer);
create or replace function public.dua_tasks_reap(p_max_minutes integer default 10)
returns setof public.dua_tasks language plpgsql security invoker set search_path = '' as $$
declare r public.dua_tasks;
begin
  for r in
    update public.dua_tasks
    set status = 'failed',
        end_reason = 'timeout',
        error = 'This task reached its ' || greatest(1, p_max_minutes) || ' minute limit.',
        finished_at_ms = (extract(epoch from now()) * 1000)::bigint,
        updated_at_ms = (extract(epoch from now()) * 1000)::bigint
    where status = 'running'
      and started_at_ms > 0
      and started_at_ms < (extract(epoch from now()) * 1000)::bigint - greatest(1, p_max_minutes) * 60000
    returning *
  loop
    return next r;
  end loop;
end $$;
revoke all on function public.dua_tasks_reap(integer) from public, anon, authenticated;
grant execute on function public.dua_tasks_reap(integer) to service_role;

-- ---------------------------------------------------------------------------
-- 3. Worker kind: orhan -> tasks
-- ---------------------------------------------------------------------------
alter table public.dua_workers drop constraint if exists dua_workers_kind_check;
update public.dua_workers set kind = 'tasks' where kind = 'orhan';
alter table public.dua_workers add constraint dua_workers_kind_check
  check (kind in ('workflow', 'tasks', 'coding'));

create or replace function public.dua_worker_heartbeat(
  p_worker uuid, p_kind text, p_version text, p_capacity integer, p_active integer
) returns public.dua_workers language plpgsql security invoker set search_path = '' as $$
declare r public.dua_workers;
begin
  if p_kind not in ('workflow', 'tasks', 'coding') then raise exception 'invalid_worker_kind'; end if;
  insert into public.dua_workers (worker_id, kind, version, capacity, active_jobs, last_seen, draining)
  values (p_worker, p_kind, coalesce(p_version, ''), greatest(1, coalesce(p_capacity, 1)), greatest(0, coalesce(p_active, 0)), now(), false)
  on conflict (worker_id) do update set
    kind = excluded.kind,
    version = excluded.version,
    capacity = excluded.capacity,
    active_jobs = excluded.active_jobs,
    last_seen = now()
  returning * into r;
  return r;
end $$;
revoke all on function public.dua_worker_heartbeat(uuid, text, text, integer, integer) from public, anon, authenticated;
grant execute on function public.dua_worker_heartbeat(uuid, text, text, integer, integer) to service_role;

commit;
