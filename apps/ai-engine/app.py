"""Dua AI engine Flask entry point and compatibility facade (Vertex AI Gemini).

Delegates tracing, Gemini client setup, auth/attachments, prompting/routing,
token accounting, suggestions, agent orchestration, and SSE chunk helpers to
focused modules under `dua_engine/core/`, while keeping Flask app bootstrap,
canonical runtime state, routes, and blueprint registrations here.
"""
import json
import os
import queue
import re
import threading
import time
from contextvars import ContextVar

from flask import Flask, jsonify, request

from dua_engine.agent import agent_models
from dua_engine.core.gemini_client import (
    GenaiModel,
    adk_config,
    chat_retry_delay,
    classify_upstream_error,
    get_adc_client,
    get_agent_model,
    get_chat_model,
    get_client,
    get_model,
    google_search_tool,
    make_content,
    make_part,
    plain_chat_tools,
    rate_limited_error,
    thinking_config,
    unavailable_model_error,
    wait_for_chat_retry,
)
from dua_engine.core.orchestrator import (
    _agent_producer,
    _Text,
    agent_producer,
    progress_event,
    tool_loop,
)
from dua_engine.core.request_auth import (
    BadRequest,
    app_token_matches,
    approval_env,
    build_contents,
    clean_title,
    decode_attachments,
    file_context,
    no_store,
    owner_access_error,
    unauthorized,
)
from dua_engine.core.routing import (
    _CODING_WORDS,
    _GREETING,
    _IDENTITY_FOLLOWUP,
    _NOTE_WORDS,
    _TASK_WORDS,
    _THINKING_WORDS,
    ADK_UNAVAILABLE,
    AGENT_MODES,
    AGENT_ROUTER_PROMPT,
    AGENT_ROUTER_TOKENS,
    AGENT_ROUTER_TURNS,
    CODING_NOT_SET_UP,
    CONTEXT_ACTION_HINTS,
    CONTEXT_ACTIONS,
    MAX_CLIENT_SYSTEM_CHARS,
    REPLY_LANGUAGES,
    SYSTEM_PROMPT,
    VERIFY_SYSTEM,
    _domain,
    agent_route,
    custom_skills_for,
    direct_reply_level,
    grounding_metadata,
    grounding_sources,
    heuristic_route,
    last_user_text,
    pick_thinking_level,
    route_agent,
    sources_footer,
    system_text,
    unsupported_notice,
    with_context_actions,
    with_last_user_suffix,
    with_reply_language,
)
from dua_engine.core.sse_helpers import (
    SSE_HEADERS,
    chat_chunk_text,
    chunk_text,
    chunk_thoughts,
    chunk_usage,
    finish_truncated,
    is_truncated,
    merge_chat_grounding,
    merge_chat_sources,
    sse,
)
from dua_engine.core.suggestions import (
    _auto_agent_on,
    _auto_generate,
    _auto_model,
    _reply_generate,
    _start_auto_pick,
    _suggest_generate,
    _with_agent_suggestion,
    _with_reply_suggestions,
)
from dua_engine.core.token_usage import (
    TOKEN_LIMIT_MESSAGE,
    _usage_day,
    add_tokens,
    daily_token_limit,
    tokens_used_today,
    trace_tokens,
)
from dua_engine.core.tracing import (
    _configure_tracing,
    incoming_trace_context,
    prepare_adk_env,
)
from env_config import env_int, production
from owner_auth import OwnerAuthError, verify_owner

