import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { REQUIRED, verdict, main } from '../../../scripts/require-green-checks.mjs';

const SHA = 'a'.repeat(40);
const run = (name, conclusion = 'success', extra = {}) => ({
  id: extra.id ?? 1, name, status: extra.status ?? 'completed', conclusion, app: { slug: extra.slug ?? 'github-actions' },
});
const allGreen = () => REQUIRED.map((name, i) => run(name, 'success', { id: i + 1 }));

test('REQUIRED matches the job names in checks.yml', () => {
  const workflow = readFileSync(new URL('../../../.github/workflows/checks.yml', import.meta.url), 'utf8');
  const names = [...workflow.matchAll(/^ {4}name: (.+)$/gm)].map(m => m[1].trim());
  assert.deepEqual([...REQUIRED].sort(), names.sort());
});

test('all four jobs green passes', () => {
  assert.deepEqual(verdict(allGreen()), { ok: true, problems: [] });
});

test('a failed, missing or running job blocks the deploy', () => {
  const runs = allGreen();
  runs[0].conclusion = 'failure';
  runs[1].status = 'in_progress';
  const result = verdict(runs.slice(0, 3));
  assert.equal(result.ok, false);
  assert.deepEqual(result.problems, [
    'Google Cloud engine tests: failure',
    'Backend tests: still running',
    'Docker build (no push): not run on this commit',
  ]);
});

test('the newest re-run decides, and runs from other apps do not count', () => {
  const runs = allGreen();
  runs.push(run('Backend tests', 'failure', { id: 99 }));
  assert.equal(verdict(runs).ok, false);
  const fixed = [...allGreen().slice(1), run('Google Cloud engine tests', 'success', { slug: 'someone-else' })];
  assert.equal(verdict(fixed).ok, false);
});

test('main reads the commit check runs with the token and exits 0, 1 or 2', async () => {
  const seen = [];
  const fetcher = async (url, init) => {
    seen.push({ url, auth: init.headers.Authorization });
    return new Response(JSON.stringify({ check_runs: allGreen() }), { status: 200 });
  };
  const quiet = { log: () => {}, error: () => {} };
  assert.equal(await main({ REPO: 'KRFbrothers/Dua-Backend', SHA, GH_TOKEN: 't' }, { fetcher, ...quiet }), 0);
  assert.equal(seen[0].url, `https://api.github.com/repos/KRFbrothers/Dua-Backend/commits/${SHA}/check-runs?per_page=100&page=1`);
  assert.equal(seen[0].auth, 'Bearer t');

  const red = async () => new Response(JSON.stringify({ check_runs: allGreen().slice(1) }), { status: 200 });
  assert.equal(await main({ REPO: 'KRFbrothers/Dua-Backend', SHA, GH_TOKEN: 't' }, { fetcher: red, ...quiet }), 1);

  const down = async () => new Response('{}', { status: 500 });
  assert.equal(await main({ REPO: 'KRFbrothers/Dua-Backend', SHA, GH_TOKEN: 't' }, { fetcher: down, ...quiet }), 2);
  assert.equal(await main({ REPO: 'bad repo', SHA, GH_TOKEN: 't' }, { fetcher, ...quiet }), 2);
  assert.equal(await main({ REPO: 'KRFbrothers/Dua-Backend', SHA: 'short', GH_TOKEN: 't' }, { fetcher, ...quiet }), 2);
});
