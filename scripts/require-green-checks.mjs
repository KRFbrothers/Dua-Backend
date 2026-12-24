#!/usr/bin/env node
// Deploy gate A: a Cloud Run deploy starts only when every `Project checks` job passed on the exact commit.
//
// Why this exists: `deploy.yml` used to deploy any `main` commit, even one whose checks were red or never ran
// (for example while GitHub billing blocked Actions). The 24-case offline eval gate (tests/test_evals_gate.py)
// runs inside those checks, so this also ties that gate to every deploy.
//
// Usage (in the Deploy workflow, with the job's own GITHUB_TOKEN and `checks: read`):
//   GH_TOKEN=... REPO=owner/name SHA=<commit> node scripts/require-green-checks.mjs
//
// Exit codes: 0 = all required jobs passed, 1 = a job failed, is missing or is still running,
// 2 = the script itself could not run. Prints job names and conclusions only.

import { fileURLToPath } from 'node:url';

// The job names of .github/workflows/checks.yml (`name:` of each job). Change both together.
export const REQUIRED = Object.freeze([
  'Google Cloud engine tests',
  'Backend tests',
  'Guardrails (secrets, lint, audit)',
  'Docker build (no push)',
]);

// checkRuns: GitHub's check-runs list for one commit. Only GitHub Actions runs count; for a name run more than
// once (a re-run), the newest run decides.
export function verdict(checkRuns, required = REQUIRED) {
  const newest = new Map();
  for (const run of Array.isArray(checkRuns) ? checkRuns : []) {
    if (!run || typeof run.name !== 'string' || run.app?.slug !== 'github-actions') continue;
    const seen = newest.get(run.name);
    if (!seen || Number(run.id) > Number(seen.id)) newest.set(run.name, run);
  }
  const problems = [];
  for (const name of required) {
    const run = newest.get(name);
    if (!run) problems.push(`${name}: not run on this commit`);
    else if (run.status !== 'completed') problems.push(`${name}: still running`);
    else if (run.conclusion !== 'success') problems.push(`${name}: ${run.conclusion}`);
  }
  return { ok: problems.length === 0, problems };
}

export async function fetchCheckRuns({ repo, sha, token, fetcher = fetch }) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || '')) throw new Error('REPO must be owner/name');
  if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('SHA must be a full commit id');
  if (!token) throw new Error('GH_TOKEN is not set');
  const runs = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetcher(
      `https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`,
      { headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } },
    );
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    const body = await response.json();
    const batch = Array.isArray(body?.check_runs) ? body.check_runs : [];
    runs.push(...batch);
    if (batch.length < 100) break;
  }
  return runs;
}

export async function main(env = process.env, deps = {}) {
  const log = deps.log || console.log;
  const error = deps.error || console.error;
  try {
    const runs = await fetchCheckRuns({ repo: env.REPO, sha: env.SHA, token: env.GH_TOKEN, fetcher: deps.fetcher });
    const result = verdict(runs);
    if (result.ok) {
      log(`Project checks passed on ${env.SHA.slice(0, 12)}: ${REQUIRED.join(', ')}.`);
      return 0;
    }
    for (const problem of result.problems) error(`::error::${problem}`);
    error(`::error::Deploy stopped: Project checks are not green on ${env.SHA.slice(0, 12)}. Fix or re-run them, then run Deploy again.`);
    return 1;
  } catch (failure) {
    error(`::error::Could not read Project checks (${failure.message}). Deploy stopped.`);
    return 2;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main();
}
