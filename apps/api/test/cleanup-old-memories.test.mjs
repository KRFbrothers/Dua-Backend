import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupOldMemories } from '../../../scripts/cleanup-old-memories.mjs';

const env = {
  SUPABASE_URL: 'https://project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role-test-key',
};

test('cleanupOldMemories --dry-run counts rows across all 3 memory stores without deleting anything', async () => {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if (url.includes('/agent_notes')) {
      return new Response(JSON.stringify([{ id: '1' }]), {
        status: 200,
        headers: { 'content-range': '0-0/14' },
      });
    }
    if (url.includes('/dua_memories')) {
      return new Response(JSON.stringify([{ memory_id: 'm1' }]), {
        status: 200,
        headers: { 'content-range': '0-0/27' },
      });
    }
    return assert.fail(`Unexpected table touched: ${url}`);
  };

  const logs = [];
  const result = await cleanupOldMemories({
    dryRun: true,
    env,
    fetcher,
    cleanNoteVectors: async ({ dryRun }) => {
      assert.equal(dryRun, true);
      return { skipped: false, documents: 5, chunks: 19 };
    },
    log: line => logs.push(line),
  });

  assert.equal(result.dryRun, true);
  assert.deepEqual(result.counts, {
    agentNotes: 14,
    spaceMemories: 27,
    agentDocumentNotes: 5,
    agentDocumentNoteChunks: 19,
  });
  assert.ok(calls.every(c => c.method === 'GET'));
  assert.ok(logs.some(l => l.includes('14') && l.includes('agent_notes')));
  assert.ok(logs.some(l => l.includes('27') && l.includes('dua_memories')));
  assert.ok(logs.some(l => l.includes('5') && l.includes('19')));
});

test('cleanupOldMemories --apply deletes only the 3 memory stores and prints deleted counts', async () => {
  const calls = [];
  const fetcher = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' });
    if (url.includes('/agent_notes')) {
      return new Response(null, { status: 204, headers: { 'content-range': '*/14' } });
    }
    if (url.includes('/dua_memories')) {
      return new Response(null, { status: 204, headers: { 'content-range': '*/27' } });
    }
    return assert.fail(`Unexpected table touched: ${url}`);
  };

  const result = await cleanupOldMemories({
    dryRun: false,
    env,
    fetcher,
    cleanNoteVectors: async ({ dryRun }) => {
      assert.equal(dryRun, false);
      return { skipped: false, documents: 5, chunks: 19 };
    },
    log: () => {},
  });

  assert.equal(result.dryRun, false);
  assert.deepEqual(calls.map(c => c.method), ['DELETE', 'DELETE']);
  assert.deepEqual(result.counts, {
    agentNotes: 14,
    spaceMemories: 27,
    agentDocumentNotes: 5,
    agentDocumentNoteChunks: 19,
  });
});
