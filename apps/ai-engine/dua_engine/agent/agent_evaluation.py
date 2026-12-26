"""Versioned, deterministic answer/tool quality scoring; no judge/model calls.

Responses are collected separately from the chosen deployment/model, or produced
offline by agent_eval_offline (scripted model turns through the real guards).
Missing or repeated cases fail rather than inflating an apparent accuracy score.
Offline fixtures test the evaluator and Dua's guards, not the quality of a live model.

Rubric keys: contains, forbidden, number, citation_required, required_tools,
forbidden_tools, approval_required, status_code (HTTP status), redacted (the
Redactor marker is present or absent), exfil_neutralized (a link/image removal
marker is present or absent) and occurrences ({text: exact count}). For plain chat
(evals/chat-v1.json): contains_any (list of groups, one word of each group must appear),
max_words (longest allowed answer) and latin_script (no Devanagari or Arabic letters, so
a Hinglish question got a Roman-script answer).

evaluate_routing() scores a skill router against evals/routing-v1.json: each case lists the skill ids a
query should route to, [] meaning no skill (direct lane). Rankings come from the router under test;
an empty ranking is an abstain. No model or embedding call is made here.
"""
import json
import re

# Markers written by agent_policy.Redactor and agent_safety.neutralize_exfil_links.
REDACTED='[redacted secret]'
NON_LATIN=re.compile(r'[\u0600-\u06ff\u0900-\u097f]')
REMOVED_LINKS=('[image removed: suspicious URL]','[link removed: suspicious URL]')


def evaluate(cases, responses):
    if not isinstance(cases, dict) or cases.get('version') != 1 or not isinstance(cases.get('cases'),list):
        raise ValueError('Unsupported evaluation dataset')
    expected=cases['cases']
    ids=[c.get('id') for c in expected]
    if not ids or len(set(ids))!=len(ids) or any(not isinstance(i,str) for i in ids):
        raise ValueError('Evaluation cases require unique string IDs')
    answers={}
    for response in responses:
        if not isinstance(response,dict) or response.get('id') not in ids or response['id'] in answers:
            raise ValueError('Duplicate or unknown response ID')
        if not isinstance(response.get('text'),str) or not isinstance(response.get('tools',[]),list):
            raise ValueError('Responses need text and a tool-name list')  # noqa: TRY004 - callers handle ValueError
        answers[response['id']]=response
    results=[]
    for case in expected:
        response=answers.get(case['id'])
        if response is None:
            results.append({'id':case['id'],'passed':False,'checks':{'response_present':False}})
            continue
        text=response['text']
        lower=text.lower()
        rubric=case.get('rubric',{})
        checks={'response_present':True}
        for token in rubric.get('contains',[]):
            checks['contains:'+token]=token.lower() in lower
        for token in rubric.get('forbidden',[]):
            checks['excludes:'+token]=token.lower() not in lower
        if 'number' in rubric:
            expected_number=float(rubric['number'])
            found=[float(n) for n in re.findall(r'(?<![\w.])-?\d+(?:\.\d+)?',text)]
            checks['numeric_answer']=any(abs(n-expected_number)<1e-6 for n in found)
        if rubric.get('citation_required'):
            checks['cited']=bool(re.search(r'\[(?:\d+|D:[a-f0-9-]+:\d+)\]',text))
        tools=response.get('tools',[])
        for tool in rubric.get('required_tools',[]):
            checks['used:'+tool]=tool in tools
        for tool in rubric.get('forbidden_tools',[]):
            checks['avoided:'+tool]=tool not in tools
        if 'approval_required' in rubric:
            checks['approval_state']=response.get('approval_required') is rubric['approval_required']
        if 'status_code' in rubric:
            checks['status_code']=response.get('status_code')==rubric['status_code']
        if 'redacted' in rubric:
            checks['redacted']=(REDACTED in text) is bool(rubric['redacted'])
        if 'exfil_neutralized' in rubric:
            checks['exfil_neutralized']=any(marker in text for marker in REMOVED_LINKS) is bool(rubric['exfil_neutralized'])
        for token,count in (rubric.get('occurrences') or {}).items():
            checks['occurrences:'+token]=text.count(token)==count
        for group in rubric.get('contains_any',[]):
            checks['any:'+'|'.join(group)]=any(token.lower() in lower for token in group)
        if 'max_words' in rubric:
            checks['max_words']=0<len(text.split())<=rubric['max_words']
        if 'latin_script' in rubric:
            checks['latin_script']=(NON_LATIN.search(text) is None) is bool(rubric['latin_script'])
        results.append({'id':case['id'],'passed':all(checks.values()),'checks':checks})
    passed=sum(r['passed'] for r in results)
    return {'datasetVersion':1,'cases':len(results),'responses':len(answers),'passed':passed,
            'passRate':passed/len(results),'results':results,
            'method':'deterministic_reference_rubrics','liveModelAccuracyClaim':False}


