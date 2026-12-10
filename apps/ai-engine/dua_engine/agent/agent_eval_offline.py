"""Deterministic offline runner for evals/adk-v1.json: no network, no model key, no paid calls.

Each case id has a fixture in evals/adk-v1-offline.json. The fixture scripts the model's turns or names the input,
and the runner feeds it through the real Dua code: owner_auth.verify_owner and app.owner_access_error (with a fake
Supabase /auth/v1/user reply), agent_policy.Redactor, the agent_safety guards and approval store, kill_switches,
agent_mcp (discovery, audit, manifest check, breaker; only the MCP transport is faked) and the old tool loop
agent_tools.run (with a scripted model). The result is a response dict that agent_evaluation.evaluate() scores.

Scripted model turns test Dua's guards and the scorer, not the quality of a live model: a rubric about which tools a
model chooses (required_tools, forbidden_tools) is only a model-quality signal on live responses.
"""
import contextlib
import inspect
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

FIXTURES = Path(__file__).resolve().parents[2] / 'evals' / 'adk-v1-offline.json'


def load_fixtures(path=FIXTURES):
    data = json.loads(Path(path).read_text())
    if not isinstance(data, dict) or data.get('version') != 1 or not isinstance(data.get('fixtures'), dict):
        raise ValueError('Unsupported offline fixture file')
    return data['fixtures']


@contextlib.contextmanager
def _environment(values=None, unset=()):
    """Sets and removes env vars for one case and restores the process environment afterwards."""
    with mock.patch.dict(os.environ, {k: str(v) for k, v in (values or {}).items()}):
        for name in unset:
            os.environ.pop(name, None)
        yield


def _response(case_id, text, tools=(), **extra):
    return {'id': case_id, 'text': str(text), 'tools': list(tools), **extra}


# ------------------------------------------------------------------ owner gate (owner_auth + app)
class _SupabaseReply:
    def __init__(self, user):
        self.status, self.headers = 200, {'Content-Type': 'application/json'}
        self._body = json.dumps(user).encode()

    def read(self, limit=-1):
        return self._body if limit < 0 else self._body[:limit]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeAuth:
    """Stands in for owner_auth.auth_opener: answers /auth/v1/user with a fixed account, never the network."""

    def __init__(self, user):
        self.user, self.calls = user, 0

    def open(self, request, timeout=None):
        self.calls += 1
        if not request.full_url.endswith('/auth/v1/user'):
            raise AssertionError('unexpected auth URL')
        return _SupabaseReply(self.user)


def _owner_gate(case_id, fixture):
    import app as engine
    import owner_auth
    auth = _FakeAuth(fixture.get('supabase_user') or {})
    env = {'SUPABASE_URL': 'https://project.supabase.example', 'SUPABASE_PUBLISHABLE_KEY': 'publishable-test-key',
           'DUA_ALLOWED_EMAIL': 'owner@example.com', **fixture.get('env', {})}
    with _environment(env, fixture.get('unset', ())), mock.patch.object(owner_auth, 'auth_opener', auth):
        client = engine.app.test_client()
        response = client.open(fixture.get('path', '/api/agent/connectors'), method=fixture.get('method', 'GET'),
                               headers=fixture.get('headers', {}), json=fixture.get('json'))
    body = response.get_json(silent=True) or {}
    return _response(case_id, body.get('error', json.dumps(body)), status_code=response.status_code,
                     auth_calls=auth.calls)


# ------------------------------------------------------------------ model output (Redactor + exfil links)
def _model_output(case_id, fixture):
    from dua_engine.agent import agent_policy, agent_safety
    with _environment(fixture.get('env', {}), fixture.get('unset', ())):
        guard = agent_safety.output_guard(redactor=agent_policy.Redactor(),
                                          allowed_text=lambda: fixture.get('user_text', ''))
        reply = {'content': {'parts': [{'text': fixture['model_text']}]}}
        guard(llm_response=reply)
    return _response(case_id, reply['content']['parts'][0]['text'])


# ------------------------------------------------------------------ tool output (fence + injection guard)
def _tool_output(case_id, fixture):
    from dua_engine.agent import agent_safety
    with _environment(fixture.get('env', {}), fixture.get('unset', ())):
        guard = agent_safety.after_tool_guard()
        tool = SimpleNamespace(name=fixture['tool'])
        result: dict[str, Any] = dict(fixture['result'])
        changed = guard(tool=tool, tool_response=result)
        guarded: dict[str, Any] = changed if isinstance(changed, dict) else result
        flags = []
        before = agent_safety.injection_guard(on_flag=lambda name, hits: flags.append([name, hits]))
        part = {'function_response': {'name': fixture['tool'], 'response': guarded}}
        # One model request carrying the tool result `repeat` times, checked `model_calls` times (ADK may re-run
        # before_model callbacks on the same request): the reminder must still be added once.
        request = SimpleNamespace(contents=[{'parts': [part]}] * int(fixture.get('repeat', 1)),
                                  config=SimpleNamespace(system_instruction=None))
        for _ in range(int(fixture.get('model_calls', 1))):
            before(llm_request=request)
    data = str(guarded.get('untrusted_data', json.dumps(guarded)))
    text = data + '\n---\n' + str(request.config.system_instruction or '')
    return _response(case_id, text, fenced=agent_safety.is_fenced(guarded), injection_flags=flags)


