"""deploy-adk.sh create: a closed copy of the serving engine in a new region, once.

gcloud is stubbed, so nothing touches Google Cloud.
"""
import copy
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(sys.platform == 'win32', reason='Bash deployment script requires a POSIX environment')

SCRIPT = Path(__file__).resolve().parents[1] / 'deploy-adk.sh'
CONTAINER = {
    'image': 'us-central1-docker.pkg.dev/p/r/engine:abc',
    'env': [{'name': 'ADK_PRODUCTION', 'value': '1'},
            {'name': 'ADK_SESSION_DB_URL', 'valueFrom': {'secretKeyRef': {'name': 'session-db', 'key': 'latest'}}}],
}
SOURCE = {
    'metadata': {'name': 'dua-ai-engine', 'namespace': '123', 'uid': 'u', 'resourceVersion': 'v',
                 'annotations': {'run.googleapis.com/ingress': 'all', 'run.googleapis.com/invoker-iam-disabled': 'true'}},
    'spec': {'template': {
        'metadata': {'name': 'dua-ai-engine-00002-new',
                     'annotations': {'run.googleapis.com/startup-cpu-boost': 'true', 'run.googleapis.com/client-name': 'gcloud'}},
        'spec': {'serviceAccountName': 'dua-engine@p.iam.gserviceaccount.com', 'containerConcurrency': 8,
                 'containers': [CONTAINER]}}},
    'status': {'latestCreatedRevisionName': 'dua-ai-engine-00002-new',
               'traffic': [{'revisionName': 'dua-ai-engine-00001-old', 'tag': 'old'},
                           {'revisionName': 'dua-ai-engine-00002-new', 'percent': 100}]},
}


def create(tmp_path, *, source=None, existing='', list_exit=0, region='asia-south1', **settings):
    log, sent = tmp_path / 'gcloud.jsonl', tmp_path / 'sent.json'
    temporary = tmp_path / 'tmp'
    temporary.mkdir()
    gcloud = tmp_path / 'gcloud'
    gcloud.write_text(
        '#!' + sys.executable + '\nimport json,shutil,sys\n'
        'args=sys.argv[1:]\n'
        f'open({str(log)!r},"a").write(json.dumps(args)+"\\n")\n'
        'if args[:3]==["run","services","list"]:\n'
        f'    print({existing!r}); sys.exit({list_exit})\n'
        f'if args[:3]==["run","services","describe"]: print({json.dumps(source or SOURCE)!r})\n'
        f'if args[:3]==["run","services","replace"]: shutil.copy(args[3],{str(sent)!r})\n')
    gcloud.chmod(0o755)
    env = {k: v for k, v in os.environ.items() if not k.startswith(('ENGINE_', 'ADK_')) and k not in ('PROJECT_ID', 'SERVICE')}
    env.update(PATH=str(tmp_path) + os.pathsep + os.environ['PATH'], REGION=region, TMPDIR=str(temporary), **settings)
    result = subprocess.run(['bash', str(SCRIPT), 'create'], check=False, capture_output=True, text=True, env=env)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    assert list(temporary.iterdir()) == [], 'the copied settings must not stay on disk'
    return result, calls, json.loads(sent.read_text()) if sent.exists() else None


def region_of(call):
    return call[call.index('--region') + 1]


def test_create_copies_the_serving_engine_into_the_new_region(tmp_path):
    result, calls, service = create(tmp_path)
    assert result.returncode == 0, result.stderr
    assert [(c[2], region_of(c)) for c in calls] == [
        ('list', 'asia-south1'), ('describe', 'us-central1'), ('replace', 'asia-south1')]
    assert service is not None
    template = service['spec']['template']
    assert template['spec'] == SOURCE['spec']['template']['spec']
    # No revision name and no client annotations: Cloud Run names the first revision itself.
    assert template['metadata'] == {'annotations': {'run.googleapis.com/startup-cpu-boost': 'true'}}
    assert service['spec']['traffic'] == [{'percent': 100, 'latestRevision': True}]


def test_create_leaves_the_new_service_closed_and_capped(tmp_path):
    result, calls, service = create(tmp_path, ENGINE_MAX_INSTANCES='2')
    assert result.returncode == 0, result.stderr
    assert service is not None
    assert service['metadata'] == {'name': 'dua-ai-engine', 'namespace': '123', 'annotations': {
        'run.googleapis.com/ingress': 'all', 'run.googleapis.com/maxScale': '2'}}
    assert not any('iam' in arg or 'allUsers' in arg or 'unauthenticated' in arg for c in calls for arg in c)
    assert 'closed' in result.stdout


def test_create_never_overwrites_an_existing_service(tmp_path):
    result, calls, service = create(tmp_path, existing='dua-ai-engine')
    assert result.returncode == 2
    assert 'already exists in asia-south1' in result.stderr
    assert [c[2] for c in calls] == ['list'] and service is None


def test_create_stops_when_it_cannot_tell_whether_the_service_exists(tmp_path):
    result, calls, service = create(tmp_path, list_exit=1)
    assert result.returncode != 0
    assert [c[2] for c in calls] == ['list'] and service is None


def test_create_refuses_the_home_region(tmp_path):
    result, calls, _service = create(tmp_path, region='us-central1')
    assert result.returncode == 2
    assert calls == []


@pytest.mark.parametrize('traffic', [
    [{'revisionName': 'dua-ai-engine-00001-old', 'percent': 100}],
    [{'revisionName': 'dua-ai-engine-00001-old', 'percent': 90}, {'revisionName': 'dua-ai-engine-00002-new', 'percent': 10}],
])
def test_create_refuses_settings_that_are_not_fully_live(tmp_path, traffic):
    source = copy.deepcopy(SOURCE)
    source['status']['traffic'] = traffic
    result, _calls, service = create(tmp_path, source=source)
    assert result.returncode != 0
    assert 'does not serve 100% of traffic' in result.stderr
    assert service is None
