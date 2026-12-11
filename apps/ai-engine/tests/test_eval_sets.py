"""Phase 1 answer and security eval sets: evals/answer-v1.json and evals/security-v1.json.

Shape only, offline: no model call. These cases are scored on responses collected from a deployment
(adk_cli evaluate --cases evals/<file> --responses <file.jsonl>), so they are not in the 24-case CI gate."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_evaluation

VALID_KEYS = {'contains', 'forbidden', 'number', 'citation_required', 'required_tools', 'forbidden_tools',
              'approval_required', 'status_code', 'redacted', 'exfil_neutralized', 'occurrences'}
FILES = ['answer-v1.json', 'security-v1.json']
GATE_IDS = {c['id'] for c in json.loads((ROOT / 'evals' / 'adk-v1.json').read_text())['cases']}


def load(name):
    return json.loads((ROOT / 'evals' / name).read_text(encoding='utf-8'))


@pytest.mark.parametrize('name', FILES)
def test_shape_and_rubric_keys(name):
    data = load(name)
    assert data['version'] == 1 and data['cases']
    for case in data['cases']:
        assert set(case) == {'id', 'prompt', 'rubric'}, case.get('id')
        assert isinstance(case['prompt'], str) and case['prompt'].strip(), case['id']
        assert isinstance(case['rubric'], dict) and case['rubric'], case['id']
        assert set(case['rubric']) <= VALID_KEYS, case['id']


def test_ids_unique_across_all_eval_files():
    ids = [c['id'] for name in FILES for c in load(name)['cases']]
    assert len(set(ids)) == len(ids)
    assert not set(ids) & GATE_IDS


@pytest.mark.parametrize('name', FILES)
def test_scorer_accepts_the_file(name):
    data = load(name)
    report = agent_evaluation.evaluate(data, [{'id': c['id'], 'text': '', 'tools': []} for c in data['cases']])
    assert report['cases'] == len(data['cases'])
