import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MIGRATIONS } from './migration-tables.mjs';

const MIG = MIGRATIONS + '202701060001_dua_computer_read_claim_rpcs.sql';
const ROLLBACK = MIGRATIONS + '../rollbacks/202701060001_dua_computer_read_claim_rpcs.rollback.sql';
const strip = sql => sql.replace(/^\s*--.*$/gm, '');

test('202701060001 creates service_role-only dua_computer_claim_reads and dua_computer_heartbeat_and_claim RPCs', async () => {
  const sql = strip(await readFile(MIG, 'utf8'));
  assert.match(sql, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(sql, /create or replace function public\.dua_computer_claim_reads\(\s*p_token_hash text,\s*p_since timestamptz\s*\) returns jsonb language plpgsql security invoker set search_path = ''/i);
  assert.match(sql, /create or replace function public\.dua_computer_heartbeat_and_claim\(\s*p_token_hash text,\s*p_folders text\[\],\s*p_since timestamptz\s*\) returns jsonb language plpgsql security invoker set search_path = ''/i);
  assert.match(sql, /revoke all on function public\.dua_computer_claim_reads\(text, timestamptz\) from public, anon, authenticated;/i);
  assert.match(sql, /grant execute on function public\.dua_computer_claim_reads\(text, timestamptz\) to service_role;/i);
  assert.match(sql, /revoke all on function public\.dua_computer_heartbeat_and_claim\(text, text\[\], timestamptz\) from public, anon, authenticated;/i);
  assert.match(sql, /grant execute on function public\.dua_computer_heartbeat_and_claim\(text, text\[\], timestamptz\) to service_role;/i);
  assert.match(sql, /notify pgrst, 'reload schema';/i);
  assert.doesNotMatch(sql, /create\s+policy|security definer|grant\s+execute[^;]*(anon|authenticated)/i);
});

test('202701060001 rollback drops only the two RPC functions idempotently', async () => {
  const rollback = strip(await readFile(ROLLBACK, 'utf8'));
  assert.match(rollback, /^\s*begin;[\s\S]*commit;\s*$/i);
  assert.match(rollback, /drop function if exists public\.dua_computer_heartbeat_and_claim\(text, text\[\], timestamptz\);/i);
  assert.match(rollback, /drop function if exists public\.dua_computer_claim_reads\(text, timestamptz\);/i);
  assert.match(rollback, /notify pgrst, 'reload schema';/i);
  assert.doesNotMatch(rollback, /drop table|delete from|dua_computers;/i);
});
