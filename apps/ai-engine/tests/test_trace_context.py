# pyright: reportAttributeAccessIssue=false, reportOptionalMemberAccess=false, reportOptionalSubscript=false, reportArgumentType=false
"""Step 5 observability: W3C trace context into Trace rows, span-attribute redaction and tail sampling.
Runs offline. The OpenTelemetry SDK cases skip where opentelemetry-sdk is not installed (the Flask-only CI venv)."""
import json
import os
import sys
import uuid
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.agent import agent_observability as obs
from dua_engine.agent.agent_policy import Redactor

TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736'
PARENT = '00f067aa0ba902b7'
VALID = f'00-{TRACE_ID}-{PARENT}-01'
FAKE_SK = 'sk-' + 'abcdefghijklmnop1234'  # fake key built at runtime, so secret scanners see no literal


@pytest.fixture(autouse=True)
def tracing_env(monkeypatch):
    for name in ('DUA_OTEL_ENABLED', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_SAMPLE_RATE', 'OTEL_HIGH_TOKEN_THRESHOLD'):
        monkeypatch.delenv(name, raising=False)


# ------------------------------------------------------------------ traceparent parsing into Trace
def test_parse_traceparent_accepts_only_valid_w3c_headers():
    assert obs.parse_traceparent(VALID) == {'trace_id': TRACE_ID, 'parent_span_id': PARENT, 'trace_flags': '01',
                                            'sampled': True}
    assert obs.parse_traceparent(f' 00-{TRACE_ID}-{PARENT}-00 ')['sampled'] is False
    for bad in (None, '', 'garbage', VALID.upper(), f'01-{TRACE_ID}-{PARENT}-01', f'00-{"0" * 32}-{PARENT}-01',
                f'00-{TRACE_ID}-{"0" * 16}-01', f'00-{TRACE_ID[:-1]}-{PARENT}-01', VALID + '-extra', ['x']):
        assert obs.parse_traceparent(bad) is None, bad


def test_tracestate_is_kept_only_when_valid_and_beside_a_valid_traceparent():
    headers = {'traceparent': VALID, 'tracestate': 'dua=abc, vendor@x=1'}
    assert obs.trace_context_from_headers(headers) == {'trace_id': TRACE_ID, 'parent_span_id': PARENT,
                                                       'trace_flags': '01', 'tracestate': 'dua=abc,vendor@x=1'}
    assert obs.trace_context_from_headers({'tracestate': 'dua=abc'}) == {}
    assert obs.trace_context_from_headers({'traceparent': 'bad', 'tracestate': 'dua=abc'}) == {}
    assert 'tracestate' not in obs.trace_context_from_headers({'traceparent': VALID, 'tracestate': 'a=1,a=2'})
    assert 'tracestate' not in obs.trace_context_from_headers({'traceparent': VALID, 'tracestate': 'x' * 513})
    many = ','.join(f'k{i}=v' for i in range(33))
    assert 'tracestate' not in obs.trace_context_from_headers({'traceparent': VALID, 'tracestate': many})
    assert obs.trace_context_from_headers(None) == {}


def test_every_trace_row_carries_trace_id_and_the_start_row_the_parent_span():
    rows = []
    trace = obs.Trace(sink=rows.append, **obs.trace_context_from_headers({'traceparent': VALID, 'tracestate': 'dua=1'}))
    trace.emit('tool.end', tool='web', status='ok')
    assert [r['trace_id'] for r in rows] == [TRACE_ID, TRACE_ID]
    assert rows[0]['action'] == 'request.start' and rows[0]['parent_span_id'] == PARENT
    assert 'parent_span_id' not in rows[1] and rows[1]['request_id'] == trace.id
    child = obs.parse_traceparent(trace.traceparent())
    assert child['trace_id'] == TRACE_ID and child['parent_span_id'] == trace.span_id != PARENT
    assert trace.carrier() == {'traceparent': trace.traceparent(), 'tracestate': 'dua=1'}


def test_trace_without_or_with_a_bad_context_mints_a_fresh_trace_id():
    rows = []
    for kwargs in ({}, {'trace_id': 'nothex', 'parent_span_id': PARENT}, {'trace_id': '0' * 32}):
        rows.clear()
        trace = obs.Trace(sink=rows.append, **kwargs)
        assert len(trace.trace_id) == 32 and trace.trace_id != '0' * 32
        assert trace.parent_span_id is None and 'parent_span_id' not in rows[0]
        assert rows[0]['trace_id'] == trace.trace_id
        assert 'tracestate' not in trace.carrier()


def test_incoming_trace_context_reads_the_request_headers():
    with engine.app.test_request_context(headers={'traceparent': VALID, 'tracestate': 'dua=1'}):
        assert engine.incoming_trace_context()['trace_id'] == TRACE_ID
    with engine.app.test_request_context(headers={'traceparent': 'bad'}):
        assert engine.incoming_trace_context() == {}
    assert engine.incoming_trace_context() == {}  # no request: no context, no error


def test_chat_route_hands_the_incoming_trace_context_to_the_agent(monkeypatch):
    seen = {}

    def producer(messages, attachments, system, owner, cancelled=None):
        seen.update(owner)
        return lambda enqueue: enqueue('done')

    monkeypatch.delenv('DUA_APP_TOKEN', raising=False)
    monkeypatch.setattr(engine, 'verify_owner', lambda authorization: 'verified-owner')
    monkeypatch.setattr(engine, 'agent_producer', producer)
    monkeypatch.setattr(engine, 'make_part', lambda text=None, data=None, mime_type=None: ('text', text))
    monkeypatch.setattr(engine, 'make_content', lambda role, parts: {'role': role, 'parts': parts})
    body = {'model': 'Dua', 'messages': [{'role': 'user', 'text': 'hi'}], 'stream': True, 'mode': 'agent'}
    response = engine.app.test_client().post('/api/chat', json=body, headers={'traceparent': VALID})
    response.get_data()
    assert seen['trace_context'] == {'trace_id': TRACE_ID, 'parent_span_id': PARENT, 'trace_flags': '01'}


def test_agent_producer_logs_rows_with_the_request_trace_id(monkeypatch, capsys):
    usage = SimpleNamespace(prompt_token_count=3, candidates_token_count=2, cached_content_token_count=0,
                            thoughts_token_count=0, total_token_count=5)

    class ReplyModel:
        def generate_content(self, contents, stream=False, generation_config=None, tools=None):
            chunk = SimpleNamespace(text='Hi.', candidates=[], usage_metadata=usage)
            return iter([chunk]) if stream else SimpleNamespace(text='{}', usage_metadata=usage)

    monkeypatch.setattr(engine, 'get_model', lambda system=engine.SYSTEM_PROMPT: ReplyModel())
    monkeypatch.setattr(engine, 'make_part', lambda text=None, data=None, mime_type=None: ('text', text))
    monkeypatch.setattr(engine, 'make_content', lambda role, parts: {'role': role, 'parts': parts})
    monkeypatch.setattr(engine, 'route_agent', lambda *a, **k: 'chat')
    from dua_engine.agent import agent_notes
    monkeypatch.setattr(agent_notes, 'for_owner', lambda owner: None)
    owner = {'id': 'owner-1', 'agent_mode': 'auto',
             'trace_context': obs.trace_context_from_headers({'traceparent': VALID})}
    produce = engine._agent_producer([{'role': 'user', 'text': 'hi'}], [], 'sys', owner, observe=True)
    produce(lambda kind, chunk=None: True)
    rows = [json.loads(line) for line in capsys.readouterr().out.splitlines() if '"dua-adk"' in line]
    assert rows and all(row['trace_id'] == TRACE_ID for row in rows)
    assert rows[0]['action'] == 'request.start' and rows[0]['parent_span_id'] == PARENT


# ------------------------------------------------------------------ tracing switch and MCP carrier
def test_tracing_is_off_unless_enabled_and_the_kill_switch_wins():
    assert obs.tracing_enabled({}) is False
    assert obs.tracing_enabled({'DUA_OTEL_ENABLED': '1'}) is True
    assert obs.tracing_enabled({'OTEL_EXPORTER_OTLP_ENDPOINT': 'https://otel.example.test'}) is True
    assert obs.tracing_enabled({'OTEL_EXPORTER_OTLP_ENDPOINT': '  '}) is False
    assert obs.tracing_enabled({'DUA_OTEL_ENABLED': '0', 'OTEL_EXPORTER_OTLP_ENDPOINT': 'https://x.test'}) is False


def test_mcp_carrier_is_empty_when_tracing_is_off_or_no_trace_is_active():
    trace = obs.Trace(sink=lambda row: None, trace_id=TRACE_ID, parent_span_id=PARENT)
    with obs.active_trace(trace):
        assert obs.mcp_trace_carrier(env={}) == {}
        assert obs.mcp_trace_carrier(env={'DUA_OTEL_ENABLED': '1'}) == {'traceparent': trace.traceparent()}
    assert obs.current_trace() is None
    assert obs.mcp_trace_carrier(env={'DUA_OTEL_ENABLED': '1'}) == {}


def test_run_tool_makes_the_request_trace_active_for_custom_and_mcp_tools():
    from dua_engine.agent import agent_tools
    trace = obs.Trace(sink=lambda row: None)
    seen = []
    spec = SimpleNamespace(write=False, limit=None, run=lambda args: seen.append(obs.current_trace()) or {'result': 'ok'})
    registry = SimpleNamespace(tools={'mcp_x_echo': spec})
    run = agent_tools.AgentRun({'custom_tools': registry, 'trace': trace})
    assert run.run_tool('mcp_x_echo', {}) == {'result': 'ok'}
    assert seen == [trace] and obs.current_trace() is None


def test_configure_tracing_is_a_no_op_offline(monkeypatch):
    logs = []
    assert obs.configure_tracing(env={}, log=logs.append) is None and logs == []
    monkeypatch.setitem(sys.modules, 'opentelemetry', None)  # SDK missing: on, but nothing exported
    assert obs.configure_tracing(env={'DUA_OTEL_ENABLED': '1'}, log=logs.append) is None
    assert logs and 'not installed' in logs[0]


# ------------------------------------------------------------------ span-attribute redaction
def test_redact_span_attributes_scrubs_gen_ai_and_every_string_attribute(monkeypatch):
    monkeypatch.setenv('GITHUB_TOKEN', 'envsecretvalue-123456')
    attrs = {
        'gen_ai.request.parameters': {'api_key': FAKE_SK, 'temperature': 0.2},
        'gen_ai.response.completion': 'Your token is ghp_abcdefghijklmnopqrstuvwxyz and envsecretvalue-123456.',
        'gen_ai.request.model': 'gemini-test',
        'gen_ai.usage.input_tokens': 120,
        'http.request.header.authorization': ['Bearer abc'],
        'tool.note': 'called with Authorization: Bearer abcdefghijklmnopqrstuvwx',
        'tool.args': ['plain', 'AIzaSyA1234567890abcdefghij'],
        'ok': True,
    }
    original = json.dumps(attrs, sort_keys=True)
    clean = obs.redact_span_attributes(attrs)
    assert json.dumps(attrs, sort_keys=True) == original  # input untouched
    text = json.dumps(clean)
    for secret in (FAKE_SK, 'ghp_abcdefghijklmnopqrstuvwxyz', 'envsecretvalue-123456',
                   'abcdefghijklmnopqrstuvwx', 'AIzaSyA1234567890abcdefghij'):
        assert secret not in text
    assert isinstance(clean['gen_ai.request.parameters'], str) and '"temperature": 0.2' in clean['gen_ai.request.parameters']
    assert clean['http.request.header.authorization'] == '[redacted secret]'
    assert clean['tool.note'] == 'called with Authorization: Bearer [redacted secret]'
    assert clean['tool.args'][0] == 'plain'
    assert clean['gen_ai.request.model'] == 'gemini-test' and clean['gen_ai.usage.input_tokens'] == 120
    assert clean['ok'] is True
    assert obs.redact_span_attributes(None) == {}


def test_redact_span_attributes_uses_a_given_redactor_and_keeps_token_counts():
    redactor = Redactor(secrets=['custom-secret-value'])
    clean = obs.redact_span_attributes({'gen_ai.response.completion': 'x custom-secret-value y',
                                        'gen_ai.usage.output_tokens': 9, 'note': 'token count is fine'}, redactor)
    assert clean == {'gen_ai.response.completion': 'x [redacted secret] y', 'gen_ai.usage.output_tokens': 9,
                     'note': 'token count is fine'}


# ------------------------------------------------------------------ tail sampling
def test_tail_sampling_always_keeps_error_slow_and_high_token_traces():
    tid = uuid.uuid4().hex
    assert obs.keep_trace(tid, error=True, rate=0)
    assert obs.keep_trace(tid, status='ERROR', rate=0)
    assert obs.keep_trace(tid, status=SimpleNamespace(name='ERROR'), rate=0)
    assert obs.keep_trace(tid, duration_ms=5000, rate=0)
    assert obs.keep_trace(tid, tokens=100_000, rate=0)
    assert obs.keep_trace(tid, tokens=50, token_threshold=50, rate=0)
    assert not obs.keep_trace(tid, status='ok', duration_ms=4999, tokens=99_999, rate=0)
    assert obs.keep_trace(tid, status='unset', rate=1)


def test_healthy_traces_are_sampled_deterministically_at_the_configured_rate():
    ids = [uuid.UUID(int=i * 0x9E3779B97F4A7C15 % 2**128).hex for i in range(1, 20001)]
    kept = sum(obs.keep_trace(t, rate=0.10) for t in ids)
    assert 1800 <= kept <= 2200
    assert [obs.keep_trace(t, rate=0.10) for t in ids[:200]] == [obs.keep_trace(t, rate=0.10) for t in ids[:200]]
    assert obs.sampled_by_ratio(int(ids[0], 16), 0.5) == obs.sampled_by_ratio(ids[0], 0.5)
    assert not obs.sampled_by_ratio('nothex', 0.5)


def test_sample_rate_and_token_threshold_come_from_env_with_safe_defaults():
    assert obs.sample_rate({}) == 0.10
    assert obs.sample_rate({'OTEL_SAMPLE_RATE': '0.25'}) == 0.25
    assert obs.sample_rate({'OTEL_SAMPLE_RATE': '7'}) == 1.0
    assert obs.sample_rate({'OTEL_SAMPLE_RATE': '-1'}) == 0.0
    assert obs.sample_rate({'OTEL_SAMPLE_RATE': 'nan'}) == 0.10
    assert obs.sample_rate({'OTEL_SAMPLE_RATE': 'lots'}) == 0.10
    assert obs.high_token_threshold({}) == 100_000
    assert obs.high_token_threshold({'OTEL_HIGH_TOKEN_THRESHOLD': '500'}) == 500
    assert obs.high_token_threshold({'OTEL_HIGH_TOKEN_THRESHOLD': '0'}) == 100_000


# ------------------------------------------------------------------ OpenTelemetry SDK pipeline (optional)
@pytest.fixture
def otel_pipeline():
    pytest.importorskip('opentelemetry.sdk')
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    memory = InMemorySpanExporter()
    sampler = obs.TailSamplingSpanExporter(memory, rate=0, token_threshold=1000)
    provider = TracerProvider()
    provider.add_span_processor(obs.RedactingSpanProcessor(SimpleSpanProcessor(sampler),
                                                           Redactor(secrets=['pipeline-secret-1'])))
    return provider.get_tracer('dua-test'), memory


def test_otel_pipeline_drops_healthy_traces_and_keeps_redacted_error_traces(otel_pipeline):
    from opentelemetry.trace import Status, StatusCode
    tracer, memory = otel_pipeline
    with tracer.start_as_current_span('healthy'), tracer.start_as_current_span('child'):
        pass
    assert memory.get_finished_spans() == ()
    with tracer.start_as_current_span('chat') as root:
        with tracer.start_as_current_span('model') as span:
            span.set_attribute('gen_ai.response.completion', 'leak pipeline-secret-1 here')
            span.set_attribute('gen_ai.request.parameters', json.dumps({'key': FAKE_SK}))
        root.set_status(Status(StatusCode.ERROR, 'failed with pipeline-secret-1'))
    spans = {s.name: s for s in memory.get_finished_spans()}
    assert set(spans) == {'chat', 'model'}  # the whole trace, child included
    assert spans['model'].attributes['gen_ai.response.completion'] == 'leak [redacted secret] here'
    assert FAKE_SK not in spans['model'].attributes['gen_ai.request.parameters']
    assert spans['chat'].status.description == 'failed with [redacted secret]'


def test_otel_pipeline_keeps_slow_high_token_and_exception_traces(otel_pipeline):
    tracer, memory = otel_pipeline
    span = tracer.start_span('slow', start_time=1_000_000_000)
    span.end(end_time=6_000_000_000)  # 5000 ms
    with tracer.start_as_current_span('tokens') as span:
        span.set_attribute('gen_ai.usage.input_tokens', 800)
        span.set_attribute('gen_ai.usage.output_tokens', 300)
    with tracer.start_as_current_span('exception') as span:
        span.add_event('exception', {'exception.message': 'boom pipeline-secret-1'})
    spans = {s.name: s for s in memory.get_finished_spans()}
    assert set(spans) == {'slow', 'tokens', 'exception'}
    assert spans['exception'].events[0].attributes['exception.message'] == 'boom [redacted secret]'


def test_otel_pipeline_flushes_pending_spans_on_shutdown(otel_pipeline):
    pytest.importorskip('opentelemetry.sdk')
    from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
    memory = InMemorySpanExporter()
    sampler = obs.TailSamplingSpanExporter(memory, rate=1)
    tracer, _ = otel_pipeline
    root = tracer.start_span('root')
    from opentelemetry import trace as otel_trace
    child = tracer.start_span('child', context=otel_trace.set_span_in_context(root))
    child.end()
    sampler.export([child])  # its root has not ended yet: held, not exported
    assert memory.get_finished_spans() == ()
    sampler.force_flush()
    assert [s.name for s in memory.get_finished_spans()] == ['child']
    root.end()
