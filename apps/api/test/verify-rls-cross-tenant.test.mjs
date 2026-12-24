import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  verifyCrossTenant, main,
  OWNED_TABLES, SELECT_ONLY_TABLES, RPC_ONLY_TABLES, UNOWNED_TABLES, SHARED_READ_ONLY_TABLES,
} from '../scripts/verify-rls-cross-tenant.mjs';
import { migrationTables } from './migration-tables.mjs';

const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations/', import.meta.url));

async function migrationSql() {
  const files = (await readdir(MIGRATIONS)).filter(f => f.endsWith('.sql'));
  assert.ok(files.length > 0, 'no migrations found');
  const parts = [];
  for (const file of files) parts.push(await readFile(MIGRATIONS + file, 'utf8'));
  return parts.join('\n');
}

test('every table in the migrations is classified exactly once', async () => {
  const created = await migrationTables();

  const classified = [...OWNED_TABLES, ...SELECT_ONLY_TABLES, ...RPC_ONLY_TABLES, ...UNOWNED_TABLES, ...SHARED_READ_ONLY_TABLES];
  assert.equal(new Set(classified).size, classified.length, 'a table is listed in two groups');

  const missing = [...created].filter(t => !classified.includes(t)).sort();
  const extra = classified.filter(t => !created.has(t)).sort();
  assert.deepEqual(missing, [], `tables in the migrations but not in the script: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `tables in the script but not in the migrations: ${extra.join(', ')}`);
});

test('the zero-policy group really has zero policies', async () => {
  const sql = await migrationSql();
  for (const table of RPC_ONLY_TABLES) {
    const pattern = new RegExp(`create\\s+policy\\s+[a-z0-9_]+\\s+on\\s+(?:public\\.)?${table}\\b`, 'gi');
    const found = [...sql.matchAll(pattern)];
    assert.equal(found.length, 0, `${table} is in RPC_ONLY_TABLES but has ${found.length} policy statement(s)`);
  }
});

test('the select-only group has a select policy and no insert policy', async () => {
  const sql = await migrationSql();
  for (const table of SELECT_ONLY_TABLES) {
    const base = `create\\s+policy\\s+[a-z0-9_]+\\s+on\\s+(?:public\\.)?${table}\\s+for\\s+`;
    assert.match(sql, new RegExp(base + 'select', 'i'), `${table} has no select policy`);
    assert.doesNotMatch(sql, new RegExp(base + 'insert', 'i'), `${table} has an insert policy, so it belongs in OWNED_TABLES`);
  }
});

test('the shared read-only group has one select policy for authenticated, no write policy and no owner_id', async () => {
  const sql = await migrationSql();
  for (const table of SHARED_READ_ONLY_TABLES) {
    const base = `create\\s+policy\\s+[a-z0-9_]+\\s+on\\s+(?:public\\.)?${table}\\s+for\\s+`;
    assert.match(sql, new RegExp(base + 'select\\s+to\\s+authenticated\\s+using\\s*\\(\\s*true\\s*\\)', 'i'), `${table} has no authenticated select policy`);
    for (const verb of ['insert', 'update', 'delete', 'all'])
      assert.doesNotMatch(sql, new RegExp(base + verb, 'i'), `${table} has a ${verb} policy, so it is not read-only`);
    assert.doesNotMatch(sql, new RegExp(`grant\\s+[^;]*(insert|update|delete)[^;]*on\\s+(?:table\\s+)?(?:public\\.)?${table}\\s+to\\s+[^;]*(authenticated|anon)`, 'i'),
      `${table} grants a write to authenticated or anon`);
    const block = sql.match(new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:public\\.)?${table}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i'));
    assert.ok(block, `${table} not found in the migrations`);
    assert.doesNotMatch(block[1], /owner_id/, `${table} has an owner_id column, so it is not shared`);
  }
});

test('the unowned group has no owner_id column', async () => {
  const sql = await migrationSql();
  for (const table of UNOWNED_TABLES) {
    const block = sql.match(new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:public\\.)?${table}\\s*\\(([\\s\\S]*?)\\n\\);`, 'i'));
    assert.ok(block, `${table} not found in the migrations`);
    assert.doesNotMatch(block[1], /owner_id/, `${table} has an owner_id column, so it is not unowned`);
  }
});