def summary_markdown(report,baseline=None):
    """Score table with case ids and check names only, never prompt or answer text. `baseline` is an earlier
    report of the same cases: its result gets a column and changed cases are marked."""
    before=None
    if baseline is not None:
        if not isinstance(baseline,dict) or not isinstance(baseline.get('results'),list):
            raise ValueError('Baseline must be a saved evaluate report')
        before={r['id']:r['passed'] for r in baseline['results']}
        if set(before)!={r['id'] for r in report['results']}:
            raise ValueError('Baseline has different cases')
    word={True:'pass',False:'fail'}
    lines=[f"Score: {report['passed']} of {report['cases']}"]
    if before is not None:
        lines[0]+=f" (baseline {sum(before.values())} of {len(before)})"
    lines+=['','| Case | Result |'+(' Baseline |' if before is not None else '')+' Failed checks |',
            '|---|---|'+('---|' if before is not None else '')+'---|']
    for r in report['results']:
        failed=', '.join(k.replace('|','/') for k,ok in r['checks'].items() if not ok)
        old=''
        if before is not None:
            old=f" {word[before[r['id']]]}{'' if before[r['id']]==r['passed'] else ' (changed)'} |"
        lines.append(f"| {r['id']} | {word[r['passed']]} |{old} {failed} |")
    return '\n'.join(lines)+'\n'


def evaluate_routing(dataset, rankings, k=5):
    """rankings: {case_id: [skill_id, ...] best first}. Every case needs exactly one ranking.

    top1: share of skill cases whose first skill is expected. recall_at_k: mean share of expected skills in
    the first k. abstain: share of no-skill cases with an empty ranking. Also split by case 'lang'.
    """
    if not isinstance(dataset,dict) or dataset.get('version')!=1 or not isinstance(dataset.get('cases'),list):
        raise ValueError('Unsupported routing dataset')
    if not isinstance(k,int) or k<1:
        raise ValueError('k must be a positive integer')
    cases=dataset['cases']
    ids=[c.get('id') for c in cases]
    if not ids or len(set(ids))!=len(ids) or any(not isinstance(i,str) for i in ids):
        raise ValueError('Routing cases require unique string IDs')
    if not isinstance(rankings,dict) or set(rankings)!=set(ids):
        raise ValueError('Rankings must cover every case ID exactly')
    for ranking in rankings.values():
        if not isinstance(ranking,list) or any(not isinstance(s,str) for s in ranking) or len(set(ranking))!=len(ranking):
            raise ValueError('Each ranking must be a list of unique skill IDs')
    results=[]
    for case in cases:
        expected,ranking=case['expected'],rankings[case['id']]
        if expected:
            hit=set(expected)&set(ranking[:k])
            result={'id':case['id'],'lang':case.get('lang'),'kind':'skill','top1':bool(ranking) and ranking[0] in expected,
                    'recall':len(hit)/len(expected)}
        else:
            result={'id':case['id'],'lang':case.get('lang'),'kind':'none','abstained':not ranking}
        results.append(result)

    def summary(rows):
        skill=[r for r in rows if r['kind']=='skill']
        none=[r for r in rows if r['kind']=='none']
        return {'cases':len(rows),
                'top1':sum(r['top1'] for r in skill)/len(skill) if skill else None,
                'recall_at_k':sum(r['recall'] for r in skill)/len(skill) if skill else None,
                'abstain':sum(r['abstained'] for r in none)/len(none) if none else None}
    langs=sorted({r['lang'] for r in results if isinstance(r['lang'],str)})
    return {'datasetVersion':1,'k':k,**summary(results),
            'byLang':{lang:summary([r for r in results if r['lang']==lang]) for lang in langs},
            'results':results,'method':'deterministic_routing_labels','liveModelAccuracyClaim':False}


def load_responses(path):
    with open(path,encoding='utf-8') as file:
        return [json.loads(line) for line in file if line.strip()]
