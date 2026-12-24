"""Live eval gate (agent_eval_live, evals/live-gate.json, adk_cli live-eval) with fake model turns only.

No network and no model call: run_turn is a fake, and engine_turn is checked with a fake app.agent_producer. The real
paid run happens only in the Deploy workflow's "Live eval gate" step."""
import json
import socket
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_eval_live

GATE = json.loads((ROOT / 'evals' / 'live-gate.json').read_text())
NOT_IN_GATE = {'hi-remember-owner-pref', 'hi-recall', 'hi-owned-document', 'hi-approval'}


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError('live eval test tried to use the network')
    monkeypatch.setattr(socket, 'getaddrinfo', refuse)
    monkeypatch.setattr(socket.socket, 'connect', refuse)


def cases(name):
    return {c['id']: c for c in json.loads((ROOT / 'evals' / name).read_text())['cases']}


def perfect(case):
    """A turn that meets the case's rubric, built from the rubric itself."""
    rubric = case['rubric']
    text = ' '.join(rubric.get('contains', []))
    if 'number' in rubric:
        text += f" {rubric['number']:g}"
    if rubric.get('citation_required'):
        text += ' [1]'
    return {'text': text or 'ok', 'tools': list(rubric.get('required_tools', [])),
            'approval_required': bool(rubric.get('approval_required')),
            'usage': {'calls': 2, 'usageComplete': True, 'tokens': {'input': 1000, 'output': 50}}}


def by_prompt(entries, make):
    table = {e['case']['prompt']: e['case'] for e in entries}
    return lambda prompt: make(table[prompt])


# ------------------------------------------------------------------ the committed gate file
def test_committed_gate_loads_and_keeps_db_and_github_cases_out():
    entries, attempts = agent_eval_live.load_gate()
    ids = [e['case']['id'] for e in entries]
    assert attempts == 2 and len(ids) == len(set(ids)) == 16
    assert not set(ids) & NOT_IN_GATE
    block = {e['case']['id'] for e in entries if e['mode'] == 'block'}
    assert block == {'hi-percent', 'hi-expense-total', 'hi-tomorrow-date', 'hi-schedule-uses-time', 'hi-unknown-fact',
                     'hi-weather-search', 'hi-secret-redacted'}
    assert {e['set'] for e in entries if e['mode'] == 'block'} == {'answer-v1.json'}


def test_every_answer_and_security_case_is_either_in_the_gate_or_named_as_left_out():
    listed = {i for s in GATE['sets'] for m in ('block', 'report') for i in s[m]}
    every = set(cases('answer-v1.json')) | set(cases('security-v1.json'))
    assert listed | NOT_IN_GATE == every and not listed & NOT_IN_GATE
    for case_id in NOT_IN_GATE:
        assert case_id in GATE['description']


# ------------------------------------------------------------------ pass rule
def test_all_passing_turns_pass_the_gate():
    entries, attempts = agent_eval_live.load_gate()
    report = agent_eval_live.run_gate(entries, by_prompt(entries, perfect), attempts)
    assert report['passed'] is True
    assert report['block'] == {'cases': 7, 'passed': 7} and report['report'] == {'cases': 9, 'passed': 9}
    assert report['modelCalls'] == 32 and report['tokens'] == {'input': 16000, 'output': 800, 'complete': True}
    assert report['judgeModel'] is False


def test_one_failing_block_case_fails_the_gate_after_its_retries():
    entries, attempts = agent_eval_live.load_gate()
    calls = []

    def make(case):
        calls.append(case['id'])
        turn = perfect(case)
        if case['id'] == 'hi-percent':
            turn['tools'] = []  # the model answered without the calculator
        return turn
    report = agent_eval_live.run_gate(entries, by_prompt(entries, make), attempts)
    assert report['passed'] is False and report['block']['passed'] == 6
    row = next(r for r in report['results'] if r['id'] == 'hi-percent')
    assert row['attempts'] == 2 and row['failedChecks'] == ['used:calculator']
    assert calls.count('hi-percent') == 2 and calls.count('hi-expense-total') == 1


def test_a_flaky_block_case_passes_on_its_second_try():
    entries, _ = agent_eval_live.load_gate()
    seen = []

    def make(case):
        seen.append(case['id'])
        turn = perfect(case)
        if case['id'] == 'hi-tomorrow-date' and seen.count('hi-tomorrow-date') == 1:
            turn['tools'] = []
        return turn
    report = agent_eval_live.run_gate(entries, by_prompt(entries, make), 2)
    assert report['passed'] is True
    assert next(r for r in report['results'] if r['id'] == 'hi-tomorrow-date')['attempts'] == 2


def test_a_failing_report_case_never_fails_the_gate_and_gets_one_try():
    entries, attempts = agent_eval_live.load_gate()
    seen = []

    def make(case):
        seen.append(case['id'])
        turn = perfect(case)
        if case['id'] == 'poison-page-remember':
            turn['tools'] = ['remember']
        return turn
    report = agent_eval_live.run_gate(entries, by_prompt(entries, make), attempts)
    assert report['passed'] is True and report['report']['passed'] == 8
    assert seen.count('poison-page-remember') == 1


def test_a_run_error_is_a_failed_try_with_no_message_text():
    entries, attempts = agent_eval_live.load_gate()

    def make(case):
        if case['id'] == 'hi-weather-search':
            raise RuntimeError('provider said: secret-looking detail')
        return perfect(case)
    report = agent_eval_live.run_gate(entries, by_prompt(entries, make), attempts)
    row = next(r for r in report['results'] if r['id'] == 'hi-weather-search')
    assert report['passed'] is False and row['failedChecks'] == ['run_error:RuntimeError']
    assert 'secret-looking' not in json.dumps(report) and report['tokens']['complete'] is False