test('missing configuration skips cleanly without any network request', async () => {
  const result = await verifyCrossTenant({ env: {}, fetcher: () => assert.fail('must not fetch') });
  assert.equal(result.skipped, true);
  assert.equal(result.ok, true);
  assert.match(result.reason, /SKIP.*SUPABASE_URL/);
  assert.equal(await main([], { env: {}, log: () => {} }), 0);
});

test('a project ref mismatch refuses to run', async () => {
  const env = {
    SUPABASE_URL: 'https://other.supabase.co',
    SUPABASE_ANON_KEY: 'sb_publishable_mock',
    SUPABASE_SERVICE_ROLE_KEY: 'mock',
    DUA_RLS_TEST: '1',
    DUA_RLS_TEST_PROJECT: 'expected',
  };
  const result = await verifyCrossTenant({ env, fetcher: () => assert.fail('must not fetch') });
  assert.equal(result.ok, false);
  assert.match(result.reason, /does not match DUA_RLS_TEST_PROJECT/);
});

test('a single-owner production project refuses to run', async () => {
  const env = {
    SUPABASE_URL: 'https://proj.supabase.co',
    SUPABASE_ANON_KEY: 'sb_publishable_mock',
    SUPABASE_SERVICE_ROLE_KEY: 'mock',
    DUA_RLS_TEST: '1',
    DUA_RLS_TEST_PROJECT: 'proj',
    DUA_ALLOWED_EMAIL: 'owner@example.com',
  };
  const result = await verifyCrossTenant({ env, fetcher: () => assert.fail('must not fetch') });
  assert.equal(result.ok, false);
  assert.match(result.reason, /single-owner production project/);
});

test('arguments are rejected, so a typo cannot silently run the wrong thing', async () => {
  assert.equal(await main(['--tables=x'], { env: {}, log: () => {} }), 1);
});

test('dua_conversation_agents rows are tied to the conversation owner by a composite foreign key', async () => {
  // 202612140001: without it a member could attach a row of their own to someone else's group.
  const sql = await migrationSql();
  assert.match(sql, /add\s+constraint\s+dua_conversation_agents_conversation_owner_fk\s+foreign\s+key\s*\(\s*conversation_id\s*,\s*owner_id\s*\)\s+references\s+public\.dua_conversations\s*\(\s*id\s*,\s*owner_id\s*\)/i);
});

