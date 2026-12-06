-- Rollback for 202612130001_dua_ai_and_tasks_clean.sql
--
-- Hand written. What it undoes:
--   1. `dua_tasks` goes back to `dua_orhan_tasks`, with its old index, constraint, policy, trigger
--      and function names, and `dua_tasks_reap` goes back to `dua_orhan_tasks_reap`.
--   2. Worker kind `tasks` goes back to `orhan`.
--   3. Agent id `dua-ai` goes back to `dua-work` (the official id before this change), the
--      conversation default goes back to `dua-agent` and the skill default to `dua-agent`, and the
--      catalog again reserves `dua-work` and `dua-agent` instead of `dua-ai`.
--
-- Data: no row is deleted except duplicates the forward file already merged. Lossy in one way: the
-- forward file turned both `dua-work` and `dua-agent` into `dua-ai`, so this file cannot tell them
-- apart and writes `dua-work` for all of them. The old API accepts both ids, so chats keep working.
--
-- Deploy the previous Node API and engine first (the ones serving `/api/orhan/tasks`), or the task
-- routes fail because `dua_tasks` and `dua_tasks_reap` are gone.
--
-- Apply with:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f 202612130001_dua_ai_and_tasks_clean.rollback.sql
--
-- Safe to run again: every step checks the current state first.

begin;

-- ---------------------------------------------------------------------------
-- 3. Worker kind: tasks -> orhan
-- ---------------------------------------------------------------------------
alter table public.dua_workers drop constraint if exists dua_workers_kind_check;
update public.dua_workers set kind = 'orhan' where kind = 'tasks';
alter table public.dua_workers add constraint dua_workers_kind_check
  check (kind in ('workflow', 'orhan', 'coding'));

create or replace function public.dua_worker_heartbeat(
  p_worker uuid, p_kind text, p_version text, p_capacity integer, p_active integer
) returns public.dua_workers language plpgsql security invoker set search_path = '' as $$
declare r public.dua_workers;
begin
  if p_kind not in ('workflow', 'orhan', 'coding') then raise exception 'invalid_worker_kind'; end if;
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

-- ---------------------------------------------------------------------------
-- 2. Tasks: dua_tasks -> dua_orhan_tasks
-- ---------------------------------------------------------------------------
drop function if exists public.dua_tasks_reap(integer);
drop trigger if exists dua_tasks_prune on public.dua_tasks;
drop function if exists public.dua_tasks_prune();

do $$
declare
  pair text[];
begin
  if to_regclass('public.dua_tasks') is not null and to_regclass('public.dua_orhan_tasks') is null then
    alter table public.dua_tasks rename to dua_orhan_tasks;
  end if;

  foreach pair slice 1 in array array[
    ['dua_tasks_pkey', 'dua_orhan_tasks_pkey'],
    ['dua_tasks_owner_id_fkey', 'dua_orhan_tasks_owner_id_fkey'],
    ['dua_tasks_task_id_check', 'dua_orhan_tasks_task_id_check'],
    ['dua_tasks_title_check', 'dua_orhan_tasks_title_check'],
    ['dua_tasks_prompt_check', 'dua_orhan_tasks_prompt_check'],
    ['dua_tasks_status_check', 'dua_orhan_tasks_status_check'],
    ['dua_tasks_error_check', 'dua_orhan_tasks_error_check'],
    ['dua_tasks_run_count_check', 'dua_orhan_tasks_run_count_check'],
    ['dua_tasks_started_at_ms_check', 'dua_orhan_tasks_started_at_ms_check'],
    ['dua_tasks_created_at_ms_check', 'dua_orhan_tasks_created_at_ms_check'],
    ['dua_tasks_updated_at_ms_check', 'dua_orhan_tasks_updated_at_ms_check'],
    ['dua_tasks_end_reason_check', 'dua_orhan_tasks_end_reason_check'],
    ['dua_tasks_finished_at_ms_check', 'dua_orhan_tasks_finished_at_ms_check'],
    ['dua_tasks_stopped_at_ms_check', 'dua_orhan_tasks_stopped_at_ms_check'],
    ['dua_tasks_parent_fk', 'dua_orhan_tasks_parent_fk'],
    ['dua_tasks_root_fk', 'dua_orhan_tasks_root_fk'],
    ['dua_tasks_attempt_check', 'dua_orhan_tasks_attempt_check'],
    ['dua_tasks_idempotency_check', 'dua_orhan_tasks_idempotency_check']
  ] loop
    if exists (select 1 from pg_constraint where conrelid = 'public.dua_orhan_tasks'::regclass and conname = pair[1]) then
      execute format('alter table public.dua_orhan_tasks rename constraint %I to %I', pair[1], pair[2]);
    end if;
  end loop;

  foreach pair slice 1 in array array[
    ['dua_tasks_owner_updated', 'dua_orhan_tasks_owner_updated'],
    ['dua_tasks_idempotency', 'dua_orhan_tasks_idempotency'],
    ['dua_tasks_parent', 'dua_orhan_tasks_parent'],
    ['dua_tasks_thread', 'dua_orhan_tasks_thread']
  ] loop
    if to_regclass('public.' || pair[1]) is not null then
      execute format('alter index public.%I rename to %I', pair[1], pair[2]);
    end if;
  end loop;

  foreach pair slice 1 in array array[
    ['dua_tasks_select_own', 'dua_orhan_tasks_select_own'],
    ['dua_tasks_insert_own', 'dua_orhan_tasks_insert_own'],
    ['dua_tasks_update_own', 'dua_orhan_tasks_update_own']
  ] loop
    if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'dua_orhan_tasks' and policyname = pair[1]) then
      execute format('alter policy %I on public.dua_orhan_tasks rename to %I', pair[1], pair[2]);
    end if;
  end loop;
