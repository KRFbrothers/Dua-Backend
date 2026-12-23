"""Request-scoped, content-free action traces and provider-reported usage.

No prompts, tool arguments, bearer tokens or thought text are written here.
Prices are operator-supplied USD/million-token estimates, never billed amounts.

W3C trace context: a valid incoming `traceparent` (dua-api forwards or mints one) gives every row its
`trace_id`. OpenTelemetry export is opt-in (`tracing_enabled`): without `DUA_OTEL_ENABLED=1` or
`OTEL_EXPORTER_OTLP_ENDPOINT` nothing imports `opentelemetry` and nothing leaves the process.
"""
import contextlib
import contextvars
import json
import math
import os
import re
import secrets
import threading
import time
import uuid

TRACEPARENT = re.compile(r'^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$')
TRACESTATE_MEMBER = re.compile(
    r'^(?:[a-z][a-z0-9_\-*/]{0,255}|[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13})='
    r'[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$')
ZERO_TRACE, ZERO_SPAN = '0' * 32, '0' * 16
SLOW_TRACE_MS = 5000
DEFAULT_SAMPLE_RATE = 0.10
DEFAULT_HIGH_TOKENS = 100_000
TOKEN_ATTRIBUTES = ('gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'gen_ai.usage.total_tokens')


def parse_traceparent(value):
    """{'trace_id','parent_span_id','trace_flags','sampled'} for a valid W3C version-00 header, else None."""
    if not isinstance(value, str):
        return None
    match = TRACEPARENT.match(value.strip())
    if not match or match.group(1) == ZERO_TRACE or match.group(2) == ZERO_SPAN:
        return None
    return {'trace_id': match.group(1), 'parent_span_id': match.group(2), 'trace_flags': match.group(3),
            'sampled': bool(int(match.group(3), 16) & 1)}


def parse_tracestate(value):
    """Normalised tracestate (max 32 members, 512 chars, unique keys), else None."""
    if not isinstance(value, str) or not value.strip() or len(value) > 512:
        return None
    members = [m.strip() for m in value.split(',') if m.strip()]
    if not members or len(members) > 32 or not all(TRACESTATE_MEMBER.match(m) for m in members):
        return None
    keys = [m.split('=', 1)[0] for m in members]
    return ','.join(members) if len(set(keys)) == len(keys) else None


def trace_context_from_headers(headers):
    """Trace(**kwargs) from request headers. Invalid or missing traceparent gives {} (a fresh trace id);
    tracestate is kept only beside a valid traceparent, as W3C requires."""
    get = getattr(headers, 'get', None)
    if get is None:
        return {}
    parsed = parse_traceparent(get('traceparent'))
    if parsed is None:
        return {}
    context = {'trace_id': parsed['trace_id'], 'parent_span_id': parsed['parent_span_id'],
               'trace_flags': parsed['trace_flags']}
    state = parse_tracestate(get('tracestate'))
    if state:
        context['tracestate'] = state
    return context


def _span_id():
    while True:
        value = secrets.token_hex(8)
        if value != ZERO_SPAN:
            return value


def _integer(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


class Trace:
    def __init__(self, request_id=None, sink=None, prices=None, clock=time.monotonic, trace_id=None,
                 parent_span_id=None, trace_flags='01', tracestate=None):
        self.id = request_id or uuid.uuid4().hex
        valid = isinstance(trace_id, str) and re.fullmatch(r'[0-9a-f]{32}', trace_id) and trace_id != ZERO_TRACE
        self.trace_id = trace_id if valid else uuid.uuid4().hex
        parent_ok = valid and isinstance(parent_span_id, str) and re.fullmatch(r'[0-9a-f]{16}', parent_span_id) \
            and parent_span_id != ZERO_SPAN
        self.parent_span_id = parent_span_id if parent_ok else None
        self.trace_flags = trace_flags if isinstance(trace_flags, str) and re.fullmatch(r'[0-9a-f]{2}', trace_flags) \
            else '01'
        self.tracestate = parse_tracestate(tracestate) if self.parent_span_id else None
        self.span_id = _span_id()
        self.sink = sink or (lambda row: print(json.dumps(row, separators=(',', ':')), flush=True))
        self.clock, self.started = clock, clock()
        self.lock = threading.RLock()
        self.calls, self.seen = [], set()
        self.pending_models = {}
        if prices is None:
            try:
                prices = json.loads(os.environ.get('ADK_MODEL_PRICES_JSON', '{}'))
            except (ValueError, TypeError):
                prices = {}
        self.prices = prices if isinstance(prices, dict) else {}
        self.emit('request.start', **({'parent_span_id': self.parent_span_id} if self.parent_span_id else {}))

    def traceparent(self):
        """The W3C header for calls made on behalf of this request (this trace's span is their parent)."""
        return f'00-{self.trace_id}-{self.span_id}-{self.trace_flags}'

    def carrier(self):
        """traceparent plus tracestate, for MCP SEP-414 `_meta` or an outbound HTTP call."""
        out = {'traceparent': self.traceparent()}
        if self.tracestate:
            out['tracestate'] = self.tracestate
        return out

    def emit(self, action, **fields):
        # Callers pass action labels/statuses/numbers only; never arbitrary payloads.
        safe = {k: v for k, v in fields.items() if k in (
            'agent', 'tool', 'model', 'status', 'duration_ms', 'attempt', 'calls', 'usage_complete',
            'thinking_level', 'thinking_tokens', 'parent_span_id',
            'route', 'added_ms',  # auto_agent.pick
            'ranked_skills', 'skill_scores', 'requested_skills')}  # skill_router shadow: ids and scores only
        row = {'source': 'dua-adk', 'request_id': self.id, 'trace_id': self.trace_id, 'action': action,
               'elapsed_ms': round((self.clock() - self.started) * 1000), **safe}
        with self.lock:
            self.sink(row)

    def begin_model(self, agent, model):
        with self.lock:
            self.pending_models[agent]=(uuid.uuid4().hex,self.clock(),str(model))
        self.emit('model.start',agent=agent,model=str(model))

    def end_model(self, callback_context=None, llm_response=None, **_):
        if getattr(llm_response,'partial',False):return
        agent=getattr(callback_context,'agent_name','unknown')
        with self.lock:
            pending=self.pending_models.pop(agent,None)
        if pending:
            self.emit('model.end',agent=agent,model=pending[2],status='ok',duration_ms=round((self.clock()-pending[1])*1000))
        return

    def fail_pending(self):
        with self.lock:
            pending=list(self.pending_models.items())
            self.pending_models.clear()
        for agent,(key,started,model) in pending:
            if not getattr(self,"sdk_metered",False):
                self.usage(key,model,None)
            self.emit('model.end',agent=agent,model=model,status='interrupted',duration_ms=round((self.clock()-started)*1000))

    def usage(self, key, model, metadata):
        with self.lock:
            if key in self.seen:
                return
            self.seen.add(key)
            def value(name):
                return _integer(metadata.get(name) if isinstance(metadata, dict) else getattr(metadata, name, None))
            row = {'model': model, 'input': value('prompt_token_count'), 'output': value('candidates_token_count'),
                   'cached_input': value('cached_content_token_count'), 'thinking': value('thoughts_token_count'),
                   'total': value('total_token_count')}
            row['reported'] = metadata is not None and row['input'] is not None and row['output'] is not None
            self.calls.append(row)

    def summary(self):
        with self.lock:
            calls = [dict(r) for r in self.calls]
        complete = bool(calls) and all(r['reported'] for r in calls)
        totals = {k: sum(r[k] for r in calls) if complete and all(r[k] is not None for r in calls) else None
                  for k in ('input', 'output', 'cached_input', 'thinking', 'total')}
        cost = 0.0
        priced = complete
        for row in calls:
            if row['cached_input'] is None or row['thinking'] is None:
                priced = False
            price = self.prices.get(row['model'])
            if not isinstance(price, dict) or any(not isinstance(price.get(k), (int, float)) or
                    isinstance(price.get(k), bool) or not math.isfinite(price[k]) or price[k] < 0
                    for k in ('input', 'output', 'cached_input')):
                priced = False
                continue
            cached = min(row['cached_input'] or 0, row['input'] or 0)
            # Gemini reports thinking separately from visible candidates; the
            # LiteLlm adapter can include reasoning inside completion tokens.
            # Reconcile against the reported total instead of charging twice.
            base=(row['input'] or 0)+(row['output'] or 0)
            if row['total']==base:
                charged_output=row['output'] or 0
            elif row['total']==base+(row['thinking'] or 0):
                charged_output=(row['output'] or 0)+(row['thinking'] or 0)
            else:
                priced=False
                continue
            cost += (((row['input'] or 0) - cached) * price['input'] + cached * price['cached_input'] +
                     charged_output * price['output']) / 1_000_000
        return {'requestId': self.id, 'calls': len(calls), 'usageComplete': complete, 'tokens': totals,
                'estimatedUsd': round(cost, 8) if priced else None, 'costIsEstimate': True,
                'models': sorted({r['model'] for r in calls}), 'scope': 'agent_request_including_router_tools_and_postprocessing'}


class ObservedModel:
    """Measure nested search/code/critic/learning calls through the shared adapter."""
    def __init__(self, model, trace, label='tool-model'):
        self.model, self.trace, self.label = model, trace, label

    def __getattr__(self, name):
        return getattr(self.model, name)

    def generate_content(self, *args, **kwargs):
        key = uuid.uuid4().hex
        model = getattr(self.model, 'model_name', self.label)
        start = time.monotonic()
        self.trace.emit('model.start', model=model)
        try:
            result = self.model.generate_content(*args, **kwargs)
        except BaseException:
            self.trace.usage(key, model, None)
            self.trace.emit('model.end', model=model, status='error', duration_ms=round((time.monotonic()-start)*1000))
            raise
        if kwargs.get('stream'):
            def stream():
                metadata, reported_model, status = None, model, 'ok'
                try:
                    for chunk in result:
                        if getattr(chunk, 'usage_metadata', None) is not None:
                            metadata = chunk.usage_metadata
                        reported_model = getattr(chunk, 'model_version', None) or reported_model
                        yield chunk
                except BaseException:
                    status = 'interrupted'
                    raise
                finally:
                    if hasattr(result,'close'):
                        result.close()
                    self.trace.usage(key, reported_model, metadata)
                    self.trace.emit('model.end', model=model, status=status, duration_ms=round((time.monotonic()-start)*1000))
            return stream()
        self.trace.usage(key, getattr(result, 'model_version', None) or model, getattr(result, 'usage_metadata', None))
        self.trace.emit('model.end', model=model, status='ok', duration_ms=round((time.monotonic()-start)*1000))
        return result


# ------------------------------------------------------------------ request-scoped trace and MCP SEP-414
_ACTIVE_TRACE = contextvars.ContextVar('dua_active_trace', default=None)
_OFF, _ON = ('0', 'false', 'no', 'off'), ('1', 'true', 'yes', 'on')


@contextlib.contextmanager
def active_trace(trace):
    """Make [trace] the current request's trace for code that has no env at hand (MCP calls)."""
    token = _ACTIVE_TRACE.set(trace)
    try:
        yield trace
    finally:
        _ACTIVE_TRACE.reset(token)


def current_trace():
    return _ACTIVE_TRACE.get()


def tracing_enabled(env=None):
    """Kill switch and opt-in: DUA_OTEL_ENABLED=0 always wins; otherwise on with DUA_OTEL_ENABLED=1 or an
    OTEL_EXPORTER_OTLP_ENDPOINT. Unset (CI, local) means off."""
    env = os.environ if env is None else env
    flag = str(env.get('DUA_OTEL_ENABLED', '') or '').strip().lower()
    if flag in _OFF:
        return False
    return flag in _ON or bool(str(env.get('OTEL_EXPORTER_OTLP_ENDPOINT', '') or '').strip())


def mcp_trace_carrier(trace=None, env=None):
    """W3C traceparent/tracestate for an outbound MCP call's `_meta` (SEP-414), or {} when tracing is off or
    no request trace is active. Only ids leave the process, never content."""
    if not tracing_enabled(env):
        return {}
    trace = current_trace() if trace is None else trace
    carrier = getattr(trace, 'carrier', None)
    return carrier() if callable(carrier) else {}


# ------------------------------------------------------------------ span-attribute redaction
def redact_span_attributes(attrs, redactor=None):
    """A copy of OTel span attributes with secrets scrubbed (agent_policy.Redactor): every string, string
    sequence and non-primitive value, gen_ai.request.parameters and gen_ai.response.completion included."""
    if not attrs:
        return {}
    if redactor is None:
        from dua_engine.agent.agent_policy import Redactor
        redactor = Redactor()
    return redactor.clean_attributes(attrs)


# ------------------------------------------------------------------ tail sampling
def sample_rate(env=None):
    """OTEL_SAMPLE_RATE for healthy traces, clamped to 0..1; missing or invalid gives 0.10."""
    env = os.environ if env is None else env
    try:
        rate = float(str(env.get('OTEL_SAMPLE_RATE', '') or DEFAULT_SAMPLE_RATE).strip())
    except ValueError:
        return DEFAULT_SAMPLE_RATE
    return min(max(rate, 0.0), 1.0) if math.isfinite(rate) else DEFAULT_SAMPLE_RATE


def high_token_threshold(env=None):
    """OTEL_HIGH_TOKEN_THRESHOLD: a trace using at least this many tokens is always kept (default 100000)."""
    env = os.environ if env is None else env
    try:
        value = int(str(env.get('OTEL_HIGH_TOKEN_THRESHOLD', '') or DEFAULT_HIGH_TOKENS).strip())
    except ValueError:
        return DEFAULT_HIGH_TOKENS
    return value if value > 0 else DEFAULT_HIGH_TOKENS


def sampled_by_ratio(trace_id, rate):
    """Deterministic by trace id (the low 64 bits, as OTel's TraceIdRatioBased): every service that sees the
    same trace makes the same choice."""
    if rate >= 1:
        return True
    if rate <= 0:
        return False
    try:
        low = (trace_id if isinstance(trace_id, int) else int(str(trace_id)[-16:], 16)) & (2**64 - 1)
    except ValueError:
        return False
    return low < int(rate * 2**64)


def keep_trace(trace_id, *, error=False, status=None, duration_ms=0.0, tokens=0.0, rate=None, token_threshold=None,
               env=None):
    """Tail decision: 100% of traces with an error, a status other than ok/unset, duration >= 5000 ms or high
    token use; healthy traces at OTEL_SAMPLE_RATE."""
    status = getattr(status, 'name', status)
    if error or (status is not None and str(status).lower() not in ('ok', 'unset')):
        return True
    if (duration_ms or 0) >= SLOW_TRACE_MS:
        return True
    if (tokens or 0) >= (high_token_threshold(env) if token_threshold is None else token_threshold):
        return True
    return sampled_by_ratio(trace_id, sample_rate(env) if rate is None else rate)


def _span_tokens(attributes):
    attributes = attributes or {}
    def number(name):
        value = attributes.get(name)
        return value if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else 0
    total = number('gen_ai.usage.total_tokens')
    return total or number('gen_ai.usage.input_tokens') + number('gen_ai.usage.output_tokens')


# ------------------------------------------------------------------ optional OpenTelemetry SDK pieces
_OTEL_CLASSES = {}
_OTEL_LOCK = threading.Lock()


def _otel_classes():
    """Built on first use: importing this module never imports opentelemetry (the Flask-only CI venv has none)."""
    with _OTEL_LOCK:
        if _OTEL_CLASSES:
            return _OTEL_CLASSES
        from opentelemetry.sdk.trace import Event, ReadableSpan, SpanProcessor
        from opentelemetry.sdk.trace.export import SpanExporter, SpanExportResult
        from opentelemetry.trace import Status, StatusCode

        def redacted_span(span, redactor):
            status = span.status
            description = redactor.clean_value(status.description) if status.description else None
            return ReadableSpan(
                name=redactor.clean_value(span.name), context=span.context, parent=span.parent,
                resource=span.resource, attributes=redactor.clean_attributes(span.attributes),
                events=tuple(Event(event.name, redactor.clean_attributes(event.attributes), event.timestamp)
                             for event in span.events),
                links=span.links, kind=span.kind,
                status=Status(status.status_code, description) if status.status_code is StatusCode.ERROR else status,
                start_time=span.start_time, end_time=span.end_time, instrumentation_scope=span.instrumentation_scope)

        class RedactingSpanProcessor(SpanProcessor):
            """Hands the next processor a copy of each ended span with agent_policy.Redactor applied to its name,
            attributes, event attributes (exception messages too) and error description."""
            def __init__(self, next_processor, redactor=None):
                from dua_engine.agent.agent_policy import Redactor
                self.next, self.redactor = next_processor, redactor or Redactor()

            def on_start(self, span, parent_context=None):
                self.next.on_start(span, parent_context=parent_context)

            def on_end(self, span):
                self.next.on_end(redacted_span(span, self.redactor))

            def shutdown(self):
                self.next.shutdown()

            def force_flush(self, timeout_millis=30000):
                return self.next.force_flush(timeout_millis)

        class TailSamplingSpanExporter(SpanExporter):
            """Holds a trace's spans until its local root ends, then exports all of them or none (keep_trace)."""
            max_traces = 1024

            def __init__(self, exporter, rate=None, token_threshold=None, env=None):
                self.exporter = exporter
                self.rate = sample_rate(env) if rate is None else min(max(float(rate), 0.0), 1.0)
                self.token_threshold = high_token_threshold(env) if token_threshold is None else token_threshold
                self.lock, self.pending = threading.Lock(), {}

            def keep(self, spans):
                error = any(span.status.status_code is StatusCode.ERROR or
                            any(event.name == 'exception' for event in span.events) for span in spans)
                start = min(span.start_time or 0 for span in spans)
                end = max(span.end_time or 0 for span in spans)
                return keep_trace(spans[0].context.trace_id, error=error, duration_ms=(end - start) / 1e6,
                                  tokens=sum(_span_tokens(span.attributes) for span in spans), rate=self.rate,
                                  token_threshold=self.token_threshold)

            def _send(self, groups):
                kept = [span for group in groups if self.keep(group) for span in group]
                return self.exporter.export(kept) if kept else SpanExportResult.SUCCESS

            def export(self, spans):
                done = []
                with self.lock:
                    for span in spans:
                        trace_id = span.context.trace_id
                        self.pending.setdefault(trace_id, []).append(span)
                        if span.parent is None or span.parent.is_remote:
                            done.append(trace_id)
                    groups = [self.pending.pop(t) for t in dict.fromkeys(done) if t in self.pending]
                    while len(self.pending) > self.max_traces:  # a root that never ends: decide on what we have
                        groups.append(self.pending.pop(next(iter(self.pending))))
                return self._send(groups)

            def _drain(self):
                with self.lock:
                    groups, self.pending = list(self.pending.values()), {}
                return self._send(groups) if groups else SpanExportResult.SUCCESS

            def shutdown(self):
                self._drain()
                self.exporter.shutdown()

            def force_flush(self, timeout_millis=30000):
                self._drain()
                flush = getattr(self.exporter, 'force_flush', None)
                return flush(timeout_millis) if callable(flush) else True

        _OTEL_CLASSES.update(RedactingSpanProcessor=RedactingSpanProcessor,
                             TailSamplingSpanExporter=TailSamplingSpanExporter, redacted_span=redacted_span)
        return _OTEL_CLASSES


def __getattr__(name):
    # `from agent_observability import RedactingSpanProcessor` works only where opentelemetry-sdk is installed.
    if name in ('RedactingSpanProcessor', 'TailSamplingSpanExporter'):
        return _otel_classes()[name]
    raise AttributeError(name)


def configure_tracing(env=None, exporter=None, log=None):
    """Opt-in OTel export: a TracerProvider whose spans go Redactor -> batch -> tail sampling -> exporter.
    Returns None, changing nothing, when tracing is off, the SDK is missing or no OTLP exporter is installed."""
    if not tracing_enabled(env):
        return None
    log = log or (lambda text: print(text, flush=True))
    try:
        from opentelemetry import trace as otel_trace
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor
    except ImportError:
        log('[dua-adk] tracing requested but opentelemetry-sdk is not installed; no spans exported')
        return None
    if exporter is None:
        try:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        except ImportError:
            log('[dua-adk] tracing requested but no OTLP exporter package is installed; no spans exported')
            return None
        exporter = OTLPSpanExporter()  # reads OTEL_EXPORTER_OTLP_ENDPOINT itself
    classes = _otel_classes()
    provider = TracerProvider()
    provider.add_span_processor(classes['RedactingSpanProcessor'](
        BatchSpanProcessor(classes['TailSamplingSpanExporter'](exporter, env=env))))
    otel_trace.set_tracer_provider(provider)
    return provider