test('202701090001 hardens dua_end_voice_session, workflow RPC null guards/grants, and conversation composite FKs', async () => {
  const migration = await readFile(MIGRATIONS + '202701090001_harden_voice_workflow_rpcs_and_fks.sql', 'utf8');
  const rollback = await readFile(MIGRATIONS + '../rollbacks/202701090001_harden_voice_workflow_rpcs_and_fks.rollback.sql', 'utf8');

  // 1. dua_end_voice_session moved to service_role with explicit owner argument.
  assert.match(migration, /drop\s+function\s+if\s+exists\s+public\.dua_end_voice_session\s*\(\s*uuid\s*\)\s*;/i);
  assert.match(migration, /create\s+or\s+replace\s+function\s+public\.dua_end_voice_session\s*\(\s*owner\s+uuid\s*,\s*session_id\s+uuid\s*\)/i);
  assert.match(migration, /revoke\s+all\s+on\s+function\s+public\.dua_end_voice_session\s*\(\s*uuid\s*,\s*uuid\s*\)\s+from\s+public\s*,\s*anon\s*,\s*authenticated\s*;/i);
  assert.match(migration, /grant\s+execute\s+on\s+function\s+public\.dua_end_voice_session\s*\(\s*uuid\s*,\s*uuid\s*\)\s+to\s+service_role\s*;/i);

  // 2. Internal enqueue helper revoked from authenticated; all nine authenticated workflow RPCs reject NULL p_owner.
  assert.match(migration, /create\s+or\s+replace\s+function\s+public\.dua_workflow_enqueue_internal\s*\(/i);
  assert.match(migration, /revoke\s+all\s+on\s+function\s+public\.dua_workflow_enqueue_internal\s*\(\s*uuid\s*,\s*text\s*,\s*text\s*,\s*text\s*,\s*text\s*,\s*jsonb\s*,\s*timestamptz\s*\)\s+from\s+public\s*,\s*anon\s*,\s*authenticated\s*,\s*service_role\s*;/i);
  for (const fn of [
    'dua_workflow_history',
    'dua_workflow_enqueue',
    'dua_workflow_claim',
    'dua_workflow_control',
    'dua_workflow_checkpoint',
    'dua_workflow_recover',
    'dua_workflow_register',
    'dua_workflow_automation_disable',
    'dua_workflow_tick',
  ]) {
    const bodyMatch = migration.match(new RegExp(`create\\s+or\\s+replace\\s+function\\s+public\\.${fn}\\b[\\s\\S]*?\\$\\$([\\s\\S]*?)\\$\\$`, 'i'));
    assert.ok(bodyMatch, `${fn} definition missing in 202701090001`);
    assert.match(bodyMatch[1], /if\s+p_owner\s+is\s+null\s+or\s+\(\s*select\s+auth\.uid\(\)\s*\)\s+is\s+distinct\s+from\s+p_owner\s+then/i,
      `${fn} must reject NULL p_owner before comparing auth.uid()`);
  }

  // 3. dua_workflow_deliver restricted to service_role with NULL p_owner guard and internal enqueue helper.
  const deliverMatch = migration.match(/create\s+or\s+replace\s+function\s+public\.dua_workflow_deliver\b[\s\S]*?\$\$([\s\S]*?)\$\$/i);
  assert.ok(deliverMatch, 'dua_workflow_deliver definition missing in 202701090001');
  assert.match(deliverMatch[1], /if\s+p_owner\s+is\s+null\s+then/i);
  assert.match(deliverMatch[1], /public\.dua_workflow_enqueue_internal\s*\(/i);
  assert.match(migration, /revoke\s+all\s+on\s+function\s+public\.dua_workflow_deliver\s*\(\s*uuid\s*,\s*uuid\s*,\s*text\s*\)\s+from\s+public\s*,\s*anon\s*,\s*authenticated\s*;/i);
  assert.match(migration, /grant\s+execute\s+on\s+function\s+public\.dua_workflow_deliver\s*\(\s*uuid\s*,\s*uuid\s*,\s*text\s*\)\s+to\s+service_role\s*;/i);

  // 4. Composite conversation FKs with column-specific on delete set null and tightened INSERT/UPDATE RLS policies.
  for (const [table, column, fkName] of [
    ['dua_memories', 'source_conversation_id', 'dua_memories_source_conversation_owner_fk'],
    ['dua_agent_triggers', 'conversation_id', 'dua_agent_triggers_conversation_owner_fk'],
    ['dua_notifications', 'conversation_id', 'dua_notifications_conversation_owner_fk'],
  ]) {
    assert.match(migration, new RegExp(
      `add\\s+constraint\\s+${fkName}\\s+foreign\\s+key\\s*\\(\\s*${column}\\s*,\\s*owner_id\\s*\\)\\s+references\\s+public\\.dua_conversations\\s*\\(\\s*id\\s*,\\s*owner_id\\s*\\)\\s+on\\s+delete\\s+set\\s+null\\s*\\(\\s*${column}\\s*\\)`,
      'i',
    ), `${table} missing composite FK ${fkName}`);
    assert.match(migration, new RegExp(
      `create\\s+policy\\s+${table}_insert_own\\s+on\\s+public\\.${table}\\s+for\\s+insert\\s+to\\s+authenticated\\s+with\\s+check\\s*\\([\\s\\S]*?${column}\\s+is\\s+null\\s+or\\s+exists[\\s\\S]*?public\\.dua_conversations`,
      'i',
    ), `${table} insert policy must check conversation ownership`);
    assert.match(migration, new RegExp(
      `create\\s+policy\\s+${table}_update_own\\s+on\\s+public\\.${table}\\s+for\\s+update\\s+to\\s+authenticated[\\s\\S]*?with\\s+check\\s*\\([\\s\\S]*?${column}\\s+is\\s+null\\s+or\\s+exists[\\s\\S]*?public\\.dua_conversations`,
      'i',
    ), `${table} update policy must check conversation ownership`);
    assert.match(rollback, new RegExp(`alter\\s+table\\s+public\\.${table}\\s+drop\\s+constraint\\s+if\\s+exists\\s+${fkName}`, 'i'),
      `rollback must drop ${fkName}`);
  }
  assert.match(rollback, /drop\s+function\s+if\s+exists\s+public\.dua_end_voice_session\s*\(\s*uuid\s*,\s*uuid\s*\)\s*;/i);
  assert.match(rollback, /drop\s+function\s+if\s+exists\s+public\.dua_workflow_enqueue_internal\s*\(/i);
});

