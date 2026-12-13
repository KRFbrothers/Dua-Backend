import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// Phase 2B message pin/delete migration SQL-text verification (owner-only update/delete on dua_messages).
const MIG = MIGRATIONS + '202612230001_dua_messages_pin_delete.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202612230001_dua_messages_pin_delete.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202612230001 adds pinned columns and owner-only update/delete RLS policies', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /add column if not exists pinned boolean not null default false;/);
  assert.match(sql, /add column if not exists pinned_at timestamptz;/);
  assert.match(sql, /grant update \(pinned, pinned_at\) on public\.dua_messages to authenticated;/);
  assert.match(sql, /for update to authenticated\s+using \(owner_id = \(select auth\.uid\(\)\)\)/);
  assert.match(sql, /grant delete on public\.dua_messages to authenticated;/);
  assert.match(sql, /for delete to authenticated\s+using \(owner_id = \(select auth\.uid\(\)\)\);/);
  assert.match(sql, /notify pgrst, 'reload schema';/);
});

test('202612230001 rollback removes policies, grants, index, and pinned columns without deleting messages', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /drop policy if exists dua_messages_delete_own on public\.dua_messages;/);
  assert.match(rollback, /drop policy if exists dua_messages_update_own on public\.dua_messages;/);
  assert.match(rollback, /drop index if exists public\.dua_messages_conversation_pinned;/);
  assert.match(rollback, /drop column if exists pinned_at;/);
  assert.match(rollback, /drop column if exists pinned;/);
  assert.doesNotMatch(rollback, /delete from|drop table if exists public\.dua_messages\b/i);
});