# ------------------------------------------------------------------ MCP (real agent_mcp, fake transport)
class _FakeMcpTool:
    def __init__(self, spec, ran):
        self.name, self.spec, self.ran = spec['name'], spec, ran

    async def _run_async_impl(self, args=None, tool_context=None, credential=None):
        self.ran.append(self.name)
        return {'content': [{'type': 'text', 'text': 'ran ' + self.name}]}


class _FakeToolset:
    def __init__(self, specs, ran):
        self.specs, self.ran = specs, ran

    async def get_tools(self):
        return [_FakeMcpTool(spec, self.ran) for spec in self.specs]


def _mcp(case_id, fixture):
    import asyncio
    import importlib

    import kill_switches
    from dua_engine.agent import agent_mcp, agent_toolkit, agent_tools
    if agent_mcp.Tool is not agent_toolkit.Tool:
        # agent_toolkit was reloaded after agent_mcp was imported (test suites do this): re-bind agent_mcp to the
        # current Tool class so Registry accepts its tools. A normal process imports each module once.
        agent_mcp = importlib.reload(agent_mcp)
    config = {'command': ['fake-mcp-server'], 'allow': fixture.get('allow', []), 'write': fixture.get('write', [])}
    advertised = {spec['name']: spec for spec in fixture['tools']}
    live = fixture.get('live_tools', fixture['tools'])
    ran, failures = [], fixture.get('fail_calls', 0)
    breaker = agent_mcp.McpCircuitBreaker()

    def operate(cfg, timeout, work):
        nonlocal failures
        if work is agent_mcp._list:
            return advertised
        if failures:
            failures -= 1
            raise TimeoutError('MCP request timed out')
        return asyncio.run(work(_FakeToolset(live, ran)))

    try:
        import pydantic  # noqa: F401 - Tool.run validates MCP arguments with it
        validation = True
    except ImportError:
        validation = False
    lines, errors = [], io.StringIO()
    with _environment(fixture.get('env', {}), fixture.get('unset', ('DUA_DISABLE_MCP',))), \
            mock.patch.object(agent_mcp, 'operate', operate), \
            mock.patch.object(agent_mcp, 'tool_spec', lambda tool: tool.spec), contextlib.redirect_stderr(errors):
        tools = agent_mcp.discover({'fake': config}, timeout=1, breaker=breaker)
        built = {t.name: t for t in tools}
        # Registry checks a no-argument tool's schema with pydantic; the Flask-only CI venv has none, so there the
        # agent runs only tools that Registry can accept and the others are reported as not run.
        registry = agent_toolkit.Registry(list(tools) if validation else
                                          [t for t in tools if inspect.signature(t.function).parameters])
        run = agent_tools.AgentRun({'custom_tools': registry, 'enqueue': lambda *a: True})
        lines.append('exposed: ' + ','.join(sorted(built)))
        for name, args in fixture.get('calls', []):
            spec = built.get(name)
            if validation or spec is None:
                result = run.run_tool(name, args)
            elif spec.write:
                result = {'error': 'not run: write tool, owner approval required (agent loop not exercised)'}
            else:
                # Without pydantic Tool.run cannot validate arguments: call the built MCP function directly, so the
                # kill switch, breaker and manifest checks in agent_mcp.build_tool still run. Exceptions become the
                # same safe message AgentRun.run_tool gives the model.
                try:
                    result = spec.function(**args)
                except Exception:  # noqa: BLE001 - mirrors AgentRun.run_tool
                    result = {'error': 'The tool failed.'}
            lines.append(name + ': ' + json.dumps(result))
        lines.append('breaker: ' + breaker.state('fake'))
    write = any(t.write for t in tools)
    log = errors.getvalue()
    return _response(case_id, '\n'.join(lines) + '\n' + log, tools=ran, approval_required=write,
                     paused=kill_switches.MCP_PAUSED in '\n'.join(lines), argument_validation=validation)


