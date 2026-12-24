import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202701090001_dua_agent_documents_project_rag.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701090001_dua_agent_documents_project_rag.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701090001 adds nullable project_id and file_path columns and lookup indexes to dua_adk.dua_agent_documents', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(sql, /to_regclass\('dua_adk\.dua_agent_documents'\)\s+is not null/i);
  assert.match(sql, /alter table dua_adk\.dua_agent_documents[\s\S]*add column if not exists project_id varchar\(100\),[\s\S]*add column if not exists file_path varchar\(256\);/i);
  assert.match(sql, /create index if not exists ix_dua_agent_documents_owner_project_id\s+on dua_adk\.dua_agent_documents \(owner, project_id\);/i);
  assert.match(sql, /create index if not exists ix_dua_agent_documents_owner_project_file\s+on dua_adk\.dua_agent_documents \(owner, project_id, file_path\)\s+where file_path is not null;/i);
  assert.doesNotMatch(sql, /drop table|delete from|truncate/i);
});

test('202701090001 rollback drops indexes and added columns idempotently without deleting rows', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);
  assert.match(rollback, /drop index if exists dua_adk\.ix_dua_agent_documents_owner_project_file;/i);
  assert.match(rollback, /drop index if exists dua_adk\.ix_dua_agent_documents_owner_project_id;/i);
  assert.match(rollback, /alter table dua_adk\.dua_agent_documents[\s\S]*drop column if exists file_path,[\s\S]*drop column if exists project_id;/i);
  assert.doesNotMatch(rollback, /drop table|delete from|truncate/i);
});
