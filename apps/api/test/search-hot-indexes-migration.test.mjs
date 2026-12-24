import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

// 202701050001: search, history, auto-link, unread-count indexes and agent_notes RLS initplan fix.
const MIG = MIGRATIONS + '202701050001_dua_search_and_hot_indexes.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701050001_dua_search_and_hot_indexes.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

const EXPECTED_INDEXES = [
  'dua_artifacts_title_trgm_idx',
  'dua_artifacts_tags_text_trgm_idx',
  'dua_memories_title_trgm_idx',
  'dua_memories_topic_trgm_idx',
  'dua_memories_summary_trgm_idx',
  'dua_memories_tags_text_trgm_idx',
  'dua_conversations_title_trgm_idx',
  'dua_memories_tags_gin_idx',
  'dua_workflow_executions_owner_updated_idx',
  'dua_memories_owner_source_conv_created_idx',
  'dua_memories_owner_unread_idx',
];

test('202701050001 adds pg_trgm, search/hot-path indexes, and agent_notes initplan RLS policies', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /set local lock_timeout = '10s';/i);
  assert.match(sql, /create extension if not exists pg_trgm;/i);

  // Partial GIN trigram indexes on dua_artifacts.
  assert.match(sql, /create index if not exists dua_artifacts_title_trgm_idx\s+on public\.dua_artifacts using gin \(title gin_trgm_ops\)\s+where deleted_at is null;/i);
  assert.match(sql, /create index if not exists dua_artifacts_tags_text_trgm_idx\s+on public\.dua_artifacts using gin \(tags_text gin_trgm_ops\)\s+where deleted_at is null;/i);

  // Partial GIN trigram indexes on dua_memories (matching PostgREST ACTIVE_MEMORY forgotten=not.is.true).
  for (const col of ['title', 'topic', 'summary', 'tags_text']) {
    assert.match(
      sql,
      new RegExp(`create index if not exists dua_memories_${col}_trgm_idx\\s+on public\\.dua_memories using gin \\(${col} gin_trgm_ops\\)\\s+where deleted_at is null and forgotten is not true;`, 'i'),
    );
  }

  // GIN trigram index on dua_conversations.title.
  assert.match(sql, /create index if not exists dua_conversations_title_trgm_idx\s+on public\.dua_conversations using gin \(title gin_trgm_ops\);/i);

  // Partial GIN index on dua_memories.tags for tags=cs containment.
  assert.match(sql, /create index if not exists dua_memories_tags_gin_idx\s+on public\.dua_memories using gin \(tags\)\s+where deleted_at is null and forgotten is not true;/i);

  // Hot-path B-tree indexes (space_autolink_chat uses `not m.forgotten`, unreadCount uses `forgotten=not.is.true`).
  assert.match(sql, /create index if not exists dua_workflow_executions_owner_updated_idx\s+on public\.dua_workflow_executions \(owner_id, updated_at desc\);/i);
  assert.match(sql, /create index if not exists dua_memories_owner_source_conv_created_idx\s+on public\.dua_memories \(owner_id, source_conversation_id, created_at desc\)\s+where source_conversation_id is not null and deleted_at is null and not forgotten;/i);
  assert.match(sql, /create index if not exists dua_memories_owner_unread_idx\s+on public\.dua_memories \(owner_id, memory_id\)\s+where deleted_at is null and forgotten is not true and read_at is null;/i);

  // agent_notes RLS policies use (select auth.uid()) for InitPlan evaluation.
  assert.match(sql, /drop policy if exists agent_notes_select on public\.agent_notes;\s*create policy agent_notes_select on public\.agent_notes\s+for select to authenticated using \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /drop policy if exists agent_notes_insert on public\.agent_notes;\s*create policy agent_notes_insert on public\.agent_notes\s+for insert to authenticated with check \(owner_id = \(select auth\.uid\(\)\)\);/i);
  assert.match(sql, /drop policy if exists agent_notes_delete on public\.agent_notes;\s*create policy agent_notes_delete on public\.agent_notes\s+for delete to authenticated using \(owner_id = \(select auth\.uid\(\)\)\);/i);

  assert.doesNotMatch(sql, /to anon|for all /i);
  assert.doesNotMatch(sql, /alter table|drop table|delete from/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);
});

test('202701050001 rollback drops every index idempotently, restores agent_notes policies, and keeps pg_trgm', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /set local lock_timeout = '10s';/i);

  for (const name of EXPECTED_INDEXES) {
    assert.match(rollback, new RegExp(`drop index if exists public\\.${name};`, 'i'));
  }

  // Restores prior agent_notes policies idempotently.
  assert.match(rollback, /drop policy if exists agent_notes_select on public\.agent_notes;\s*create policy agent_notes_select on public\.agent_notes\s+for select to authenticated using \(owner_id = auth\.uid\(\)\);/i);
  assert.match(rollback, /drop policy if exists agent_notes_insert on public\.agent_notes;\s*create policy agent_notes_insert on public\.agent_notes\s+for insert to authenticated with check \(owner_id = auth\.uid\(\)\);/i);
  assert.match(rollback, /drop policy if exists agent_notes_delete on public\.agent_notes;\s*create policy agent_notes_delete on public\.agent_notes\s+for delete to authenticated using \(owner_id = auth\.uid\(\)\);/i);

  // pg_trgm must stay installed during rollback.
  assert.doesNotMatch(rollback, /drop extension/i);
  assert.doesNotMatch(rollback, /drop table|delete from/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
});
