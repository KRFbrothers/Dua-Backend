"""Phase 1 shadow skill router (dua_engine/agent/skill_router.py): ranking, card cache, the opt-in switch and the
content-free trace row. A fake embedder stands in for Vertex: no network and no paid call."""
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_evaluation, skill_router
from dua_engine.agent.agent_observability import Trace
from dua_engine.agent.dua_agent_skills import SKILLS

WORDS = ('ui', 'screen', 'api', 'schema', 'test', 'endpoint', 'deploy', 'ci', 'review', 'bug')


class FakeEmbed:
    """Bag-of-words vectors over WORDS; counts calls so the card cache can be checked."""
    def __init__(self, space='fake:test:10'):
        self.space, self.calls = space, []

    def __call__(self, texts, query=False):
        self.calls.append((len(texts), query))
        return [[float(w in text.lower()) for w in WORDS] for text in texts]


SKILLS_SMALL = {
    'frontend': {'title': 'Frontend', 'summary': 'ui screen'},
    'backend': {'title': 'Backend', 'summary': 'api schema'},
    'devops': {'title': 'DevOps', 'summary': 'deploy ci'},
}


@pytest.fixture(autouse=True)
def fresh_cache():
    skill_router._cache.clear()
    yield
    skill_router._cache.clear()


def rows():
    out = []
    # Fixed ids: random hex ids can contain '4111' by chance and fail the no-message check below.
    return out, Trace(request_id='r' * 32, trace_id='a' * 32, sink=out.append)


# ------------------------------------------------------------------ ranking
def test_rank_orders_by_cosine_and_breaks_ties_by_id():
    ranked = skill_router.rank(FakeEmbed(), 'fix the deploy in ci', SKILLS_SMALL)
    assert ranked[0] == ('devops', pytest.approx(1.0))
    assert [skill_id for skill_id, _ in ranked[1:]] == ['backend', 'frontend']  # both 0.0: by id
    assert all(score == 0.0 for _, score in ranked[1:])


def test_cards_are_title_and_summary_of_every_starter_skill():
    pairs = skill_router.cards()
    assert [skill_id for skill_id, _ in pairs] == list(SKILLS)
    for skill_id, text in pairs:
        assert text == f"{SKILLS[skill_id]['title']}: {SKILLS[skill_id]['summary']}"


def test_card_vectors_are_embedded_once_per_space():
    embed = FakeEmbed()
    skill_router.rank(embed, 'ui', SKILLS_SMALL)
    skill_router.rank(embed, 'api', SKILLS_SMALL)
    assert embed.calls == [(3, False), (1, True), (1, True)]
    other = FakeEmbed(space='fake:other:10')
    skill_router.rank(other, 'ui', SKILLS_SMALL)
    assert other.calls == [(3, False), (1, True)]  # another model or size embeds the cards again


def test_query_is_cut_to_bound_the_embedding_cost():
    seen = []

    def embed(texts, query=False):
        seen.append(texts)
        return [[1.0] for _ in texts]
    skill_router.rank(embed, 'x' * 5000, SKILLS_SMALL)
    assert len(seen[-1][0]) == skill_router.MAX_QUERY_CHARS


def test_wrong_vector_count_is_an_error():
    with pytest.raises(ValueError):
        skill_router.rank(lambda texts, query=False: [], 'ui', SKILLS_SMALL)


def test_rank_dataset_feeds_evaluate_routing_and_min_score_abstains():
    dataset = {'version': 1, 'cases': [
        {'id': 'a', 'lang': 'english', 'query': 'build the ui screen', 'expected': ['frontend']},
        {'id': 'b', 'lang': 'hinglish', 'query': 'deploy theek karo', 'expected': ['devops']},
        {'id': 'c', 'lang': 'hinglish', 'query': 'kal ka schedule', 'expected': []},
    ]}
    rankings = skill_router.rank_dataset(FakeEmbed(), dataset, min_score=0.5, skills=SKILLS_SMALL)
    assert rankings == {'a': ['frontend'], 'b': ['devops'], 'c': []}
    report = agent_evaluation.evaluate_routing(dataset, rankings)
    assert (report['top1'], report['abstain']) == (1.0, 1.0)


# ------------------------------------------------------------------ switch
def test_off_by_default_and_without_an_embedding_model(monkeypatch):
    monkeypatch.delenv('DUA_ENABLE_SKILL_ROUTER_SHADOW', raising=False)
    monkeypatch.setenv('ADK_EMBEDDING_MODEL', 'some-model')
    assert skill_router.enabled() is False
    monkeypatch.setenv('DUA_ENABLE_SKILL_ROUTER_SHADOW', '1')
    monkeypatch.setenv('ADK_EMBEDDING_MODEL', ' ')
    assert skill_router.enabled() is False
    monkeypatch.setenv('ADK_EMBEDDING_MODEL', 'some-model')
    assert skill_router.enabled() is True


def test_shadow_off_calls_nothing(monkeypatch):
    monkeypatch.delenv('DUA_ENABLE_SKILL_ROUTER_SHADOW', raising=False)
    out, trace = rows()
    called = []
    assert skill_router.shadow(trace, 'review this PR', [], lambda: called.append(1)) is None
    assert called == [] and [r['action'] for r in out] == ['request.start']