__all__ = [
    "ADK_UNAVAILABLE", "AGENT_MODES", "AGENT_ROUTER_PROMPT", "AGENT_ROUTER_TOKENS", "AGENT_ROUTER_TURNS",
    "CODING_NOT_SET_UP", "CONTEXT_ACTIONS", "CONTEXT_ACTION_HINTS", "MAX_CLIENT_SYSTEM_CHARS",
    "REPLY_LANGUAGES", "SSE_HEADERS", "SYSTEM_PROMPT", "TOKEN_LIMIT_MESSAGE", "VERIFY_SYSTEM",
    "_CODING_WORDS", "_GREETING", "_IDENTITY_FOLLOWUP", "_NOTE_WORDS", "_TASK_WORDS", "_THINKING_WORDS",
    "BadRequest", "GenaiModel", "_Text", "_agent_producer", "_auto_agent_on", "_auto_generate",
    "_auto_model", "_configure_tracing", "_domain", "_reply_generate", "_start_auto_pick",
    "_suggest_generate", "_usage_day", "_with_agent_suggestion", "_with_reply_suggestions",
    "add_tokens", "adk_config", "agent_producer", "agent_route", "app", "app_token_matches",
    "approval_env", "build_contents", "chat_chunk_text", "chat_retry_delay", "chunk_text",
    "chunk_thoughts", "chunk_usage", "classify_upstream_error", "clean_title", "custom_skills_for", "daily_token_limit", "decode_attachments",
    "direct_reply_level", "file_context", "finish_truncated", "get_adc_client", "get_agent_model",
    "get_chat_model", "get_client", "get_model", "google_search_tool", "grounding_metadata", "grounding_sources",
    "heuristic_route", "imagine_for_agent", "incoming_trace_context", "is_truncated", "last_user_text", "make_content",
    "make_part", "merge_chat_grounding", "merge_chat_sources", "no_store", "owner_access_error", "pick_thinking_level",
    "plain_chat_tools", "prepare_adk_env", "progress_event", "queue", "rate_limited_error",
    "route_agent", "sources_footer", "sse", "system_text", "thinking_config", "time",
    "tokens_used_today", "tool_loop", "trace_tokens", "unauthorized", "unavailable_model_error",
    "unsupported_notice", "wait_for_chat_retry", "with_context_actions", "with_last_user_suffix",
    "with_reply_language",
]

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 5 * 1024 * 1024

if not os.environ.get("DUA_APP_TOKEN", ""):
    if production():
        app.logger.error("DUA_APP_TOKEN is unset with ADK_PRODUCTION on; every request is refused until it is set.")
    else:
        app.logger.warning("DUA_APP_TOKEN is unset; the app-token gate is off outside production. Owner authentication remains required.")

TRACER_PROVIDER = _configure_tracing()

PROJECT_ID = os.environ.get("GOOGLE_CLOUD_PROJECT", "")
LOCATION = os.environ.get("VERTEX_LOCATION", "global")
MODEL_NAME = os.environ.get("VERTEX_MODEL", agent_models.DEFAULT_FAST_MODEL)
THINKING_LEVEL = os.environ.get("VERTEX_THINKING_LEVEL", "low").strip().lower()
if THINKING_LEVEL not in ("low", "medium", "high"):
    THINKING_LEVEL = "low"
AGENT_MODEL = os.environ.get("AGENT_MODEL", "").strip() or MODEL_NAME
AGENT_THINKING_LEVEL = os.environ.get("AGENT_THINKING_LEVEL", "").strip().lower()
if AGENT_THINKING_LEVEL not in ("low", "medium", "high"):
    AGENT_THINKING_LEVEL = "low" if AGENT_MODEL != MODEL_NAME else THINKING_LEVEL
THINKING_ROUTER = os.environ.get("THINKING_ROUTER", "1").strip()
CHAT_THINKING_EVENTS = os.environ.get("CHAT_THINKING_EVENTS", "1").strip()
THINKING_MAX_LEVEL = os.environ.get("THINKING_MAX_LEVEL", "high").strip().lower()
THINKING_LEVELS = ("low", "medium", "high")
if THINKING_MAX_LEVEL not in ("low", "medium", "high"):
    THINKING_MAX_LEVEL = "high"

MAX_TURNS = 400
MAX_TURN_CHARS = 100_000
MAX_MEMORY_CHARS = 8192
MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
HEARTBEAT_SECONDS = 15
ATTACHMENT_TYPES = ("image/", "application/pdf", "text/", "audio/", "video/")
APP_MODELS = {"Dua", "ChatGPT", "Gemini", "Claude", "Grok", "Kimi"}
GENERIC_ERROR = "The Dua AI engine could not answer right now. Please try again."

CHAT_MAX_OUTPUT_TOKENS = min(65536, max(0, env_int("CHAT_MAX_OUTPUT_TOKENS", 0)))
AGENT_ANSWER_TOKENS = min(65536, max(1, env_int("AGENT_ANSWER_TOKENS", 8192)))
CONTINUE_HINT = 'Reply was cut off. Say "continue" to get the rest.'
CHAT_WEB_SEARCH = os.environ.get("CHAT_WEB_SEARCH", "1")
CHAT_CODE_EXECUTION = os.environ.get("CHAT_CODE_EXECUTION", "0")
CHAT_MODEL_ROUTER = os.environ.get("CHAT_MODEL_ROUTER", "0").strip()
AGENT_MAX_SOURCES = 12
APPROVAL_ID = re.compile(r"[A-Za-z0-9_-]{16,64}")
TITLE_TOKENS = env_int("TITLE_TOKENS", 256)
TITLE_PROMPT = ("Write a short title (3 to 6 words) for this chat, in the language of the user's message. "
                "No quotes, no emoji, no ending punctuation. Reply only with JSON like {\"title\": \"...\"}.")

