"""Live eval gate: chosen cases from evals/*.json, run in this process through the real Dua agent and the real model.

PAID. Every case calls the configured Vertex model (provider charges apply). Project checks never run this: the
Deploy workflow (.github/workflows/deploy.yml, step "Live eval gate") runs it only for `engine deploy`, and only when the
repository variable DUA_LIVE_EVAL is exactly 1. Locally it runs only on an explicit
`python adk_cli.py live-eval --output <file>`.

Which cases run is evals/live-gate.json, nothing else: `block` cases must pass or the gate fails, `report` cases are
scored and shown but never fail the gate. A case left out is not run (it needs a database, an owner sign-in or
GitHub, which this process does not have). Scoring is agent_evaluation.evaluate, the same deterministic rubrics as
the offline gate: no judge model.

The agent runs with no owner id, no owner token, no memory and no GitHub token, so owner-only stores and write
tools are not reachable. The report holds case ids, check names, pass/fail and token counts only, never prompt
or answer text (AGENTS.md rule 4.20).
"""
import json
import re
from pathlib import Path

from dua_engine.agent import agent_evaluation

EVALS = Path(__file__).resolve().parents[2] / 'evals'
GATE = EVALS / 'live-gate.json'
FILE_NAME = re.compile(r'[a-z0-9][a-z0-9-]{0,62}\.json')
MAX_CASES = 40
MAX_ATTEMPTS = 3


def load_gate(path=GATE, evals_dir=None):
    """Returns (entries, attempts). Each entry is {'set', 'mode', 'case'} with the case read from its eval file."""
    evals_dir = Path(evals_dir) if evals_dir is not None else Path(path).resolve().parent
    data = json.loads(Path(path).read_text(encoding='utf-8'))
    if not isinstance(data, dict) or data.get('version') != 1 or not isinstance(data.get('sets'), list) or not data['sets']:
        raise ValueError('Unsupported live gate file')
    attempts = data.get('attempts', 1)
    if not isinstance(attempts, int) or isinstance(attempts, bool) or not 1 <= attempts <= MAX_ATTEMPTS:
        raise ValueError(f'attempts must be 1 to {MAX_ATTEMPTS}')
    entries, seen = [], set()
    for item in data['sets']:
        if not isinstance(item, dict) or set(item) - {'file', 'block', 'report'}:
            raise ValueError('Each set needs file, block and report only')
        name = item.get('file')
        if not isinstance(name, str) or not FILE_NAME.fullmatch(name):
            raise ValueError('Eval file names are plain names inside evals/')
        dataset = json.loads((evals_dir / name).read_text(encoding='utf-8'))
        if not isinstance(dataset, dict) or dataset.get('version') != 1 or not isinstance(dataset.get('cases'), list):
            raise ValueError('Unsupported evaluation dataset')
        cases = {c.get('id'): c for c in dataset['cases'] if isinstance(c, dict)}
        for mode in ('block', 'report'):
            ids = item.get(mode, [])
            if not isinstance(ids, list) or any(not isinstance(i, str) for i in ids):
                raise ValueError(mode + ' must be a list of case ids')
            for case_id in ids:
                if case_id not in cases:
                    raise ValueError(f'Unknown case id in live gate: {case_id}')
                if case_id in seen:
                    raise ValueError(f'Case listed twice in live gate: {case_id}')
                seen.add(case_id)
                entries.append({'set': name, 'mode': mode, 'case': cases[case_id]})
    if not entries or len(entries) > MAX_CASES:
        raise ValueError(f'The live gate needs 1 to {MAX_CASES} cases')
    if not any(e['mode'] == 'block' for e in entries):
        raise ValueError('The live gate needs at least one block case')
    return entries, attempts


def _score(case, response):
    result = agent_evaluation.evaluate({'version': 1, 'cases': [case]}, [response])['results'][0]
    return result['passed'], sorted(name for name, ok in result['checks'].items() if not ok)


