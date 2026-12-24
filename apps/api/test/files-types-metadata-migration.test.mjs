import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS, migrationTables } from './migration-tables.mjs';
import { TEXT_TYPES } from '../src/core/attachments.mjs';

const MIG = MIGRATIONS + '202701070001_dua_files_types_and_metadata.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701070001_dua_files_types_and_metadata.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

const ADDED_MIMES = [
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ...TEXT_TYPES.filter(t => !['text/plain', 'text/csv', 'text/markdown', 'application/json'].includes(t)),
];

test('202701070001 appends expanded MIME types to dua-files bucket and creates owner-scoped dua_file_metadata', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(sql, /update storage\.buckets[\s\S]*where id = 'dua-files'\s+and allowed_mime_types is not null;/i);

  for (const mime of ADDED_MIMES) {
    assert.ok(sql.includes(`'${mime}'`), `forward migration missing MIME type: ${mime}`);
  }

  assert.match(sql, /create table if not exists public\.dua_file_metadata\s*\(/i);
  assert.match(sql, /owner_id uuid not null default auth\.uid\(\) references auth\.users\(id\) on delete cascade/i);
  assert.match(sql, /primary key \(owner_id, path\)/i);
  assert.match(sql, /alter table public\.dua_file_metadata enable row level security;/i);
  assert.match(sql, /revoke all on public\.dua_file_metadata from public, anon;/i);
  assert.match(sql, /grant select, insert, update, delete on public\.dua_file_metadata to authenticated;/i);
  assert.match(sql, /for select to authenticated using \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /for insert to authenticated with check \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /for update to authenticated using \(owner_id = \(select auth\.uid\(\)\)\) with check \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /for delete to authenticated using \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);

  const tables = await migrationTables();
  assert.ok(tables.has('dua_file_metadata'));
});

test('202701070001 rollback drops dua_file_metadata and removes added MIME types idempotently', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);
  assert.match(rollback, /drop table if exists public\.dua_file_metadata;/i);
  assert.match(rollback, /update storage\.buckets[\s\S]*where id = 'dua-files'\s+and allowed_mime_types is not null;/i);
  for (const mime of ADDED_MIMES) {
    assert.ok(rollback.includes(`'${mime}'`), `rollback missing MIME type: ${mime}`);
  }
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
});