_client = None
_adc_client = None
_models = {}
_CLIENT_LOCK = threading.Lock()
_MODEL_LOCK = threading.Lock()
_agent_request_level: ContextVar[str | None] = ContextVar("agent_thinking_level", default=None)
_TOKEN_USAGE = {}
_TOKEN_LOCK = threading.Lock()


def imagine_for_agent(owner):
    """Agent generate_image: reuses the Cloud Run Imagine path (owner storage + daily cap); None when off."""
    import imagine
    if not imagine.enabled() or not owner.get("id") or not owner.get("token"):
        return None
    return lambda body: imagine.handle(body, owner["token"], owner["id"], get_adc_client())


@app.route("/", methods=["GET"])
def home():
    # Capabilities: the app shows Agent mode only when this says "agent": true.
    import kill_switches
    import openrouter
    # DUA_DISABLE_AGENT / DUA_MAINTENANCE: report Agent as unavailable so every app version hides it.
    info = {"status": "Dua AI Engine is running!", "engine": "google-cloud",
            "agent": not kill_switches.agent_disabled() and kill_switches.maintenance_message() is None, "titles": True, "model": MODEL_NAME,
            "agentModel": AGENT_MODEL, "personalization": {"personality": True}, "agentApprovals": True}
    # Free OpenRouter models appear only when OPENROUTER_API_KEY is set (Secret Manager).
    info["freeModels"] = openrouter.models()
    return jsonify(info)


@app.after_request
def add_imagine_capability(response):
    """Adds `"imagine": {...}` to the GET / capabilities (kept next to the Imagine endpoint)."""
    if request.endpoint == "home" and request.method == "GET" and response.is_json:
        import imagine
        data = response.get_json()
        if isinstance(data, dict):
            data["imagine"] = imagine.capability()
            import kill_switches
            if (kill_switches.imagine_disabled() or kill_switches.maintenance_message()) and isinstance(data["imagine"], dict):
                data["imagine"] = {**data["imagine"], "enabled": False, "reason": kill_switches.IMAGINE_PAUSED}
            response.set_data(json.dumps(data))
    return response


@app.route("/api/imagine/image", methods=["POST"])
def api_imagine_image():
    """Imagine on Vertex AI (one image per request, owner only). Same response shape as the Node API endpoint."""
    import imagine
    if not app_token_matches():
        return unauthorized()
    try:
        user_id = verify_owner(request.headers.get("Authorization", ""))
    except OwnerAuthError as error:
        response = jsonify({"error": error.message})
        response.headers["Cache-Control"] = "no-store"
        return response, error.status
    import kill_switches
    paused = kill_switches.maintenance_message() or (kill_switches.IMAGINE_PAUSED if kill_switches.imagine_disabled() else None)
    if paused:
        return no_store(jsonify({"error": paused}), 503)
    if not imagine.enabled():
        return jsonify({"error": "Imagine is turned off on the Google Cloud engine."}), 503
    token = request.headers.get("Authorization", "").split(" ", 1)[1]
    try:
        result = imagine.handle(request.get_json(silent=True), token, user_id, get_adc_client())
    except imagine.ImagineError as error:
        return jsonify({"error": error.message}), error.status
    except Exception:
        app.logger.exception("imagine failed")
        return jsonify({"error": "Image generation failed. Try again."}), 502
    response = jsonify(result)
    response.headers["Cache-Control"] = "no-store"
    return response


@app.errorhandler(413)
def too_large(_error):
    return jsonify({"error": "Message history is too large."}), 413


from dua_engine.agent.routes import register_agent_routes
from dua_engine.chat.routes import register_chat_routes
from dua_engine.tasks.routes import register_task_routes
from dua_engine.team.routes import register_team_routes

register_agent_routes(app)
register_chat_routes(app)
register_task_routes(app)
register_team_routes(app)


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))
