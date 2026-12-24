"""Tracing bootstrap, ADK Vertex env setup, and W3C traceparent extraction."""
import os

from dua_engine.agent import agent_models


def _engine():
    import app as engine
    return engine


def _configure_tracing():
    # Opt-in OTel export (DUA_OTEL_ENABLED / OTEL_EXPORTER_OTLP_ENDPOINT); unset is a no-op with no import.
    engine = _engine()
    try:
        from dua_engine.agent.agent_observability import configure_tracing
        return configure_tracing(log=engine.app.logger.warning)
    except Exception as error:  # noqa: BLE001 - tracing must never stop the engine from starting
        engine.app.logger.warning("tracing setup skipped (%s)", type(error).__name__)
        return None


def prepare_adk_env():
    """Vertex env for ADK (normal agent path and team run). setdefault only; never logs a key."""
    engine = _engine()
    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "TRUE")
    if not agent_models.key_mode():  # key mode: ADK Gemini models get the key client explicitly
        os.environ.setdefault("GOOGLE_GENAI_USE_ENTERPRISE", "TRUE")
        os.environ.setdefault("GOOGLE_CLOUD_LOCATION", engine.LOCATION)


def incoming_trace_context():
    """W3C traceparent/tracestate of the current request as Trace(**kwargs); {} outside a request or when the
    header is missing or invalid. Read on the request thread: the producer runs later on its own thread."""
    from flask import has_request_context, request
    if not has_request_context():
        return {}
    from dua_engine.agent.agent_observability import trace_context_from_headers
    return trace_context_from_headers(request.headers)
