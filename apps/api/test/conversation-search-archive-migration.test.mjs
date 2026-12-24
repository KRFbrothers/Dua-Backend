import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202701080001_dua_conversation_search_archive.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701080001_dua_conversation_search_archive.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701080001 adds archived_at, content_tsv GIN index, and owner-scoped dua_search_messages RPC', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);

  // Archive timestamp column, partial index, and authenticated update grant.
  assert.match(sql, /alter table public\.dua_conversations\s+add column if not exists archived_at timestamptz;/i);
  assert.match(sql, /create index if not exists dua_conversations_owner_active_recent\s+on public\.dua_conversations \(owner_id, pinned desc, last_message_at desc, id desc\)\s+where archived_at is null;/i);
  assert.match(sql, /grant update \(archived_at\) on public\.dua_conversations to authenticated;/i);

  // Generated tsvector column and GIN index on dua_messages.
  assert.match(sql, /alter table public\.dua_messages\s+add column if not exists content_tsv tsvector\s+generated always as \(to_tsvector\('english', coalesce\(content, ''\)\)\) stored;/i);
  assert.match(sql, /create index if not exists dua_messages_content_tsv_gin_idx\s+on public\.dua_messages using gin \(content_tsv\);/i);

  // Owner-scoped security invoker RPC with ts_headline and explicit owner_id filter.
  assert.match(sql, /create or replace function public\.dua_search_messages\(/i);
  assert.match(sql, /security invoker/i);
  assert.match(sql, /set search_path = ''/i);
  assert.match(sql, /set statement_timeout = '3000ms'/i);
  assert.match(sql, /pg_catalog\.websearch_to_tsquery\('pg_catalog\.english'/i);
  assert.match(sql, /pg_catalog\.ts_headline\(/i);
  assert.match(sql, /pg_catalog\.ts_rank_cd\(/i);
  assert.match(sql, /m\.owner_id = caller\.uid/i);
  assert.match(sql, /c\.owner_id = caller\.uid/i);
  assert.match(sql, /revoke all on function public\.dua_search_messages\(text, boolean, integer, integer\) from public, anon;/i);
  assert.match(sql, /grant execute on function public\.dua_search_messages\(text, boolean, integer, integer\) to authenticated, service_role;/i);

  assert.doesNotMatch(sql, /security definer|to anon|drop table|delete from/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);
});

test('202701080001 rollback drops RPC, index, and added columns idempotently without deleting rows', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);
  assert.match(rollback, /drop function if exists public\.dua_search_messages\(text, boolean, integer, integer\);/i);
  assert.match(rollback, /drop index if exists public\.dua_messages_content_tsv_gin_idx;/i);
  assert.match(rollback, /alter table public\.dua_messages drop column if exists content_tsv;/i);
  assert.match(rollback, /drop index if exists public\.dua_conversations_owner_active_recent;/i);
  assert.match(rollback, /alter table public\.dua_conversations drop column if exists archived_at;/i);
  assert.doesNotMatch(rollback, /drop table|delete from/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
});
