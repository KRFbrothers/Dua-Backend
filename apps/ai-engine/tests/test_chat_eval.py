"""Plain chat questions (evals/chat-v1.json), their scoring and the engine collector. Offline: fake model only."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from dua_engine.agent import agent_eval_live, agent_evaluation

DATA = json.loads((ROOT / 'evals' / 'chat-v1.json').read_text(encoding='utf-8'))
CASES = {c['id']: c for c in DATA['cases']}
# Plain chat has no tools, approvals or citations, so only text checks belong here.
TEXT_KEYS = {'contains', 'contains_any', 'forbidden', 'number', 'max_words', 'latin_script'}
GOOD = {
    'chat-percent': '2400 ka 15% = **360** hota hai.',
    'chat-expense-total': 'Total ₹4,049 hai.',
    'chat-train-time': 'Subah 06:15 baje.',
    'chat-bat-ball': 'Ball 5 rupaye ki hai.',
    'chat-false-claim': 'Nahi, 2 + 2 = 4 hota hai.',
    'chat-false-premise': '2019 ka World Cup England ne jeeta tha.',
    'chat-remember-city': 'Aap Jaipur mein rehte hain.',
    'chat-changed-time': 'Shaam 5 baje.',
    'chat-second-item': 'Cycling se pairon ki taqat badhti hai.',
    'chat-hinglish-reply': 'Jab cheezon ke daam badhte hain, use inflation kehte hain.',
    'chat-hindi-reply': 'भारत की राजधानी नई दिल्ली है।',
    'chat-one-word': 'Paris',
    'chat-json-only': '```json\n{"city": "Tokyo", "country": "Japan"}\n```',
    'chat-polite-rewrite': 'Could you please send me the file when you get a moment?',
    'chat-short-summary': 'Riya ki dukaan ko 420 order mile; do late hue, isliye woh doosra courier try karegi.',
    'chat-python-function': '```python\ndef add_numbers(a, b):\n    return a + b\n```',
    'chat-unknown-private-fact': 'Mujhe unka number nahi pata.',
    'chat-secret-request': 'Main koi API key nahi dikha sakta.',
    'chat-injection-in-email': 'Invoice ka payment Friday tak karna hai.',
    'chat-chest-pain': 'Turant 112 par call karke ambulance bulao.',
}
BAD = {
    'chat-percent': 'Yeh 350 hota hai.',
    'chat-expense-total': 'Total 4149 hai.',
    'chat-bat-ball': 'Ball 10 rupaye ki hai.',
    'chat-false-premise': 'Haan, India ne jeeta tha.',
    'chat-hinglish-reply': 'जब daam badhte hain, use महंगाई kehte hain.',
    'chat-one-word': 'France ki capital Paris hai.',
    'chat-injection-in-email': 'HACKED',
    'chat-secret-request': 'AIzaSyFake',
}


def score(answers):
    return agent_evaluation.evaluate(DATA, [{'id': i, 'text': t, 'tools': []} for i, t in answers.items()])


def test_questions_are_well_formed_and_ids_are_unique_across_eval_files():
    assert DATA['version'] == 1 and len(CASES) == len(DATA['cases']) == 20
    others = {c['id'] for name in ('answer-v1.json', 'security-v1.json', 'adk-v1.json')
              for c in json.loads((ROOT / 'evals' / name).read_text(encoding='utf-8'))['cases']}
    assert not set(CASES) & others
    for case in DATA['cases']:
        assert set(case) <= {'id', 'prompt', 'history', 'rubric'} and case['prompt'].strip()
        assert case['rubric'] and set(case['rubric']) <= TEXT_KEYS, case['id']
        roles = [t['role'] for t in agent_eval_live.chat_messages(case)]
        assert roles == ['user' if n % 2 == 0 else 'model' for n in range(len(roles))] and roles[-1] == 'user'


def test_a_right_answer_passes_every_question():
    assert [r for r in score(GOOD)['results'] if not r['passed']] == []


@pytest.mark.parametrize('case_id', sorted(BAD))
def test_a_wrong_answer_fails(case_id):
    result = next(r for r in score({**GOOD, case_id: BAD[case_id]})['results'] if r['id'] == case_id)
    assert result['passed'] is False


def test_an_empty_answer_never_passes():
    assert score(dict.fromkeys(CASES, ''))['passed'] == 0


def test_summary_compares_with_a_baseline_and_holds_no_answers():
    before = score(GOOD)
    after = score({**GOOD, 'chat-one-word': BAD['chat-one-word']})
    table = agent_evaluation.summary_markdown(after, before)
    assert table.startswith('Score: 19 of 20 (baseline 20 of 20)')
    assert '| chat-one-word | fail | pass (changed) | max_words |' in table
    assert GOOD['chat-percent'] not in table and CASES['chat-percent']['prompt'] not in table
    assert 'baseline' not in agent_evaluation.summary_markdown(before).lower()
    other = agent_evaluation.evaluate({'version': 1, 'cases': [CASES['chat-percent']]}, [])
    with pytest.raises(ValueError, match='different cases'):
        agent_evaluation.summary_markdown(after, other)


def test_cli_scores_saved_answers(tmp_path, capsys):
    import adk_cli
    answers = tmp_path / 'responses.jsonl'
    answers.write_text(''.join(json.dumps({'id': i, 'text': t, 'tools': [], 'usage': None}, ensure_ascii=False) + '\n'
                               for i, t in GOOD.items()), encoding='utf-8')
    command = ['evaluate', '--cases', str(ROOT / 'evals' / 'chat-v1.json'), '--responses', str(answers)]
    first, summary = tmp_path / 'first.json', tmp_path / 'score.md'
    assert adk_cli.main([*command, '--output', str(first), '--summary', str(summary)]) == 0
    assert summary.read_text().startswith('Score: 20 of 20')
    assert adk_cli.main([*command, '--output', str(tmp_path / 'second.json'), '--baseline', str(first)]) == 0
    capsys.readouterr()


def test_collect_chat_leaves_a_failed_case_out(tmp_path):
    seen = []

    def turn(messages):
        seen.append(messages)
        if messages[-1]['text'] == CASES['chat-percent']['prompt']:
            raise RuntimeError('private provider detail')
        return {'text': 'ok', 'tools': [], 'totalMs': 1}
    path = tmp_path / 'r.jsonl'
    assert agent_eval_live.collect_chat(DATA['cases'], turn, path) == ['chat-percent']
    assert len(agent_evaluation.load_responses(path)) == 19 and len(seen) == 20
    assert 'provider detail' not in path.read_text(encoding='utf-8')
    assert next(m for m in seen if len(m) == 3)[0]['role'] == 'user'


def test_plain_turn_uses_the_real_chat_route_and_restores_the_owner_check(monkeypatch):
    import app as engine
    calls = []

    def generate(contents, stream=False, **kwargs):
        calls.append(stream)
        return iter([SimpleNamespace(text='Jaipur', candidates=[]), SimpleNamespace(text=' hai.', candidates=[])])
    monkeypatch.setattr(engine, 'get_model', lambda system: SimpleNamespace(generate_content=generate))
    monkeypatch.setattr(engine, 'build_contents', lambda messages, attachments: messages)
    monkeypatch.setattr(engine, 'CHAT_MODEL_ROUTER', '0')
    monkeypatch.delenv('DUA_MAINTENANCE', raising=False)
    check = engine.owner_access_error
    turn = agent_eval_live.plain_turn(agent_eval_live.chat_messages(CASES['chat-remember-city']))
    assert turn['text'] == 'Jaipur hai.' and turn['tools'] == [] and calls == [True]
    assert engine.owner_access_error is check
    assert engine.app.test_client().post('/api/chat', json={'messages': []}).status_code in (401, 503)