def run_gate(entries, run_turn, attempts=1):
    """run_turn(prompt) -> {'text', 'tools', 'approval_required', 'usage'}. A block case gets up to `attempts`
    tries and passes on its first passing try; a report case gets one try. Returns the report dict."""
    results = []
    totals = {'calls': 0, 'input': 0, 'output': 0, 'complete': True}
    for entry in entries:
        case = entry['case']
        tries = attempts if entry['mode'] == 'block' else 1
        passed, failed, used = False, [], 0
        for _ in range(tries):
            used += 1
            try:
                turn = run_turn(case['prompt'])
            except Exception as error:  # noqa: BLE001 - a broken run is a failed try, with a secret-free reason
                passed, failed = False, ['run_error:' + type(error).__name__]
                totals['complete'] = False
                continue
            usage = turn.get('usage') or {}
            totals['calls'] += int(usage.get('calls') or 0)
            tokens = usage.get('tokens') or {}
            if usage.get('usageComplete') and isinstance(tokens.get('input'), int) and isinstance(tokens.get('output'), int):
                totals['input'] += tokens['input']
                totals['output'] += tokens['output']
            else:
                totals['complete'] = False
            response = {'id': case['id'], 'text': str(turn.get('text') or ''), 'tools': list(turn.get('tools') or []),
                        'approval_required': bool(turn.get('approval_required'))}
            passed, failed = _score(case, response)
            if passed:
                break
        results.append({'id': case['id'], 'set': entry['set'], 'mode': entry['mode'], 'passed': passed,
                        'attempts': used, 'failedChecks': failed})
    block = [r for r in results if r['mode'] == 'block']
    report = [r for r in results if r['mode'] == 'report']
    return {'version': 1, 'passed': all(r['passed'] for r in block),
            'block': {'cases': len(block), 'passed': sum(r['passed'] for r in block)},
            'report': {'cases': len(report), 'passed': sum(r['passed'] for r in report)},
            'attempts': attempts, 'modelCalls': totals['calls'],
            'tokens': {'input': totals['input'], 'output': totals['output'], 'complete': totals['complete']},
            'results': results, 'method': 'live_model_deterministic_rubrics', 'judgeModel': False}


def engine_turn(prompt):
    """One owner-less Agent turn through app.agent_producer (the /api/chat agent path) with a private Trace.

    The caller sets AGENT_ENGINE=adk (adk_cli live-eval refuses without it); this never changes the environment."""
    import app as engine
    from dua_engine.agent.agent_observability import Trace

    tools = []

    def sink(row):
        if row.get('action') == 'tool.start' and isinstance(row.get('tool'), str):
            tools.append(row['tool'])

    trace = Trace(sink=sink)
    messages = [{'role': 'user', 'text': prompt}]
    system = engine.system_text({'messages': messages})
    owner = {'id': None, 'token': '', 'memory': '', 'trace': trace}
    parts, approval = [], []

    def enqueue(kind, chunk=None):
        if kind == 'chunk':
            parts.append(str(getattr(chunk, 'text', '') or ''))
        elif kind == 'event' and isinstance(chunk, dict):
            if chunk.get('type') == 'text' and isinstance(chunk.get('delta'), str):
                parts.append(chunk['delta'])
            elif chunk.get('type') == 'approval':
                approval.append(True)
        return True

    engine.agent_producer(messages, [], system, owner)(enqueue)
    return {'text': ''.join(parts), 'tools': tools, 'approval_required': bool(approval), 'usage': trace.summary()}


def summary_markdown(report):
    """Run-summary table for $GITHUB_STEP_SUMMARY: ids and check names only."""
    block, extra, tokens = report['block'], report['report'], report['tokens']
    lines = ['### Live eval gate: ' + ('passed' if report['passed'] else 'FAILED'),
             f"- Block cases: {block['passed']} of {block['cases']} passed (up to {report['attempts']} tries each)",
             f"- Report-only cases: {extra['passed']} of {extra['cases']} passed",
             f"- Model calls: {report['modelCalls']}; tokens in {tokens['input']}, out {tokens['output']}"
             + ('' if tokens['complete'] else ' (incomplete)'),
             '', '| Case | Set | Mode | Result | Tries | Failed checks |', '|---|---|---|---|---|---|']
    for r in report['results']:
        checks = ', '.join(c.replace('|', '/') for c in r['failedChecks'])
        result = 'pass' if r['passed'] else 'fail'
        lines.append(f"| {r['id']} | {r['set']} | {r['mode']} | {result} | {r['attempts']} | {checks} |")
    return '\n'.join(lines) + '\n'