# ------------------------------------------------------------------ trace row
@pytest.fixture
def on(monkeypatch):
    monkeypatch.setenv('DUA_ENABLE_SKILL_ROUTER_SHADOW', '1')
    monkeypatch.setenv('ADK_EMBEDDING_MODEL', 'some-model')


def test_shadow_row_has_ids_and_scores_never_the_message(on):
    out, trace = rows()
    secret_text = 'please review this bug, my card number is 4111 1111'
    thread = skill_router.shadow(trace, secret_text, ['code-reviewer', 'not-a-skill', 7], FakeEmbed)
    assert thread is not None
    thread.join(5)
    row = next(r for r in out if r['action'] == 'skill_router.shadow')
    assert row['status'] == 'ok'
    assert row['ranked_skills'][0] == 'code-reviewer'
    assert len(row['ranked_skills']) == len(row['skill_scores']) == min(skill_router.TOP_K, len(SKILLS))
    assert set(row['ranked_skills']) <= set(SKILLS)
    assert row['requested_skills'] == ['code-reviewer']  # only starter ids are logged
    assert 'secret' not in json.dumps(out) and '4111' not in json.dumps(out)


def test_shadow_failure_is_an_error_row_and_never_raises(on):
    out, trace = rows()

    def broken():
        raise RuntimeError('no credentials for user@example.com')
    thread = skill_router.shadow(trace, 'deploy it', [], broken)
    assert thread is not None
    thread.join(5)
    row = next(r for r in out if r['action'] == 'skill_router.shadow')
    assert row['status'] == 'error' and 'ranked_skills' not in row
    assert 'example.com' not in json.dumps(out)


@pytest.mark.parametrize('trace,text', [(None, 'deploy'), ('trace', ''), ('trace', '   '), ('trace', None)])
def test_shadow_skips_without_trace_or_text(on, trace, text):
    _, real = rows()
    assert skill_router.shadow(real if trace else None, text, [], FakeEmbed) is None


# ------------------------------------------------------------------ wiring in app._agent_producer
def _run_producer(monkeypatch, owner):
    import app as engine

    class Model:
        def generate_content(self, contents, **kw):
            return iter([type("C", (), {"text": "ok", "candidates": []})()])
    monkeypatch.setattr(engine, "get_model", lambda system=None: Model())
    monkeypatch.setattr(engine, "build_contents", lambda m, a: [])
    monkeypatch.setattr(engine, "route_agent", lambda *a, **k: "chat")
    calls = []
    monkeypatch.setattr(skill_router, "shadow", lambda *a: calls.append(a))
    events = []
    engine._agent_producer([{"role": "user", "text": "Is PR ko review karo"}], [], "sys", owner)(
        lambda kind, value=None: events.append(kind) or True)
    assert events[-1] == "done"  # the answer is produced either way
    return calls


def test_producer_starts_the_shadow_with_the_sent_skills(monkeypatch, on):
    _, trace = rows()
    calls = _run_producer(monkeypatch, {"id": "u1", "token": "t", "trace": trace,
                                        "requested_skills": ["code-reviewer"]})
    assert len(calls) == 1
    shadow_trace, text, requested, _factory = calls[0]
    assert shadow_trace is trace and text == "Is PR ko review karo" and requested == ["code-reviewer"]


def test_producer_skips_the_shadow_when_off(monkeypatch):
    monkeypatch.delenv('DUA_ENABLE_SKILL_ROUTER_SHADOW', raising=False)
    _, trace = rows()
    assert _run_producer(monkeypatch, {"id": "u1", "token": "t", "trace": trace}) == []


# ------------------------------------------------------------------ paid eval report (fake embedder)
def test_routing_report_sweeps_thresholds_from_one_ranking_pass():
    dataset = {'version': 1, 'cases': [
        {'id': 'a', 'lang': 'english', 'query': 'build the ui screen', 'expected': ['frontend']},
        {'id': 'b', 'lang': 'hinglish', 'query': 'kal ka schedule', 'expected': []},
    ]}
    embed = FakeEmbed()
    report = skill_router.routing_report(embed, dataset, thresholds=(0.5,), skills=SKILLS_SMALL)
    assert embed.calls == [(3, False), (1, True), (1, True)]  # cards once, one call per case
    no_threshold, at_half = report['sweep']
    assert no_threshold['min_score'] is None and no_threshold['abstain'] == 0.0
    assert at_half['min_score'] == 0.5 and (at_half['top1'], at_half['abstain']) == (1.0, 1.0)
    assert report['cases'] == 2 and report['scores']['a'][0] == ['frontend', 1.0]
    assert report['model'] is None  # the fake has no model; Vertex reports its configured model


def test_eval_command_refuses_without_a_project(monkeypatch, tmp_path):
    monkeypatch.delenv('GOOGLE_CLOUD_PROJECT', raising=False)
    with pytest.raises(SystemExit):
        skill_router.main(['--output', str(tmp_path / 'out.json')])
    assert not (tmp_path / 'out.json').exists()
