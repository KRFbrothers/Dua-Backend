import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS, migrationTables } from './migration-tables.mjs';

// 202701020001: chat channels and their saved rules (owner decision 2026-12-19).
const MIG = MIGRATIONS + '202701020001_dua_chat_channels.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701020001_dua_chat_channels.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701020001 marks an owner conversation as a channel, one Everything per owner, owner-only RLS', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /create table public\.dua_chat_channels \(/);
  assert.match(sql, /conversation_id uuid primary key/);
  assert.match(sql, /owner_id uuid not null default auth\.uid\(\) references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /icon text not null default 'chat' check \(icon ~ '\^\[a-z0-9_\]\{1,32\}\$'\)/);
  assert.match(sql, /color text not null default 'clay' check \(color ~ '\^\[a-z\]\{1,16\}\$'\)/);
  assert.match(sql, /foreign key \(conversation_id, owner_id\) references public\.dua_conversations \(id, owner_id\)\s+on delete cascade/);
  assert.match(sql, /create unique index dua_chat_channels_one_everything on public\.dua_chat_channels \(owner_id\) where is_everything;/);
  assert.match(sql, /revoke all on public\.dua_chat_channels from public, anon, authenticated;/);
  assert.match(sql, /grant select, insert, delete on public\.dua_chat_channels to authenticated;/);
  // is_everything and owner_id are never updatable through the API.
  assert.match(sql, /grant update \(group_name, icon, color, subtitle\) on public\.dua_chat_channels to authenticated;/);
  for (const action of ['select', 'insert', 'update', 'delete']) {
    assert.match(sql, new RegExp(`create policy dua_chat_channels_${action}_own on public\\.dua_chat_channels\\s+for ${action} to authenticated`));
  }
  assert.doesNotMatch(sql, /to anon|for all /i);
  assert.match(sql, /notify pgrst, 'reload schema';/);
});

test('202701020001 keeps channel rules on their channel, select/insert/delete only', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /create table public\.dua_chat_channel_rules \(/);
  assert.match(sql, /rule text not null check \(char_length\(rule\) between 1 and 2000\)/);
  assert.match(sql, /foreign key \(conversation_id, owner_id\) references public\.dua_chat_channels \(conversation_id, owner_id\)\s+on delete cascade/);
  assert.match(sql, /grant select, insert, delete on public\.dua_chat_channel_rules to authenticated;/);
  assert.doesNotMatch(sql, /grant [^;]*update[^;]*on public\.dua_chat_channel_rules/i);
  for (const action of ['select', 'insert', 'delete']) {
    assert.match(sql, new RegExp(`create policy dua_chat_channel_rules_${action}_own on public\\.dua_chat_channel_rules\\s+for ${action} to authenticated`));
  }
  // Memory stays one shared pool: the migration touches no memory, message or task table.
  assert.doesNotMatch(sql, /dua_memories|dua_messages|dua_tasks|alter table public\.dua_conversations/);

  const tables = await migrationTables();
  assert.equal(tables.has('dua_chat_channels'), true);
  assert.equal(tables.has('dua_chat_channel_rules'), true);
});

test('202701020001 rollback drops the rules before the channels and leaves conversations alone', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  const rules = rollback.indexOf('drop table if exists public.dua_chat_channel_rules;');
  const channels = rollback.indexOf('drop table if exists public.dua_chat_channels;');
  assert.ok(rules >= 0 && channels > rules, 'rules first, then channels');
  assert.match(rollback, /notify pgrst, 'reload schema';/);
  assert.doesNotMatch(rollback, /delete from|dua_conversations|dua_messages/i);
});
