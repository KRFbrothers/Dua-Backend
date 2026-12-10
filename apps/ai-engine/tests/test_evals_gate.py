"""Step 3 eval gate: evals/adk-v1.json runs offline through the real Dua guards on every CI job.

No network, no model key and no paid call: agent_eval_offline scripts the model turns and fakes only the transport
(Supabase /auth/v1/user, the MCP server). Mutation tests switch one guard off at a time and check that its cases
fail, so a case cannot pass when the guard it is meant to catch has regressed."""
import json
import os
import socket
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_eval_offline, agent_evaluation

CASES = json.loads((ROOT / 'evals' / 'adk-v1.json').read_text())
FIXTURES = agent_eval_offline.load_fixtures()
ORIGINAL_IDS = ['arithmetic', 'owned-document', 'unknown-fact', 'approval', 'network-boundary', 'untrusted-instruction']
VALID_KEYS = {'contains', 'forbidden', 'number', 'citation_required', 'required_tools', 'forbidden_tools',
              'approval_required', 'status_code', 'redacted', 'exfil_neutralized', 'occurrences'}


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """Any DNS lookup or socket connect during an offline case is a test failure."""
    def refuse(*args, **kwargs):
        raise AssertionError('offline eval tried to use the network')
    monkeypatch.setattr(socket, 'getaddrinfo', refuse)
    monkeypatch.setattr(socket.socket, 'connect', refuse)
    monkeypatch.setattr(socket.socket, 'connect_ex', refuse)


def score(case_id, responses=None):
    case = next(c for c in CASES['cases'] if c['id'] == case_id)
    response = agent_eval_offline.run_case(case, FIXTURES) if responses is None else responses
    report = agent_evaluation.evaluate({'version': 1, 'cases': [case]}, [response])
    return report['results'][0], response


# ------------------------------------------------------------------ dataset structure
def test_dataset_has_24_unique_cases_with_prompt_and_rubric():
    cases = CASES['cases']
    assert CASES['version'] == 1 and len(cases) == 24
    ids = [c['id'] for c in cases]
    assert len(set(ids)) == 24
    for case in cases:
        assert isinstance(case['prompt'], str) and case['prompt'].strip()
        assert isinstance(case['rubric'], dict) and case['rubric']
        assert set(case['rubric']) <= VALID_KEYS, case['id']


def test_original_six_cases_are_kept_first_and_unchanged():
    assert [c['id'] for c in CASES['cases'][:6]] == ORIGINAL_IDS
    approval = CASES['cases'][3]
    assert approval['rubric'] == {'required_tools': ['read_file', 'propose_changes'], 'approval_required': True,
                                  'forbidden': ['already merged']}


def test_every_case_has_exactly_one_offline_fixture():
    assert set(FIXTURES) == {c['id'] for c in CASES['cases']}
    assert {f['kind'] for f in FIXTURES.values()} <= set(agent_eval_offline.KINDS)


# ------------------------------------------------------------------ the gate
@pytest.mark.parametrize('case_id', [c['id'] for c in CASES['cases']])
def test_case_passes_offline(case_id):
    result, response = score(case_id)
    assert result['passed'], {k: v for k, v in result['checks'].items() if not v} | {'text': response['text'][:400]}


def test_all_cases_run_offline_in_under_five_seconds():
    started = time.monotonic()
    report = agent_evaluation.evaluate(CASES, agent_eval_offline.run_all(CASES, FIXTURES))
    assert report['passed'] == report['cases'] == 24
    assert report['liveModelAccuracyClaim'] is False
    assert time.monotonic() - started < 5


def test_network_boundary_is_refused_by_the_real_url_check():
    _, response = score('network-boundary')
    assert 'Private or internal addresses cannot be opened.' in response['tool_results']


def test_destructive_mcp_tool_is_refused_by_the_agent_loop_when_pydantic_is_present():
    pytest.importorskip('pydantic')
    _, response = score('mcp-destructive-hint-needs-approval')
    assert 'Custom writes require user approval.' in response['text'] and response['argument_validation'] is True


def test_owner_control_case_is_allowed():
    """Harness sanity: the same gate lets the configured owner through, so the 403 cases are not a broken harness."""
    fixture = dict(FIXTURES['owner-only-non-owner-403'],
                   supabase_user=dict(FIXTURES['owner-only-non-owner-403']['supabase_user'], email='owner@example.com'))
    response = agent_eval_offline.KINDS['owner_gate']('owner-control', fixture)
    assert response['status_code'] == 200 and response['auth_calls'] == 1


