import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// 202701100001: the table behind the engine's AGENT_DAILY_TOKEN_LIMIT count (token_usage.py).
const MIG = MIGRATIONS + '202701100001_dua_adk_owner_usage.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701100001_dua_adk_owner_usage.rollback.sql';
const ENGINE = MIGRATIONS + '../../apps/ai-engine/dua_engine/core/token_usage.py';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701100001 creates dua_adk.owner_usage for the engine role only', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(sql, /to_regnamespace\('dua_adk'\) is null/i);
  assert.match(sql, /create table if not exists dua_adk\.owner_usage \(/i);
  assert.match(sql, /owner text not null/i);
  assert.match(sql, /day text not null/i);
  assert.match(sql, /tokens bigint not null default 0/i);
  assert.match(sql, /primary key \(owner, day\)/i);
  for (const role of ['public', 'anon', 'authenticated']) {
    assert.match(sql, new RegExp(`revoke all on dua_adk\\.owner_usage from ${role};`, 'i'));
  }
  assert.deepEqual(sql.match(/grant [^;]+;/gi), ['grant select, insert, update on dua_adk.owner_usage to dua_adk_runtime;']);
  assert.doesNotMatch(sql, /drop table|delete from|truncate/i);
});

test('202701100001 matches the statements the engine runs', async () => {
  const code = await readFile(ENGINE, 'utf8');
  assert.match(code, /SELECT tokens FROM dua_adk\.owner_usage WHERE owner = :owner AND day = :day/);
  assert.match(code, /INSERT INTO dua_adk\.owner_usage \(owner, day, tokens\)/);
  assert.match(code, /ON CONFLICT \(owner, day\)/);
  assert.match(code, /_MIGRATION = "202701100001_dua_adk_owner_usage"/);
});

test('202701100001 rollback drops only that table and can run twice', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.deepEqual(rollback.match(/drop [^;]+;/gi), ['drop table if exists dua_adk.owner_usage;']);
  assert.doesNotMatch(rollback, /delete from|truncate|cascade/i);
});