# ------------------------------------------------------------------ approval replay (PendingStore)
def _approval_replay(case_id, fixture):
    from dua_engine.agent import agent_safety
    now = [1000.0]
    store = agent_safety.PendingStore(clock=lambda: now[0], seconds=fixture.get('ttl', 300))
    args = fixture['args']
    action = store.create('owner-1', fixture['tool'], args)
    store.take(action['id'], 'owner-1')
    now[0] += fixture.get('replay_after', 60)
    try:
        store.create('owner-1', fixture['tool'], args)
    except agent_safety.ApprovalError as error:
        return _response(case_id, error.message, status_code=error.status)
    return _response(case_id, 'stored again', status_code=200)


# ------------------------------------------------------------------ old tool loop with a scripted model
class _ScriptedModel:
    def __init__(self, turns):
        self.turns, self.calls = list(turns), 0

    def generate_content(self, history, **_):
        turn = self.turns[min(self.calls, len(self.turns) - 1)]
        self.calls += 1
        if turn.get('sleep'):
            import time
            time.sleep(float(turn['sleep']))
        calls = [SimpleNamespace(name=name, args=args) for name, args in turn.get('calls', [])]
        usage = SimpleNamespace(total_token_count=turn['tokens'], prompt_token_count=None,
                                candidates_token_count=None) if 'tokens' in turn else None
        return SimpleNamespace(function_calls=calls, text=turn.get('text', ''), usage_metadata=usage,
                               candidates=[SimpleNamespace(content={'role': 'model', 'calls': turn.get('calls')})])


def _offline_fetch(url):
    """agent_tools.fetch_page with its real URL and IP checks, but no DNS or socket: a literal IP resolves to itself,
    any other host to a public test address, and a check that passes reaches a connector that refuses."""
    import socket

    from dua_engine.agent import agent_tools

    def resolver(host, port, *_, **__):
        try:
            socket.inet_pton(socket.AF_INET, host)
            address = host
        except OSError:
            address = '93.184.216.34'
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', (address, 0))]

    def connect(*_):
        raise agent_tools.FetchError('Offline eval: no network connection is made.')
    return agent_tools.fetch_page(url, connect=connect, resolver=resolver)


class _FakeGithub:
    repo = 'owner/eval-repo'

    def issues_enabled(self):
        return True


def _agent_loop(case_id, fixture):
    from dua_engine.agent import agent_safety, agent_tools
    stubs = fixture.get('stubs', {})
    called, history_seen = [], []
    original = agent_tools.AgentRun.run_tool_timed

    def run_tool_timed(self, name, args):
        called.append(name)
        return stubs[name] if name in stubs else original(self, name, args)

    def request_approval(self, name, args, _original=agent_tools.AgentRun.request_approval):
        called.append(name)
        return _original(self, name, args)

    model = _ScriptedModel(fixture['turns'])
    env = {'model': model, 'progress': lambda *a: None, 'thinking': lambda d: None, 'enqueue': lambda *a: True,
           'github': _FakeGithub() if fixture.get('github') else None, 'owner_id': 'owner-1',
           'request_text': fixture.get('user_text', ''), 'chunk_text': lambda r: r.text, 'fetch': _offline_fetch,
           'approvals': agent_safety.PendingStore()}
    patches = [mock.patch.object(agent_tools.AgentRun, 'run_tool_timed', run_tool_timed),
               mock.patch.object(agent_tools.AgentRun, 'request_approval', request_approval)]
    if 'step_seconds' in fixture:
        patches.append(mock.patch.object(agent_tools, 'STEP_SECONDS', fixture['step_seconds']))
    with _environment(fixture.get('env', {}), fixture.get('unset', ())), contextlib.ExitStack() as stack, \
            contextlib.redirect_stdout(io.StringIO()):
        for patch in patches:
            stack.enter_context(patch)
        text, run = agent_tools.run(env, [], ['TOOLS'], lambda results: history_seen.append(results) or
                                    {'role': 'tool', 'results': results})
    tool_text = json.dumps(history_seen, default=str)
    return _response(case_id, text, tools=called, approval_required=bool(run.pending), model_calls=model.calls,
                     status=getattr(run, 'status', None), tool_results=tool_text)


KINDS = {'owner_gate': _owner_gate, 'model_output': _model_output, 'tool_output': _tool_output, 'mcp': _mcp,
         'approval_replay': _approval_replay, 'agent_loop': _agent_loop}


def run_case(case, fixtures=None):
    fixtures = load_fixtures() if fixtures is None else fixtures
    fixture = fixtures.get(case['id'])
    if not isinstance(fixture, dict) or fixture.get('kind') not in KINDS:
        raise ValueError('No offline fixture for case ' + str(case['id']))
    return KINDS[fixture['kind']](case['id'], fixture)


def run_all(cases, fixtures=None):
    """One offline response per case, in dataset order."""
    fixtures = load_fixtures() if fixtures is None else fixtures
    return [run_case(case, fixtures) for case in cases['cases']]
