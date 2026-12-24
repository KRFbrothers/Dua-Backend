"""Audit H-1: deploy-adk.sh caps service-level max instances and passes AGENT_DAILY_TOKEN_LIMIT through only when set.

gcloud and git are stubbed, so nothing touches Google Cloud or the real checkout.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform == 'win32', reason='Bash deployment script requires a POSIX environment')

SCRIPT = Path(__file__).resolve().parents[1] / 'deploy-adk.sh'
SHA = 'a' * 40
STEP_1B_SETTINGS = ('ENGINE_SERVICE_ACCOUNT', 'ENGINE_INGRESS', 'ENGINE_REQUIRE_IAM', 'ENGINE_UPDATE_SECRETS',
                    'ADK_PROMOTE_PERCENT')
SERVICE_JSON = {
    'metadata': {'name': 'dua-ai-engine', 'annotations': {'run.googleapis.com/maxScale': '5'}},
    'spec': {'template': {'metadata': {'annotations': {}}, 'spec': {'containers': [{'env': [
        {'name': 'AGENT_ENGINE', 'value': 'adk'},
        {'name': 'AGENT_DAILY_TOKEN_LIMIT', 'value': '200000'},
    ]}]}}},
    'status': {'latestReadyRevisionName': 'dua-ai-engine-00082-bef',
               'traffic': [{'revisionName': 'dua-ai-engine-00082-bef', 'percent': 100}]},
}


def run(tmp_path, action, revision=None, **settings):
    log = tmp_path / 'gcloud.jsonl'
    gcloud = tmp_path / 'gcloud'
    gcloud.write_text(
        '#!' + sys.executable + '\nimport json,sys\n'
        'args=sys.argv[1:]\n'
        f'open({str(log)!r},"a").write(json.dumps(args)+"\\n")\n'
        'if args[:3]==["run","services","describe"]: print(' + repr(json.dumps(SERVICE_JSON)) + ')\n'
        'if args[:3]==["run","revisions","describe"]: print(' + repr(json.dumps(revision) if revision else '') + ')\n')
    gcloud.chmod(0o755)
    git = tmp_path / 'git'
    git.write_text('#!/usr/bin/env bash\n'
                   'case "$*" in\n'
                   '  *"status --porcelain"*) ;;\n'
                   '  *"branch --show-current"*) echo main ;;\n'
                   f'  *"rev-parse"*) echo {SHA} ;;\n'
                   'esac\n')
    git.chmod(0o755)
    env = {k: v for k, v in os.environ.items()
           if k not in ('ENGINE_MAX_INSTANCES', 'AGENT_DAILY_TOKEN_LIMIT', 'PROJECT_ID', 'REGION', 'SERVICE',
                        'ENGINE_CONCURRENCY', *STEP_1B_SETTINGS)}
    env.update(PATH=str(tmp_path) + os.pathsep + os.environ['PATH'], ADK_IMAGE='example/image:tag',
               ADK_SNAPSHOT=str(tmp_path / 'rollback.json'), ADK_VERIFIED_REVISION='dua-ai-engine-00083-abc')
    env.update(settings)
    result = subprocess.run(['bash', str(SCRIPT), action], check=False, capture_output=True, text=True, env=env)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return result, calls


def flag_value(args, flag):
    return args[args.index(flag) + 1] if flag in args else None


def deploys(calls):
    return [c for c in calls if c[:2] == ['run', 'deploy']]


def test_plan_is_read_only_and_shows_current_and_requested_caps(tmp_path):
    result, calls = run(tmp_path, 'plan')
    assert result.returncode == 0, result.stderr
    assert all(c[:3] == ['run', 'services', 'describe'] for c in calls)
    assert len(calls) == 1
    lines = result.stdout.strip().splitlines()
    assert json.loads(lines[0])['traffic'][0]['revisionName'] == 'dua-ai-engine-00082-bef'
    scaling = json.loads(lines[1])
    # Full equality: a new, renamed or dropped key in the plan report fails here (review point 6).
    assert scaling == {'serviceMaxInstances': '5', 'latestTemplateRevisionMaxInstances': 'unset',
                       'latestTemplateRevisionConcurrency': 'unset (Cloud Run default 80)',
                       'engineThreadsEnvOnService': 'unset', 'agentDailyTokenLimitOnService': '200000'}
    assert 'Requested service max instances for the next deploy/promote: 3' in result.stdout
    assert 'WARNING: AGENT_DAILY_TOKEN_LIMIT is not set' in result.stderr


def test_deploy_stages_candidate_with_service_level_cap_default_3(tmp_path):
    result, calls = run(tmp_path, 'deploy')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert '--no-traffic' in deploy
    assert flag_value(deploy, '--max') == '3'
    assert '--max-instances' not in deploy
    env = flag_value(deploy, '--update-env-vars')
    assert env == f'AGENT_ENGINE=adk,ADK_PRODUCTION=1,DUA_BUILD_SHA={SHA},ENGINE_CONCURRENCY=8'
    assert 'WARNING: AGENT_DAILY_TOKEN_LIMIT is not set' in result.stderr


def test_deploy_passes_token_limit_through_only_when_set(tmp_path):
    result, calls = run(tmp_path, 'deploy', AGENT_DAILY_TOKEN_LIMIT='150000', ENGINE_MAX_INSTANCES='2')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert flag_value(deploy, '--max') == '2'
    assert ',AGENT_DAILY_TOKEN_LIMIT=150000,' in (flag_value(deploy, '--update-env-vars') or '')
    assert 'WARNING' not in result.stderr


def test_promote_sets_cap_without_new_revision_before_moving_traffic(tmp_path):
    result, calls = run(tmp_path, 'promote', ENGINE_MAX_INSTANCES='4')
    assert result.returncode == 0, result.stderr
    run_calls = [c for c in calls if c[0] == 'run']
    assert [c[1:3] for c in run_calls] == [['services', 'update'], ['services', 'update-traffic']]
    assert flag_value(run_calls[0], '--max') == '4'
    assert not any(a.startswith('--update-env-vars') or a == '--image' for a in run_calls[0])
    assert flag_value(run_calls[1], '--to-revisions') == 'dua-ai-engine-00083-abc=100'


def test_rollback_is_unchanged(tmp_path):
    snapshot = tmp_path / 'rollback.json'
    snapshot.write_text(json.dumps({'service': 'dua-ai-engine', 'project': 'global-healer-m6shk', 'region': 'us-central1',
                                    'traffic': [{'revisionName': 'dua-ai-engine-old', 'percent': 100}]}))
    result, calls = run(tmp_path, 'rollback')
    assert result.returncode == 0, result.stderr
    # Traffic moves first; after that rollback only reads the target revision (audit M3 follow-up).
    assert [c[:3] for c in calls] == [['run', 'services', 'update-traffic'], ['run', 'revisions', 'describe']]
    assert not any(c[:3] in (['run', 'deploy'], ['run', 'services', 'update']) for c in calls)


@pytest.mark.parametrize('name,value', [('ENGINE_MAX_INSTANCES', '0'), ('ENGINE_MAX_INSTANCES', 'two'),
                                        ('ENGINE_MAX_INSTANCES', '-1'), ('AGENT_DAILY_TOKEN_LIMIT', 'lots')])
def test_invalid_values_stop_before_any_gcloud_call(tmp_path, name, value):
    for action in ('plan', 'deploy', 'promote'):
        result, calls = run(tmp_path, action, **{name: value})
        assert result.returncode == 2, (action, result.stderr)
        assert calls == []


# --- Audit M3: engine concurrency matches the gunicorn thread count -------------------------------

def revision_concurrency(call):
    return flag_value(call, '--concurrency')


def test_deploy_sets_candidate_concurrency_and_engine_threads_from_one_value(tmp_path):
    result, calls = run(tmp_path, 'deploy')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert revision_concurrency(deploy) == '8'
    assert flag_value(deploy, '--max') == '3', 'H-1 max-instances cap unchanged'
    assert '--no-traffic' in deploy
    assert 'ENGINE_CONCURRENCY=8' in (flag_value(deploy, '--update-env-vars') or '')
    assert 'Total capacity: 3 x 8 = 24' in result.stdout


def test_engine_concurrency_override_moves_both_values_together(tmp_path):
    result, calls = run(tmp_path, 'deploy', ENGINE_CONCURRENCY='12', ENGINE_MAX_INSTANCES='2')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert revision_concurrency(deploy) == '12'
    assert 'ENGINE_CONCURRENCY=12' in (flag_value(deploy, '--update-env-vars') or '')
    assert 'Total capacity: 2 x 12 = 24' in result.stdout


def test_plan_shows_current_and_requested_concurrency(tmp_path):
    result, calls = run(tmp_path, 'plan')
    assert result.returncode == 0, result.stderr
    assert all(c[:3] == ['run', 'services', 'describe'] for c in calls)
    scaling = json.loads(result.stdout.strip().splitlines()[1])
    assert scaling['latestTemplateRevisionConcurrency'] == 'unset (Cloud Run default 80)'
    assert scaling['engineThreadsEnvOnService'] == 'unset'
    assert 'Requested candidate revision concurrency for the next deploy: 8' in result.stdout


def test_promote_does_not_change_revision_concurrency(tmp_path):
    result, calls = run(tmp_path, 'promote')
    assert result.returncode == 0, result.stderr
    assert not any('--concurrency' in arg for c in calls for arg in c)
    assert not deploys(calls)


@pytest.mark.parametrize('value', ['0', 'eight', '-4', '1001', '8.5'])
def test_invalid_engine_concurrency_stops_before_any_gcloud_call(tmp_path, value):
    for action in ('plan', 'deploy', 'promote'):
        result, calls = run(tmp_path, action, ENGINE_CONCURRENCY=value)
        assert result.returncode == 2, (action, result.stderr)
        assert calls == []


# --- Rollback is never blocked by scaling or token settings ---------------------------------------

@pytest.mark.parametrize('name,value', [('ENGINE_MAX_INSTANCES', '0'), ('ENGINE_CONCURRENCY', '1001'),
                                        ('ENGINE_CONCURRENCY', 'eight'), ('AGENT_DAILY_TOKEN_LIMIT', 'lots')])
def test_rollback_runs_even_with_invalid_scaling_settings(tmp_path, name, value):
    snapshot = tmp_path / 'rollback.json'
    snapshot.write_text(json.dumps({'service': 'dua-ai-engine', 'project': 'global-healer-m6shk', 'region': 'us-central1',
                                    'traffic': [{'revisionName': 'dua-ai-engine-old', 'percent': 100}]}))
    result, calls = run(tmp_path, 'rollback', **{name: value})
    assert result.returncode == 0, result.stderr
    assert [c[:3] for c in calls] == [['run', 'services', 'update-traffic'], ['run', 'revisions', 'describe']]
    assert flag_value(calls[0], '--to-revisions') == 'dua-ai-engine-old=100'


# --- Rollback warns when the target revision predates audit M3 -----------------------------------

def write_snapshot(tmp_path, *revisions):
    share = 100 // len(revisions)
    traffic = [{'revisionName': r, 'percent': share} for r in revisions]
    traffic[0]['percent'] += 100 - share * len(revisions)
    (tmp_path / 'rollback.json').write_text(json.dumps({
        'service': 'dua-ai-engine', 'project': 'global-healer-m6shk', 'region': 'us-central1', 'traffic': traffic}))


def revision_json(concurrency=None, threads=None):
    env = [{'name': 'AGENT_ENGINE', 'value': 'adk'}]
    if threads is not None:
        env.append({'name': 'ENGINE_CONCURRENCY', 'value': threads})
    spec = {'containers': [{'env': env}]}
    if concurrency is not None:
        spec['containerConcurrency'] = concurrency
    return {'metadata': {'name': 'dua-ai-engine-old'}, 'spec': spec}


def test_rollback_to_pre_m3_revision_warns_but_still_moves_traffic(tmp_path):
    write_snapshot(tmp_path, 'dua-ai-engine-old')
    result, calls = run(tmp_path, 'rollback', revision=revision_json(concurrency=80))
    assert result.returncode == 0, result.stderr
    assert calls[0][:3] == ['run', 'services', 'update-traffic']
    assert flag_value(calls[1], '--project') == 'global-healer-m6shk'
    assert calls[1][3] == 'dua-ai-engine-old'
    assert 'WARNING: rolled-back revision dua-ai-engine-old has concurrency 80' in result.stderr
    assert 'unset (8 threads, no probe headroom)' in result.stderr


def test_rollback_to_matching_revision_does_not_warn(tmp_path):
    write_snapshot(tmp_path, 'dua-ai-engine-old')
    result, _calls = run(tmp_path, 'rollback', revision=revision_json(concurrency=8, threads='8'))
    assert result.returncode == 0, result.stderr
    assert 'WARNING' not in result.stderr


def test_rollback_checks_every_revision_in_the_split(tmp_path):
    write_snapshot(tmp_path, 'dua-ai-engine-a', 'dua-ai-engine-b')
    result, calls = run(tmp_path, 'rollback', revision=revision_json(concurrency=8, threads='8'))
    assert result.returncode == 0, result.stderr
    assert flag_value(calls[0], '--to-revisions') == 'dua-ai-engine-a=50,dua-ai-engine-b=50'
    assert [c[3] for c in calls[1:]] == ['dua-ai-engine-a', 'dua-ai-engine-b']


def test_rollback_survives_an_unreadable_revision(tmp_path):
    write_snapshot(tmp_path, 'dua-ai-engine-old')
    result, calls = run(tmp_path, 'rollback')  # stub prints nothing for revisions describe
    assert result.returncode == 0, result.stderr
    assert calls[0][:3] == ['run', 'services', 'update-traffic']
    assert 'WARNING: could not read revision dua-ai-engine-old' in result.stderr


# --- Step 1B: opt-in Cloud Run IAM, ingress, service account, Secret Manager and staged promote ---------

SECURITY_FLAGS = ('--service-account', '--ingress', '--no-allow-unauthenticated', '--allow-unauthenticated',
                  '--update-secrets')
STEP_1B_ALL = {'ENGINE_SERVICE_ACCOUNT': 'dua-engine@global-healer-m6shk.iam.gserviceaccount.com',
               'ENGINE_INGRESS': 'internal', 'ENGINE_REQUIRE_IAM': '1',
               'ENGINE_UPDATE_SECRETS': 'DUA_APP_TOKEN=dua-app-token:latest,SUPABASE_ANON_KEY=supabase-anon:3'}


def test_deploy_without_step_1b_settings_keeps_ingress_iam_account_and_secrets(tmp_path):
    result, calls = run(tmp_path, 'deploy')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert not any(arg in SECURITY_FLAGS for arg in deploy)
    assert not any(arg.startswith(('--set-', '--clear-')) for c in calls for arg in c)


def test_deploy_passes_every_step_1b_setting_with_update_flags_only(tmp_path):
    result, calls = run(tmp_path, 'deploy', **STEP_1B_ALL)
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert flag_value(deploy, '--service-account') == STEP_1B_ALL['ENGINE_SERVICE_ACCOUNT']
    assert flag_value(deploy, '--ingress') == 'internal'
    assert '--no-allow-unauthenticated' in deploy
    assert flag_value(deploy, '--update-secrets') == STEP_1B_ALL['ENGINE_UPDATE_SECRETS']
    assert '--no-traffic' in deploy
    assert not any(arg.startswith('--set-') for arg in deploy)
    assert flag_value(deploy, '--update-env-vars') == f'AGENT_ENGINE=adk,ADK_PRODUCTION=1,DUA_BUILD_SHA={SHA},ENGINE_CONCURRENCY=8'


def test_require_iam_zero_changes_nothing(tmp_path):
    result, calls = run(tmp_path, 'deploy', ENGINE_REQUIRE_IAM='0')
    assert result.returncode == 0, result.stderr
    [deploy] = deploys(calls)
    assert not any(arg in SECURITY_FLAGS for arg in deploy)


def test_plan_reports_service_account_ingress_and_requested_settings_read_only(tmp_path):
    result, calls = run(tmp_path, 'plan', ENGINE_INGRESS='internal', ENGINE_REQUIRE_IAM='1', ADK_PROMOTE_PERCENT='5')
    assert result.returncode == 0, result.stderr
    assert [c[:3] for c in calls] == [['run', 'services', 'describe']]
    reports = [json.loads(line) for line in result.stdout.splitlines() if line.startswith('{')]
    assert {'serviceAccountOnService': 'unset (Compute Engine default service account)',
            'ingressOnService': 'unset (all)'} in reports
    assert 'ENGINE_INGRESS: internal. ENGINE_REQUIRE_IAM: 1.' in result.stdout
    assert 'ADK_PROMOTE_PERCENT for the next promote: 5.' in result.stdout
    assert 'block Android' in result.stderr


def test_plan_reads_service_account_and_ingress_from_the_service(tmp_path, monkeypatch):
    service = json.loads(json.dumps(SERVICE_JSON))
    service['metadata']['annotations']['run.googleapis.com/ingress'] = 'internal'
    service['spec']['template']['spec']['serviceAccountName'] = 'dua-engine@p-123456.iam.gserviceaccount.com'
    monkeypatch.setitem(globals(), 'SERVICE_JSON', service)
    result, _ = run(tmp_path, 'plan')
    assert result.returncode == 0, result.stderr
    assert ('{"serviceAccountOnService": "dua-engine@p-123456.iam.gserviceaccount.com", "ingressOnService": "internal"}'
            in result.stdout)
    assert 'block Android' not in result.stderr


@pytest.mark.parametrize('percent', ['5', '25', '100'])
def test_promote_moves_the_requested_share_of_traffic(tmp_path, percent):
    result, calls = run(tmp_path, 'promote', ADK_PROMOTE_PERCENT=percent)
    assert result.returncode == 0, result.stderr
    [traffic] = [c for c in calls if c[:3] == ['run', 'services', 'update-traffic']]
    assert flag_value(traffic, '--to-revisions') == f'dua-ai-engine-00083-abc={percent}'


@pytest.mark.parametrize('name,value', [
    ('ENGINE_INGRESS', 'public'), ('ENGINE_INGRESS', 'internal;rm'), ('ENGINE_REQUIRE_IAM', 'yes'),
    ('ENGINE_REQUIRE_IAM', '2'), ('ENGINE_SERVICE_ACCOUNT', 'someone@gmail.com'),
    ('ENGINE_SERVICE_ACCOUNT', 'a b@p-123456.iam.gserviceaccount.com'),
    ('ENGINE_UPDATE_SECRETS', 'lower=secret:latest'), ('ENGINE_UPDATE_SECRETS', 'TOKEN=secret'),
    ('ENGINE_UPDATE_SECRETS', 'TOKEN=secret:latest,BAD'), ('ENGINE_UPDATE_SECRETS', '/mnt/x=secret:latest'),
    ('ADK_PROMOTE_PERCENT', '0'), ('ADK_PROMOTE_PERCENT', '101'), ('ADK_PROMOTE_PERCENT', '5%'),
    ('ADK_PROMOTE_PERCENT', '-5')])
def test_invalid_step_1b_values_stop_before_any_gcloud_call(tmp_path, name, value):
    for action in ('plan', 'deploy', 'promote'):
        result, calls = run(tmp_path, action, **{name: value})
        assert result.returncode == 2, (action, result.stderr)
        assert calls == []


@pytest.mark.parametrize('name,value', [('ENGINE_INGRESS', 'public'), ('ADK_PROMOTE_PERCENT', '0'),
                                        ('ENGINE_UPDATE_SECRETS', 'bad')])
def test_rollback_runs_even_with_invalid_step_1b_settings(tmp_path, name, value):
    write_snapshot(tmp_path, 'dua-ai-engine-old')
    result, calls = run(tmp_path, 'rollback', **{name: value})
    assert result.returncode == 0, result.stderr
    assert flag_value(calls[0], '--to-revisions') == 'dua-ai-engine-old=100'


# --- Dedicated engine service account setup & GitHub Deploy workflow forwarding -------------------

REPO_ROOT = Path(__file__).resolve().parents[3]
SETUP_SCRIPT = REPO_ROOT / 'scripts' / 'setup-github-deploy.sh'
DEPLOY_WORKFLOW = REPO_ROOT / '.github' / 'workflows' / 'deploy.yml'


def _run_setup_script(tmp_path, *, service_json=None, existing_sas=()):
    log = tmp_path / 'gcloud-setup.jsonl'
    created = tmp_path / 'created-sas.txt'
    created.write_text('\n'.join(existing_sas) + ('\n' if existing_sas else ''))
    gcloud = tmp_path / 'gcloud'
    gcloud.write_text(
        '#!' + sys.executable + '\n'
        'import json, pathlib, sys\n'
        'args = sys.argv[1:]\n'
        f'log = pathlib.Path({str(log)!r})\n'
        f'created = pathlib.Path({str(created)!r})\n'
        'with log.open("a") as f: f.write(json.dumps(args) + "\\n")\n'
        'sas = set(line.strip() for line in created.read_text().splitlines() if line.strip())\n'
        'if args[:2] == ["projects", "describe"]:\n'
        '    print("123456789")\n'
        'elif args[:3] == ["iam", "service-accounts", "describe"]:\n'
        '    sys.exit(0 if args[3] in sas else 1)\n'
        'elif args[:3] == ["iam", "service-accounts", "create"]:\n'
        '    proj = args[args.index("--project") + 1]\n'
        '    sas.add(f"{args[3]}@{proj}.iam.gserviceaccount.com")\n'
        '    created.write_text("\\n".join(sorted(sas)) + "\\n")\n'
        'elif args[:3] == ["run", "services", "describe"]:\n'
        f'    svc = {service_json!r}\n'
        '    if svc is None:\n'
        '        sys.exit(1)\n'
        '    if "--format=json" in args:\n'
        '        print(json.dumps(svc))\n'
        '    else:\n'
        '        print("us-central1-docker.pkg.dev/global-healer-m6shk/dua-ai-engine/engine:abc123")\n'
        'elif args[:3] == ["storage", "buckets", "list"]:\n'
        '    print("global-healer-m6shk_cloudbuild")\n'
    )
    gcloud.chmod(0o755)
    env = dict(os.environ, PATH=str(tmp_path) + os.pathsep + os.environ['PATH'], PROJECT_ID='global-healer-m6shk')
    result = subprocess.run(['bash', str(SETUP_SCRIPT)], check=False, capture_output=True, text=True, env=env)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    return result, calls


def test_setup_github_deploy_creates_and_binds_dedicated_engine_service_account(tmp_path):
    service = {
        'spec': {'template': {'spec': {
            'serviceAccountName': '123456789-compute@developer.gserviceaccount.com',
            'containers': [{'env': [
                {'name': 'ADK_SESSION_DB_URL', 'valueFrom': {'secretKeyRef': {'name': 'adk-session-db-url'}}},
                {'name': 'DUA_APP_TOKEN', 'valueFrom': {'secretKeyRef': {'name': 'dua-app-token'}}},
            ]}],
        }}},
    }
    result, calls = _run_setup_script(
        tmp_path,
        service_json=service,
        existing_sas=(
            'dua-api@global-healer-m6shk.iam.gserviceaccount.com',
            'dua-api-build@global-healer-m6shk.iam.gserviceaccount.com',
        ),
    )
    assert result.returncode == 0, result.stderr
    engine_sa = 'dua-engine@global-healer-m6shk.iam.gserviceaccount.com'
    assert any(c[:4] == ['iam', 'service-accounts', 'create', 'dua-engine'] for c in calls)
    assert any(
        c[:3] == ['projects', 'add-iam-policy-binding', 'global-healer-m6shk']
        and flag_value(c, '--member') == f'serviceAccount:{engine_sa}'
        and flag_value(c, '--role') == 'roles/aiplatform.user'
        for c in calls
    )
    secret_grants = {
        c[2] for c in calls
        if c[:2] == ['secrets', 'add-iam-policy-binding']
        and flag_value(c, '--member') == f'serviceAccount:{engine_sa}'
        and flag_value(c, '--role') == 'roles/secretmanager.secretAccessor'
    }
    assert secret_grants == {'adk-session-db-url', 'dua-app-token'}
    act_as_targets = [
        c[3] for c in calls
        if c[:3] == ['iam', 'service-accounts', 'add-iam-policy-binding']
        and flag_value(c, '--role') == 'roles/iam.serviceAccountUser'
    ]
    assert engine_sa in act_as_targets
    assert '123456789-compute@developer.gserviceaccount.com' not in act_as_targets
    assert f'ENGINE_SERVICE_ACCOUNT  {engine_sa}' in result.stdout


def test_setup_github_deploy_reuses_existing_custom_dedicated_engine_sa(tmp_path):
    custom_sa = 'custom-engine@global-healer-m6shk.iam.gserviceaccount.com'
    service = {'spec': {'template': {'spec': {'serviceAccountName': custom_sa, 'containers': []}}}}
    result, calls = _run_setup_script(tmp_path, service_json=service, existing_sas=(custom_sa,))
    assert result.returncode == 0, result.stderr
    assert not any(c[:3] == ['iam', 'service-accounts', 'create'] and c[3] == 'dua-engine' for c in calls)
    assert any(
        c[:4] == ['iam', 'service-accounts', 'add-iam-policy-binding', custom_sa]
        and flag_value(c, '--role') == 'roles/iam.serviceAccountUser'
        for c in calls
    )
    assert f'ENGINE_SERVICE_ACCOUNT  {custom_sa}' in result.stdout


def test_deploy_workflow_forwards_engine_security_vars():
    workflow = DEPLOY_WORKFLOW.read_text(encoding='utf-8')
    engine_section = workflow.split('- name: Engine', 1)[1].split('- name: API', 1)[0]
    assert 'ENGINE_SERVICE_ACCOUNT: ${{ vars.ENGINE_SERVICE_ACCOUNT }}' in engine_section
    assert 'ENGINE_INGRESS: ${{ vars.ENGINE_INGRESS }}' in engine_section
    assert 'ENGINE_REQUIRE_IAM: ${{ vars.ENGINE_REQUIRE_IAM }}' in engine_section
