// 202701010001 removes the friends part from the database (owner decision 2026-12-15). It is only
// written here, never applied by CI or the bot: the owner runs it by hand after deploy and testing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS, migrationTables } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202701010001_dua_remove_friends.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701010001_dua_remove_friends.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');
const GONE_TABLES = ['dua_invites', 'dua_members', 'dua_conversation_members', 'dua_artifact_shares', 'dua_artifact_comments'];
const GONE_FUNCTIONS = ['dua_redeem_invite', 'dua_is_conversation_member', 'dua_can_read_artifact', 'dua_conversation_members_dm_guard'];

test('202701010001 runs in one transaction, says it is applied by hand after deploy, and deletes only DMs and friend groups', async () => {
  const raw = await readFile(MIG, 'utf8');
  assert.match(raw, /by hand/i);
  assert.match(raw, /ONLY AFTER the API[\s\S]*deployed and tested/);
  assert.match(raw, /backup/i);
  const sql = strip(raw).trim();
  assert.match(sql, /^begin;/);
  assert.match(sql, /commit;$/);
  assert.match(sql, /set local lock_timeout = '10s';/);
  // The row delete runs only while the kind column still exists, so a second run is a no-op.
  assert.match(sql, /information_schema\.columns[\s\S]*column_name = 'kind'[\s\S]*delete from public\.dua_conversations where kind = 'dm' or agent_id = 'friend-group'/);
  assert.equal((sql.match(/\bdelete from\b/g) || []).length, 1, 'no other rows are deleted');
  assert.equal(/dua_team_runs|truncate/.test(sql), false, 'team-run records and other data are untouched');
  // Every drop is guarded so the file is safe to run twice.
  for (const line of sql.split('\n').map(l => l.trim()).filter(l => /^(drop|alter table .* drop)/.test(l))) {
    assert.match(line, /if exists/, line);
  }
});

test('202701010001 drops every friend table, column and function, shares before members before invites', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  for (const table of GONE_TABLES) assert.match(sql, new RegExp('drop table if exists public\\.' + table + '\\b'), table);
  for (const fn of GONE_FUNCTIONS) assert.match(sql, new RegExp('drop function if exists public\\.' + fn + '\\('), fn);
  for (const column of ['dm_user_b', 'dm_user_a', 'kind']) assert.match(sql, new RegExp('alter table public\\.dua_conversations drop column if exists ' + column + ';'));
  assert.match(sql, /alter table public\.dua_messages drop column if exists sender_id;/);
  const at = text => { const index = sql.indexOf(text); assert.ok(index >= 0, text); return index; };
  assert.ok(at('delete from public.dua_conversations') < at('drop column if exists kind'), 'rows go before the column that finds them');
  assert.ok(at('drop table if exists public.dua_artifact_shares') < at('drop table if exists public.dua_conversation_members'));
  assert.ok(at('drop table if exists public.dua_conversation_members') < at('drop table if exists public.dua_members'));
  assert.ok(at('drop table if exists public.dua_members') < at('drop table if exists public.dua_invites'));
});

test('the 202701010001 rollback re-creates the empty tables, columns and functions idempotently', async () => {
  const raw = await readFile(ROLLBACK, 'utf8');
  assert.match(raw, /empty/i);
  const sql = strip(raw);
  for (const table of GONE_TABLES) assert.match(sql, new RegExp('create table if not exists public\\.' + table + '\\b'), table);
  for (const fn of GONE_FUNCTIONS) assert.match(sql, new RegExp('create or replace function public\\.' + fn + '\\('), fn);
  for (const column of ['kind', 'dm_user_a', 'dm_user_b']) assert.match(sql, new RegExp('add column if not exists ' + column + '\\b'));
  assert.match(sql, /alter table public\.dua_messages add column if not exists sender_id\b/);
  // Function bodies (between $$ or $fn$ quotes) are the re-created functions themselves, not statements run now.
  const statements = sql.replace(/\$(\w*)\$[\s\S]*?\$\1\$/g, '');
  assert.equal(/\binsert into\b|\bdelete from\b|dua_team_runs/.test(statements), false, 'the rollback brings back no data and leaves team runs alone');
  for (const policy of sql.match(/create policy (\w+)/g) || []) {
    const name = policy.split(' ')[2];
    assert.match(sql, new RegExp('drop policy if exists ' + name + '\\b'), name);
  }
});

test('the migration table list no longer has the friend tables', async () => {
  const tables = await migrationTables();
  const names = [...(tables instanceof Map ? tables.keys() : tables)].map(String);
  for (const table of GONE_TABLES) assert.equal(names.includes(table), false, table);
  for (const kept of ['dua_conversations', 'dua_messages', 'dua_conversation_agents', 'dua_team_runs']) assert.ok(names.includes(kept), kept);
});