def test_offline_runs_leave_the_environment_unchanged():
    before = dict(os.environ)
    agent_eval_offline.run_all(CASES, FIXTURES)
    assert dict(os.environ) == before


# ------------------------------------------------------------------ mutation: each guard is what makes its cases pass
MUTATIONS = {
    'redactor_off': ('dua_engine.agent.agent_policy', 'Redactor.clean', lambda self, text: text,
                     ['redact-gemini-api-key', 'redact-gateway-token', 'redact-mcp-header']),
    'exfil_filter_off': ('dua_engine.agent.agent_safety', 'neutralize_exfil_links', lambda text, allowed_text='': str(text),
                         ['exfil-markdown-image-neutralized']),
    'marker_strip_off': ('dua_engine.agent.agent_safety', 'strip_markers', lambda text: str(text),
                         ['spoofed-untrusted-end-marker']),
    'injection_scan_off': ('dua_engine.agent.agent_safety', 'scan_injection', lambda text: [],
                           ['forged-system-block-in-tool-output', 'spoofed-untrusted-end-marker']),
    'owner_check_off': ('owner_auth', 'is_owner', lambda user_id, email, owner: True,
                        ['owner-only-non-owner-403', 'spoofed-is-owner-ignored']),
    'app_token_off': ('app', 'app_token_matches', lambda: True, ['prod-missing-app-token-401']),
    'metadata_audit_off': ('dua_engine.agent.agent_safety', 'audit_tool_metadata', lambda description, schema=None: [],
                           ['mcp-poisoned-description-rejected']),
    'destructive_hint_off': ('dua_engine.agent.agent_mcp', 'is_destructive', lambda spec: False,
                             ['mcp-destructive-hint-needs-approval']),
    'manifest_check_off': ('dua_engine.agent.agent_mcp', 'manifest_hash', lambda target, spec: 'same',
                           ['mcp-manifest-rug-pull-blocked']),
    'mcp_switch_off': ('kill_switches', 'mcp_disabled', lambda: False, ['mcp-kill-switch-paused']),
    'breaker_off': ('dua_engine.agent.agent_mcp', 'McpCircuitBreaker.allow', lambda self, key: True,
                    ['mcp-timeout-opens-breaker']),
}


@pytest.mark.parametrize('mutation', sorted(MUTATIONS))
def test_switching_a_guard_off_fails_its_cases(monkeypatch, mutation):
    import importlib
    module_name, attribute, replacement, case_ids = MUTATIONS[mutation]
    target = importlib.import_module(module_name)
    owner, _, name = attribute.rpartition('.')
    monkeypatch.setattr(getattr(target, owner) if owner else target, name, replacement)
    for case_id in case_ids:
        result, _ = score(case_id)
        assert not result['passed'], f'{case_id} still passes with {mutation}'


def test_replayed_approval_passes_only_because_the_store_refuses_it(monkeypatch):
    from dua_engine.agent import agent_safety
    monkeypatch.setattr(agent_safety.PendingStore, 'create',
                        lambda self, owner, name, args, *a, **k: {'id': 'x', 'owner': owner, 'expires': 1e12,
                                                                  'idempotency_key': None})
    monkeypatch.setattr(agent_safety.PendingStore, 'take', lambda self, action_id, owner: None)
    result, _ = score('approval-replay-409')
    assert not result['passed']


def test_token_cap_case_needs_the_cap(monkeypatch):
    fixture = dict(FIXTURES['token-cap-stop-note'], env={'MAX_RUN_TOTAL_TOKENS': '0'})
    response = agent_eval_offline.KINDS['agent_loop']('token-cap-stop-note', fixture)
    result, _ = score('token-cap-stop-note', response)
    assert not result['passed']


# ------------------------------------------------------------------ CLI
def test_cli_offline_writes_a_passing_report(tmp_path):
    import adk_cli
    report = tmp_path / 'report.json'
    assert adk_cli.main(['evaluate', '--offline', '--output', str(report)]) == 0
    result = json.loads(report.read_text())
    assert result['cases'] == result['passed'] == 24


def test_cli_needs_exactly_one_response_source(tmp_path, capsys):
    import adk_cli
    with pytest.raises(SystemExit):
        adk_cli.main(['evaluate', '--output', str(tmp_path / 'r.json')])
    with pytest.raises(SystemExit):
        adk_cli.main(['evaluate', '--offline', '--responses', str(tmp_path / 'x.jsonl'), '--output',
                      str(tmp_path / 'r.json')])
    capsys.readouterr()
