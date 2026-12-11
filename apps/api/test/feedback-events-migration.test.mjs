import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';
import { FEEDBACK_KINDS } from '../src/core/feedback.mjs';

// Phase 1 feedback events (feedback.mjs). SQL-text checks only; the behaviour was run on a throwaway
// local Postgres with an owner, a member and a stranger (see the PR).
const MIG = MIGRATIONS + '202612220001_dua_feedback_events.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202612220001_dua_feedback_events.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202612220001 keeps feedback rows on the owner\'s own message and append-only', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  // The composite key ties a feedback row to a message with the same owner (FK checks bypass RLS).
  assert.match(sql, /unique \(id, owner_id\)/);
  assert.match(sql, /foreign key \(message_id, owner_id\) references public\.dua_messages \(id, owner_id\) on delete cascade/);
  assert.match(sql, /owner_id uuid not null default auth\.uid\(\) references auth\.users\(id\) on delete cascade/);
  // The API's kind list and the check constraint are the same set.
  const kinds = sql.match(/kind in \(([^)]*)\)/)[1].match(/'([a-z_]+)'/g).map(k => k.slice(1, -1));
  assert.deepEqual(kinds.sort(), [...FEEDBACK_KINDS].sort());
  assert.match(sql, /alter table public\.dua_feedback_events enable row level security/);
  assert.match(sql, /revoke all on public\.dua_feedback_events from public, anon, authenticated;/);
  assert.match(sql, /grant select, insert on public\.dua_feedback_events to authenticated;/);
  assert.match(sql, /for select to authenticated using \(owner_id = \(select auth\.uid\(\)\)\)/);
  assert.match(sql, /for insert to authenticated with check \(owner_id = \(select auth\.uid\(\)\)\)/);
  // Append-only for users: no update or delete grant or policy for authenticated.
  assert.doesNotMatch(sql, /grant [^;]*(update|delete)[^;]*to authenticated/i);
  assert.doesNotMatch(sql, /for (update|delete|all) to authenticated/i);
  // trace_id is optional, shape-checked, and insertable through the narrowed column grant of 202611260002.
  assert.match(sql, /add column if not exists trace_id text;/);
  assert.match(sql, /check \(trace_id is null or trace_id ~ '\^\[0-9a-f\]\{32\}\$'\)/);
  assert.match(sql, /grant insert \(trace_id\) on public\.dua_messages to authenticated;/);
  assert.doesNotMatch(sql, /revoke [^;]*on public\.dua_messages/i, 'the existing message grants are untouched');
});

test('202612220001 rollback removes exactly what the migration added', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /drop table if exists public\.dua_feedback_events;/);
  assert.match(rollback, /drop constraint if exists dua_messages_id_owner_key;/);
  assert.match(rollback, /drop constraint if exists dua_messages_trace_id_check;/);
  assert.match(rollback, /drop column if exists trace_id;/);
  assert.ok(rollback.indexOf('dua_feedback_events') < rollback.indexOf('dua_messages_id_owner_key'),
    'the table that depends on the unique key goes first');
  assert.doesNotMatch(rollback, /delete from|drop table if exists public\.dua_messages\b/i);
});
