import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// .github/workflows/deploy.yml is a deploy (AGENTS.md 4.13): these guards keep it manual, main-only, keyless,
// injection-safe and on the same scripts as a Cloud Shell deploy.
const workflow = readFileSync(new URL('../../../.github/workflows/deploy.yml', import.meta.url), 'utf8');
const runBlocks = [...workflow.matchAll(/^( +)run: \|\n((?:\1 {2}.*\n|\s*\n)+)/gm)].map(match => match[2]);
const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));

test('deploy workflow starts only by hand, never on push, pull request or schedule', () => {
  assert.match(triggers, /^ {2}workflow_dispatch:$/m);
  for (const trigger of ['push:', 'pull_request', 'pull_request_target', 'schedule:', 'workflow_run', 'repository_dispatch']) {
    assert.ok(!triggers.includes(trigger), trigger);
  }
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /concurrency:\n {2}group: deploy-\$\{\{ inputs\.service \}\}\n {2}cancel-in-progress: false/);
});

test('deploy workflow signs in keylessly and stores no secret', () => {
  assert.ok(!/\$\{\{\s*secrets\./.test(workflow), 'no GitHub secret is read');
  assert.match(workflow, /^permissions:\n {2}contents: read\n/m);
  assert.equal((workflow.match(/id-token: write/g) || []).length, 1, 'OIDC only in the deploy job');
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /'type': 'external_account'/);
  assert.ok(!/credentials_json|GOOGLE_APPLICATION_CREDENTIALS|private_key/.test(workflow), 'no service-account key');
  const uses = [...workflow.matchAll(/uses: (\S+)/g)].map(match => match[1]);
  assert.deepEqual(uses, ['actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1'], 'only the pinned checkout action');
  assert.match(workflow, /rm -f "\$RUNNER_TEMP\/gcp-wif\.json"/);
});

test('deploy workflow never puts an input expression inside a shell script', () => {
  assert.ok(runBlocks.length >= 4);
  for (const block of runBlocks) assert.ok(!block.includes('${{'), block.slice(0, 80));
});

test('deploy workflow runs the existing deploy scripts, the API one without IAM setup', () => {
  for (const action of ['plan', 'deploy', 'promote', 'rollback']) {
    assert.ok(workflow.includes(`bash apps/ai-engine/deploy-adk.sh ${action}`), action);
  }
  assert.match(workflow, /bash apps\/api\/deploy-cloudrun\.sh/);
  assert.match(workflow, /DUA_DEPLOY_SKIP_SETUP: '1'/);
  assert.ok(!/gcloud run deploy|--set-env-vars|--set-secrets|--clear-/.test(workflow), 'no parallel deploy path');
});

test('deploy workflow keeps api actions to plan, deploy and rollback with candidate-gated summary', () => {
  assert.match(workflow, /engine:plan\|engine:deploy\|engine:promote\|engine:rollback\|api:plan\|api:deploy\|api:rollback/);
  assert.match(workflow, /# api:\s+plan \(read-only\) \| deploy \(stage at 0% with tag api-candidate, check \/readyz, then promote to 100%\) \| rollback/);
  assert.match(workflow, /Staged candidate revision:/);
  assert.match(workflow, /Serving before this run:/);
  assert.match(workflow, /Readiness-gated promotion:/);
});