end $$;

-- Body and grants as in 202611090001_dua_orhan_tasks.sql.
create or replace function public.dua_orhan_tasks_prune()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  delete from public.dua_orhan_tasks where owner_id = new.owner_id and task_id in (
    select task_id from public.dua_orhan_tasks where owner_id = new.owner_id order by updated_at_ms desc, task_id offset 30);
  return null;
end $$;
revoke all on function public.dua_orhan_tasks_prune() from public, anon, authenticated;
drop trigger if exists dua_orhan_tasks_prune on public.dua_orhan_tasks;
create trigger dua_orhan_tasks_prune after insert on public.dua_orhan_tasks for each row execute function public.dua_orhan_tasks_prune();

-- Body and grants as in 202611270001_dua_task_lifecycle_workers.sql.
create or replace function public.dua_orhan_tasks_reap(p_max_minutes integer default 10)
returns setof public.dua_orhan_tasks language plpgsql security invoker set search_path = '' as $$
declare r public.dua_orhan_tasks;
begin
  for r in
    update public.dua_orhan_tasks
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
revoke all on function public.dua_orhan_tasks_reap(integer) from public, anon, authenticated;
grant execute on function public.dua_orhan_tasks_reap(integer) to service_role;

-- ---------------------------------------------------------------------------
-- 1. Agent ids: dua-ai -> dua-work, old defaults and catalog reservation back
-- ---------------------------------------------------------------------------
alter table public.dua_agent_catalog drop constraint if exists dua_agent_catalog_slug_check;
alter table public.dua_agent_catalog add constraint dua_agent_catalog_slug_check
  check (slug ~ '^[a-z0-9][a-z0-9-]{0,63}$' and slug not in ('catalog', 'install', 'generate-prompt', 'dua-work', 'dua-agent'));

update public.dua_notifications set agent_id = 'dua-work' where agent_id = 'dua-ai';
update public.dua_artifacts set agent_id = 'dua-work' where agent_id = 'dua-ai';
update public.dua_agent_triggers set agent_id = 'dua-work' where agent_id = 'dua-ai';
update public.dua_agent_instructions set agent_id = 'dua-work' where agent_id = 'dua-ai';
update public.dua_agent_skills set agent_id = 'dua-work' where agent_id = 'dua-ai';
alter table public.dua_agent_skills alter column agent_id set default 'dua-agent';

delete from public.dua_agents a
where a.id = 'dua-ai' and exists (select 1 from public.dua_agents b where b.owner_id = a.owner_id and b.id = 'dua-work');
update public.dua_agents set id = 'dua-work', name = 'Dua Work' where id = 'dua-ai';

delete from public.dua_conversation_agents a
where a.agent_id = 'dua-ai'
  and exists (select 1 from public.dua_conversation_agents b where b.conversation_id = a.conversation_id and b.agent_id = 'dua-work');
update public.dua_conversation_agents set agent_id = 'dua-work' where agent_id = 'dua-ai';

update public.dua_messages set agent_id = 'dua-work' where agent_id = 'dua-ai';
update public.dua_conversations set agent_id = 'dua-work' where agent_id = 'dua-ai';
alter table public.dua_conversations alter column agent_id set default 'dua-agent';

commit;
