import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS, migrationTables } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202612310002_dua_team_runs.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202612310002_dua_team_runs.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202612310002 creates metadata-only team-run records with owner-scoped append-only RLS', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  const columns = sql.match(/create table public\.dua_team_runs\s*\(([\s\S]*?)\);/)[1]
    .split('\n')
    .map(column => column.trim())
    .filter(Boolean)
    .filter(column => !column.startsWith('foreign key') && !column.startsWith('on delete'))
    .map(column => column.split(/\s+/)[0]);

  assert.deepEqual(columns, ['id', 'owner_id', 'conversation_id', 'route', 'agent_ids', 'status', 'total_tokens', 'created_at']);
  assert.match(sql, /id uuid primary key default gen_random_uuid\(\)/);
  assert.match(sql, /owner_id uuid not null default auth\.uid\(\) references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /foreign key \(conversation_id, owner_id\) references public\.dua_conversations \(id, owner_id\)\s+on delete set null \(conversation_id\)/);
  assert.match(sql, /route text check \(route in \('single', 'team'\)\)/);
  assert.match(sql, /agent_ids text\[\] check \(cardinality\(agent_ids\) <= 3\)/);
  assert.match(sql, /status text check \(status in \('done', 'failed', 'token_limit'\)\)/);
  assert.match(sql, /total_tokens int/);
  assert.match(sql, /created_at timestamptz default now\(\)/);
  assert.match(sql, /create index dua_team_runs_owner_created_at on public\.dua_team_runs \(owner_id, created_at desc\)/);
  assert.match(sql, /alter table public\.dua_team_runs enable row level security/);
  assert.match(sql, /revoke all on public\.dua_team_runs from public, anon, authenticated/);
  assert.match(sql, /grant select, insert on public\.dua_team_runs to authenticated/);
  assert.match(sql, /for select to authenticated using \(owner_id = \(select auth\.uid\(\)\)\)/);
  assert.match(sql, /for insert to authenticated with check \(owner_id = \(select auth\.uid\(\)\)\)/);
  assert.doesNotMatch(sql, /grant [^;]*(update|delete)[^;]*to authenticated/i);
  assert.doesNotMatch(sql, /for (update|delete|all) to authenticated/i);
  assert.match(sql, /notify pgrst, 'reload schema';/);
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);

  const tables = await migrationTables();
  assert.equal(tables.has('dua_team_runs'), true);
});

test('202612310002 rollback removes only the team-run record table', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /drop table if exists public\.dua_team_runs;/);
  assert.match(rollback, /notify pgrst, 'reload schema';/);
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.doesNotMatch(rollback, /delete from|drop table if exists public\.dua_messages\b/i);
});