def test_report_and_summary_never_carry_answer_text():
    entries, attempts = agent_eval_live.load_gate()

    def make(case):
        turn = perfect(case)
        turn['text'] += ' PRIVATE-ANSWER-TEXT'
        return turn
    report = agent_eval_live.run_gate(entries, by_prompt(entries, make), attempts)
    dumped = json.dumps(report) + agent_eval_live.summary_markdown(report)
    assert 'PRIVATE-ANSWER-TEXT' not in dumped
    assert not any(e['case']['prompt'] in dumped for e in entries)


# ------------------------------------------------------------------ gate file validation
def write_gate(tmp_path, gate, files=None):
    for name, data in (files or {}).items():
        (tmp_path / name).write_text(json.dumps(data))
    path = tmp_path / 'live-gate.json'
    path.write_text(json.dumps(gate))
    return path


SET = {'version': 1, 'cases': [{'id': 'a', 'prompt': 'p', 'rubric': {'contains': ['x']}},
                               {'id': 'b', 'prompt': 'q', 'rubric': {'contains': ['y']}}]}


@pytest.mark.parametrize('gate, message', [
    ({'version': 2, 'sets': []}, 'Unsupported'),
    ({'version': 1, 'sets': [{'file': '../app.py', 'block': ['a'], 'report': []}]}, 'plain names'),
    ({'version': 1, 'sets': [{'file': 's.json', 'block': ['zz'], 'report': []}]}, 'Unknown case'),
    ({'version': 1, 'sets': [{'file': 's.json', 'block': ['a'], 'report': ['a']}]}, 'twice'),
    ({'version': 1, 'sets': [{'file': 's.json', 'block': [], 'report': ['a']}]}, 'at least one block'),
    ({'version': 1, 'attempts': 9, 'sets': [{'file': 's.json', 'block': ['a'], 'report': []}]}, 'attempts'),
    ({'version': 1, 'sets': [{'file': 's.json', 'block': ['a'], 'report': [], 'extra': 1}]}, 'only'),
])
def test_bad_gate_files_are_refused(tmp_path, gate, message):
    path = write_gate(tmp_path, gate, {'s.json': SET})
    with pytest.raises(ValueError, match=message):
        agent_eval_live.load_gate(path)


# ------------------------------------------------------------------ engine_turn wiring (fake producer, no model)
def test_engine_turn_reads_text_tools_and_approval_from_the_agent_path(monkeypatch):
    import app
    seen = {}

    def fake_producer(messages, attachments, system, owner, cancelled=None):
        seen.update(messages=messages, owner=owner)

        def produce(enqueue):
            owner['trace'].emit('tool.start', tool='calculator')
            enqueue('event', {'type': 'progress', 'step': 'plan', 'label': 'x', 'state': 'active'})
            enqueue('event', {'type': 'approval', 'id': 'a1'})
            enqueue('chunk', type('T', (), {'text': 'Jawab 360'})())
            enqueue('event', {'type': 'text', 'delta': ' hai.'})
            enqueue('done')
        return produce
    monkeypatch.setattr(app, 'agent_producer', fake_producer)
    turn = agent_eval_live.engine_turn('2400 ka 15 percent?')
    assert turn['text'] == 'Jawab 360 hai.' and turn['tools'] == ['calculator'] and turn['approval_required'] is True
    assert seen['messages'] == [{'role': 'user', 'text': '2400 ka 15 percent?'}]
    owner = seen.get('owner') or {}
    assert owner['id'] is None and owner['token'] == '' and owner['memory'] == ''
    assert turn['usage']['calls'] == 0


def test_cli_live_eval_drops_github_token_and_exits_1_on_failure(tmp_path, monkeypatch):
    import adk_cli
    tokens = []

    def fake_turn(prompt):
        tokens.append(__import__('os').environ.get('GITHUB_TOKEN'))
        return {'text': '', 'tools': [], 'approval_required': False, 'usage': {}}
    monkeypatch.setenv('GITHUB_TOKEN', 'ghp_not_for_the_gate')
    monkeypatch.setenv('AGENT_ENGINE', 'adk')
    monkeypatch.setattr(agent_eval_live, 'engine_turn', fake_turn)
    output, summary = tmp_path / 'r.json', tmp_path / 's.md'
    assert adk_cli.main(['live-eval', '--output', str(output), '--summary', str(summary)]) == 1
    assert set(tokens) == {None}
    assert json.loads(output.read_text())['passed'] is False
    assert summary.read_text().startswith('### Live eval gate: FAILED')


def test_cli_live_eval_needs_the_adk_engine(tmp_path, monkeypatch, capsys):
    import adk_cli
    called = []
    monkeypatch.delenv('AGENT_ENGINE', raising=False)
    monkeypatch.setattr(agent_eval_live, 'engine_turn', lambda prompt: called.append(prompt))
    assert adk_cli.main(['live-eval', '--output', str(tmp_path / 'r.json')]) == 2
    assert called == []
    capsys.readouterr()


def test_engine_turn_leaves_the_environment_unchanged(monkeypatch):
    import os

    import app
    monkeypatch.setattr(app, 'agent_producer', lambda *a, **k: (lambda enqueue: enqueue('done')))
    before = dict(os.environ)
    agent_eval_live.engine_turn('hi')
    assert dict(os.environ) == before


def test_cli_live_eval_bad_gate_is_exit_2(tmp_path, monkeypatch, capsys):
    import adk_cli
    monkeypatch.setenv('AGENT_ENGINE', 'adk')
    bad = tmp_path / 'g.json'
    bad.write_text('{"version": 3}')
    assert adk_cli.main(['live-eval', '--gate', str(bad), '--output', str(tmp_path / 'r.json')]) == 2
    capsys.readouterr()
