"""Phase 1 skill router, shadow mode only: rank the starter skills for a user message and log the ranking.

Off unless DUA_ENABLE_SKILL_ROUTER_SHADOW is on (kill_switches.skill_router_shadow_enabled) and
ADK_EMBEDDING_MODEL is set: the same Vertex embedding model and VertexEmbeddings class as agent_documents.
Each shadowed turn costs one query embedding call (the card vectors are embedded once per process).

Shadow mode never changes the prompt, the skills the app sent or the answer. The trace row carries skill ids,
rounded cosine scores and the starter ids the app sent: never the message text. Cards are the L1 skill card
(title and summary from dua_agent_prompts.json); custom skills are not ranked yet.

rank_dataset() feeds agent_evaluation.evaluate_routing(). The paid eval is an explicit command (one embedding call
per case plus the cards; needs GOOGLE_CLOUD_PROJECT, Vertex credentials and ADK_EMBEDDING_MODEL):
    python -m dua_engine.agent.skill_router --output routing-report.json [--cases evals/routing-v1.json]
"""
import hashlib
import math
import os
import threading
import time

from dua_engine.agent.dua_agent_skills import SKILLS

TOP_K = 5
MAX_QUERY_CHARS = 2000  # bounds the cost of one shadow embedding call
_cache = {}
_cache_lock = threading.Lock()


def enabled():
    import kill_switches
    return kill_switches.skill_router_shadow_enabled() and bool(os.environ.get('ADK_EMBEDDING_MODEL', '').strip())


def cards(skills=None):
    """[(skill_id, card text)] in catalogue order: the L1 card is 'Title: summary'."""
    skills = SKILLS if skills is None else skills
    return [(skill_id, f"{item['title']}: {item['summary']}") for skill_id, item in skills.items()]


def _cosine(a, b):
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    if not na or not nb or len(a) != len(b):
        return 0.0
    return sum(x * y for x, y in zip(a, b)) / (na * nb)


def _card_vectors(embed, pairs):
    """Card vectors, cached per process by the embedder's space (model and dimensions) and the card text."""
    space = getattr(embed, 'space', None)
    digest = hashlib.sha256('\n'.join(f'{i}\t{t}' for i, t in pairs).encode('utf-8')).hexdigest()
    key = (space, digest)
    if space:
        with _cache_lock:
            if key in _cache:
                return _cache[key]
    vectors = embed([text for _, text in pairs], query=False)
    if len(vectors) != len(pairs):
        raise ValueError('Embedding count does not match the skill cards')
    if space:
        with _cache_lock:
            _cache[key] = vectors
    return vectors


def rank(embed, text, skills=None):
    """[(skill_id, score)] best first, ties by id. embed(texts, query=bool) -> one vector per text."""
    pairs = cards(skills)
    if not pairs:
        return []
    vectors = _card_vectors(embed, pairs)
    query = embed([text[:MAX_QUERY_CHARS]], query=True)
    if len(query) != 1:
        raise ValueError('Embedding count does not match the query')
    scored = [(skill_id, _cosine(query[0], vector)) for (skill_id, _), vector in zip(pairs, vectors)]
    return sorted(scored, key=lambda pair: (-pair[1], pair[0]))


def rank_dataset(embed, dataset, min_score=None, skills=None, k=TOP_K):
    """{case_id: [skill_id, ...]} for agent_evaluation.evaluate_routing. Scores below min_score are dropped,
    so a query with no card above it abstains (the direct lane)."""
    out = {}
    for case in dataset['cases']:
        ranked = rank(embed, case['query'], skills)[:k]
        out[case['id']] = [skill_id for skill_id, score in ranked if min_score is None or score >= min_score]
    return out


THRESHOLDS = (0.50, 0.55, 0.56, 0.57, 0.575, 0.58, 0.59, 0.60, 0.62, 0.65)


def routing_report(embed, dataset, thresholds=THRESHOLDS, skills=None):
    """Rank every case once, then score evaluate_routing with no threshold and with each min_score."""
    from dua_engine.agent import agent_evaluation
    scored = {case['id']: rank(embed, case['query'], skills) for case in dataset['cases']}
    sweep = []
    for threshold in (None, *thresholds):
        rankings = {case_id: [skill_id for skill_id, score in ranked[:TOP_K] if threshold is None or score >= threshold]
                    for case_id, ranked in scored.items()}
        report = agent_evaluation.evaluate_routing(dataset, rankings)
        sweep.append({'min_score': threshold, **{k: report[k] for k in ('top1', 'recall_at_k', 'abstain', 'byLang')}})
    return {'model': getattr(embed, 'model', None), 'dimensions': getattr(embed, 'dimensions', None),
            'cases': len(dataset['cases']), 'sweep': sweep,
            'scores': {case_id: [[skill_id, round(score, 4)] for skill_id, score in ranked]
                       for case_id, ranked in scored.items()}}


def shadow(trace, text, requested, embed_factory):
    """Rank on a daemon thread and emit one 'skill_router.shadow' row; returns the thread, or None when off.

    embed_factory is called on that thread, so a missing client or model only produces an error row."""
    if trace is None or not isinstance(text, str) or not text.strip() or not enabled():
        return None
    sent = [skill_id for skill_id in (requested if isinstance(requested, list) else [])
            if isinstance(skill_id, str) and skill_id in SKILLS]

    def work():
        started = time.monotonic()
        try:
            ranked = rank(embed_factory(), text)[:TOP_K]
        except Exception:  # noqa: BLE001  # shadow mode must never affect the answer; the row says it failed, not why
            trace.emit('skill_router.shadow', status='error',
                       duration_ms=round((time.monotonic() - started) * 1000))
            return
        trace.emit('skill_router.shadow', status='ok', duration_ms=round((time.monotonic() - started) * 1000),
                   ranked_skills=[skill_id for skill_id, _ in ranked],
                   skill_scores=[round(score, 4) for _, score in ranked],
                   requested_skills=sent)

    thread = threading.Thread(target=work, name='skill-router-shadow', daemon=True)
    thread.start()
    return thread


def main(argv=None):
    import argparse
    import json
    from pathlib import Path
    parser = argparse.ArgumentParser(description='Paid routing eval: embeds every case (provider charges apply).')
    default_cases = Path(__file__).resolve().parents[2] / 'evals' / 'routing-v1.json'
    parser.add_argument('--cases', type=Path, default=default_cases)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(argv)
    project = os.environ.get('GOOGLE_CLOUD_PROJECT', '').strip()
    if not project:
        parser.error('Set GOOGLE_CLOUD_PROJECT (and ADK_EMBEDDING_MODEL) first')
    from google import genai  # pyright: ignore[reportAttributeAccessIssue]

    from dua_engine.agent import agent_documents
    client = genai.Client(vertexai=True, project=project, location=os.environ.get('VERTEX_LOCATION', 'global'))
    dataset = json.loads(args.cases.read_text(encoding='utf-8'))
    report = routing_report(agent_documents.VertexEmbeddings(client), dataset)
    args.output.write_text(json.dumps(report, indent=1), encoding='utf-8')
    for row in report['sweep']:
        print(json.dumps({k: row[k] for k in ('min_score', 'top1', 'abstain')}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
