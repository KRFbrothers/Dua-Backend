"""Phase 1 routing eval set: evals/routing-v1.json and agent_evaluation.evaluate_routing.

Offline: no router, model or embedding call. The dataset is checked against the installed starter skills
(dua_agent_prompts.json via dua_agent_skills.SKILLS), so a renamed or removed skill fails here."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_evaluation
from dua_engine.agent.dua_agent_skills import SKILLS

DATA = json.loads((ROOT / 'evals' / 'routing-v1.json').read_text(encoding='utf-8'))
CASES = DATA['cases']


# ------------------------------------------------------------------ dataset structure
def test_dataset_shape_and_unique_ids():
    assert DATA['version'] == 1
    assert len(CASES) >= 50
    ids = [c['id'] for c in CASES]
    assert len(set(ids)) == len(ids)
    queries = [c['query'].strip().lower() for c in CASES]
    assert len(set(queries)) == len(queries), 'duplicate query'
    for case in CASES:
        assert set(case) == {'id', 'lang', 'query', 'expected'}, case['id']
        assert case['lang'] in {'english', 'hinglish'}, case['id']
        assert isinstance(case['query'], str) and case['query'].strip(), case['id']
        assert isinstance(case['expected'], list) and len(set(case['expected'])) == len(case['expected']), case['id']


def test_at_least_40_percent_roman_hinglish():
    assert sum(c['lang'] == 'hinglish' for c in CASES) / len(CASES) >= 0.4


def test_expected_skills_are_installed_starter_skills():
    for case in CASES:
        for skill_id in case['expected']:
            assert skill_id in SKILLS, (case['id'], skill_id)


def test_every_skill_has_cases_in_both_languages():
    for skill_id in SKILLS:
        for lang in ('english', 'hinglish'):
            hits = [c for c in CASES if c['lang'] == lang and skill_id in c['expected']]
            assert len(hits) >= 3, (skill_id, lang)


def test_no_skill_cases_exist_in_both_languages():
    for lang in ('english', 'hinglish'):
        assert sum(1 for c in CASES if c['lang'] == lang and not c['expected']) >= 5, lang


# ------------------------------------------------------------------ scorer
def perfect():
    return {c['id']: list(c['expected']) for c in CASES}


def test_perfect_router_scores_one_everywhere():
    report = agent_evaluation.evaluate_routing(DATA, perfect())
    assert (report['top1'], report['recall_at_k'], report['abstain']) == (1.0, 1.0, 1.0)
    for lang in ('english', 'hinglish'):
        assert report['byLang'][lang]['top1'] == 1.0 and report['byLang'][lang]['abstain'] == 1.0
    assert report['liveModelAccuracyClaim'] is False


def test_always_abstaining_router_gets_no_skill_credit():
    report = agent_evaluation.evaluate_routing(DATA, {c['id']: [] for c in CASES})
    assert (report['top1'], report['recall_at_k'], report['abstain']) == (0.0, 0.0, 1.0)


def test_returning_every_skill_never_abstains():
    report = agent_evaluation.evaluate_routing(DATA, {c['id']: list(SKILLS) for c in CASES}, k=len(SKILLS))
    assert report['recall_at_k'] == 1.0 and report['abstain'] == 0.0


SMALL = {'version': 1, 'cases': [
    {'id': 'a', 'lang': 'english', 'query': 'q1', 'expected': ['x', 'y']},
    {'id': 'b', 'lang': 'hinglish', 'query': 'q2', 'expected': ['z']},
    {'id': 'c', 'lang': 'hinglish', 'query': 'q3', 'expected': []},
]}


def test_top1_recall_and_k_cut():
    report = agent_evaluation.evaluate_routing(SMALL, {'a': ['w', 'x', 'y'], 'b': ['z'], 'c': ['z']}, k=2)
    by_id = {r['id']: r for r in report['results']}
    assert by_id['a'] == {'id': 'a', 'lang': 'english', 'kind': 'skill', 'top1': False, 'recall': 0.5}
    assert by_id['b']['top1'] is True and by_id['b']['recall'] == 1.0
    assert by_id['c']['abstained'] is False
    assert report['top1'] == 0.5 and report['recall_at_k'] == 0.75 and report['abstain'] == 0.0
    assert report['byLang']['english'] == {'cases': 1, 'top1': 0.0, 'recall_at_k': 0.5, 'abstain': None}
    assert report['byLang']['hinglish'] == {'cases': 2, 'top1': 1.0, 'recall_at_k': 1.0, 'abstain': 0.0}


@pytest.mark.parametrize('rankings', [
    {'a': [], 'b': []},                                  # a case without a ranking
    {'a': [], 'b': [], 'c': [], 'extra': []},            # an unknown case id
    {'a': ['x', 'x'], 'b': [], 'c': []},                 # a repeated skill
    {'a': 'x', 'b': [], 'c': []},                        # not a list
    [],                                                  # not a dict
])
def test_bad_rankings_are_refused(rankings):
    with pytest.raises(ValueError):
        agent_evaluation.evaluate_routing(SMALL, rankings)


@pytest.mark.parametrize('dataset,k', [({'version': 2, 'cases': []}, 5), (SMALL, 0)])
def test_bad_dataset_or_k_is_refused(dataset, k):
    with pytest.raises(ValueError):
        agent_evaluation.evaluate_routing(dataset, {'a': [], 'b': [], 'c': []}, k=k)
