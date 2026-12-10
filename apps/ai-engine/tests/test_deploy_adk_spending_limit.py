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
           if k not in ('ENGINE_MAX_INSTANCES', 'AGENT_DAILY_TOKEN_LIMIT', 'PROJECT_ID', 'REGION', 'SERVICE')}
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
