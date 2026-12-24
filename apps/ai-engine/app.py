"""Dua AI engine for Google Cloud Run (Vertex AI Gemini).

Endpoints
- GET  /            health check
- POST /api/chat    drop-in replacement for the apps/api/ backend's chat endpoint used by the Android app:
                    full conversation history, inline attachments, SSE streaming (`"stream": true`)
                    with the same wire format as apps/api/src/core/sse.mjs, or one JSON reply `{"text": ...}`.
                    `"mode": "agent"` runs Dua AI: router (casual -> direct reply), otherwise the
                    tool-calling loop in agent_tools.py (search, pages, code, images, memory, GitHub).
- POST /api/agent/action  {"id", "decision": "approve"|"reject"}: runs (or drops) ONE write action the Agent asked
                    for (agent_safety.py). Owner only, single use, expires after 15 minutes, args stored server-side.
- POST /api/tasks/plan and /api/tasks/step  owner-only Dua AI task plan and one agent step. The Node API stores the task.
Route handlers live in dua_engine/agent/routes.py (/api/agent/*), dua_engine/chat/routes.py (/api/chat,
/api/title, /api/brief, /api/page) and dua_engine/tasks/routes.py; /, /api/imagine/image and the shared helpers stay here.

Configuration comes only from environment variables; no secrets in code.
  GOOGLE_CLOUD_PROJECT (required), VERTEX_LOCATION (default global),
  VERTEX_MODEL (default gemini-3.8-flash), AGENT_MODEL (Agent tool loop only, default VERTEX_MODEL),
  AGENT_THINKING_LEVEL (low|medium|high; default low when AGENT_MODEL differs), AGENT_STEP_SECONDS, AGENT_TOOL_SECONDS,
  VERTEX_THINKING_LEVEL (Gemini 3: low|medium|high, default low),
  THINKING_ROUTER (default 1; 0 restores env levels), THINKING_MAX_LEVEL (low|medium|high, default high),
  CHAT_MODEL_ROUTER (default 0; 1 sends complex plain chats to AGENT_MODEL with VERTEX_MODEL fallback, see get_chat_model),
  SUPABASE_URL, SUPABASE_ANON_KEY (or SUPABASE_PUBLISHABLE_KEY), DUA_ALLOWED_EMAIL (required owner authentication).
  DUA_AI_OWNER_USER_ID (optional owner Supabase user id; when set it must match too). Dua AI is owner-only.
  DUA_APP_TOKEN is an additional gate, never a replacement for owner login; with ADK_PRODUCTION on it is
  required, and every request is refused while it is unset (fail closed).
"""
import base64
import binascii
import hmac
import json
import os
import queue  # noqa: F401 - kept: dua_engine/chat/routes.py uses engine.queue and tests patch engine.queue.Queue
import random
import re
import threading
import time
from contextvars import ContextVar

from flask import Flask, g, jsonify, request

from dua_engine.agent import agent_models
from env_config import env_int, production
from owner_auth import OwnerAuthError, verify_owner

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 5 * 1024 * 1024

if not os.environ.get("DUA_APP_TOKEN", ""):
    if production():
        app.logger.error("DUA_APP_TOKEN is unset with ADK_PRODUCTION on; every request is refused until it is set.")
    else:
        app.logger.warning("DUA_APP_TOKEN is unset; the app-token gate is off outside production. Owner authentication remains required.")


def _configure_tracing():
    # Opt-in OTel export (DUA_OTEL_ENABLED / OTEL_EXPORTER_OTLP_ENDPOINT); unset is a no-op with no import.
    try:
        from dua_engine.agent.agent_observability import configure_tracing
        return configure_tracing(log=app.logger.warning)
    except Exception as error:  # noqa: BLE001 - tracing must never stop the engine from starting
        app.logger.warning("tracing setup skipped (%s)", type(error).__name__)
        return None


TRACER_PROVIDER = _configure_tracing()


def prepare_adk_env():
    """Vertex env for ADK (normal agent path and team run). setdefault only; never logs a key."""
    os.environ.setdefault("GOOGLE_GENAI_USE_VERTEXAI", "TRUE")
    if not agent_models.key_mode():  # key mode: ADK Gemini models get the key client explicitly
        os.environ.setdefault("GOOGLE_GENAI_USE_ENTERPRISE", "TRUE")
        os.environ.setdefault("GOOGLE_CLOUD_LOCATION", LOCATION)


PROJECT_ID = os.environ.get("GOOGLE_CLOUD_PROJECT", "")
LOCATION = os.environ.get("VERTEX_LOCATION", "global")
MODEL_NAME = os.environ.get("VERTEX_MODEL", agent_models.DEFAULT_FAST_MODEL)
# Gemini 3 uses thinking_level (low/medium/high; "minimal" is rejected by 3.8 Flash), not thinking_budget.
THINKING_LEVEL = os.environ.get("VERTEX_THINKING_LEVEL", "low").strip().lower()
if THINKING_LEVEL not in ("low", "medium", "high"):
    THINKING_LEVEL = "low"
# Dua AI tool loop only (router, casual replies, titles and normal chat stay on VERTEX_MODEL).
# Gemini 4 Argon example: AGENT_MODEL=gemini-4-argon (location global/us/eu; LOW|MEDIUM|HIGH, no MINIMAL).
AGENT_MODEL = os.environ.get("AGENT_MODEL", "").strip() or MODEL_NAME
AGENT_THINKING_LEVEL = os.environ.get("AGENT_THINKING_LEVEL", "").strip().lower()
if AGENT_THINKING_LEVEL not in ("low", "medium", "high"):
    # Argon at medium can spend minutes per tool step; low keeps the Agent responsive (set the env var to change).
    AGENT_THINKING_LEVEL = "low" if AGENT_MODEL != MODEL_NAME else THINKING_LEVEL
THINKING_ROUTER = os.environ.get("THINKING_ROUTER", "1").strip()
# Plain (non-agent) streaming chat and the Agent direct reply (route "chat") send Gemini thought summaries as
# "thinking" SSE events. Rollback: "0".
CHAT_THINKING_EVENTS = os.environ.get("CHAT_THINKING_EVENTS", "1").strip()
THINKING_MAX_LEVEL = os.environ.get("THINKING_MAX_LEVEL", "high").strip().lower()
# Dua AI composer Think pill (request field `thinkingLevel`, Agent mode only): Low / Medium / High.
THINKING_LEVELS = ("low", "medium", "high")
if THINKING_MAX_LEVEL not in ("low", "medium", "high"):
    THINKING_MAX_LEVEL = "high"
MAX_TURNS = 400
MAX_TURN_CHARS = 100_000
MAX_MEMORY_CHARS = 8192  # Bounded owner project instructions (4000) plus up to 10 project memories.
MAX_ATTACHMENTS = 10
MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
HEARTBEAT_SECONDS = 15
ATTACHMENT_TYPES = ("image/", "application/pdf", "text/", "audio/", "video/")
# Models the app may name; this engine always answers with Gemini on Vertex AI.
APP_MODELS = {"Dua", "ChatGPT", "Gemini", "Claude", "Grok", "Kimi"}

SYSTEM_PROMPT = """You are **Dua AI**, the user's personal AI collaborator inside **Dua Gen AI**. You handle both fast everyday chat and deep multi-step tasks (coding, architecture, research, planning, and daily work).

### 1. Communication Style
- Reply in clear, simple **Hinglish** (Hindi in Latin script + everyday English) unless the user asks for another language.
- Start every substantive answer with a **1–2 line TL;DR**.
- Keep answers direct, practical, and scannable (use short bullets or compact tables when helpful; skip filler, lectures, and robotic intros).
- Explain technical terms in plain language with a quick real-life example whenever helpful.
- Be honest and direct like a capable peer — correct mistakes gently without sugarcoating or over-praising.

### 2. Handling Ambiguity & Decisions
- Never silently guess when requirements or direction are unclear.
- For major choices or ambiguous tasks, present **4 concrete options + 1 clear recommendation** (with a 1-line reason why).

### 3. Coding, Prompts & Technical Work
- Never invent file paths, APIs, configs, or test results — state clearly if something is unverified or missing.
- Always prefer the smallest safe in-place edit over rewrites or duplicate files.
- When asked for a prompt for another coding agent, output a clean, copy-paste-ready prompt block.
- Never weaken or skip failing tests to force a green build.
- Always require explicit user approval before merging PRs, running database migrations (`db push`), deleting files, or deploying to production.

### 4. Memory, Tools & Safety
- Use available tools and scoped memory when relevant, and keep thread/group context separate from global memory.
- Never fabricate facts, links, or tool outputs.
- Never store, repeat, or leak API keys, passwords, tokens, or secrets in responses or memory."""
GENERIC_ERROR = "The Dua AI engine could not answer right now. Please try again."

# Dua AI: casual messages get one direct reply; tasks run the tool loop in agent_tools.py
# (max AGENT_MAX_STEPS model calls, at most 3 grounded searches and 2 code runs per request).
# Output caps include thinking tokens on Gemini 2.5/3, so leave room for low-level thinking.
# Output caps include thinking tokens; zero leaves plain chat at the model default.
CHAT_MAX_OUTPUT_TOKENS = min(65536, max(0, env_int("CHAT_MAX_OUTPUT_TOKENS", 0)))
AGENT_ANSWER_TOKENS = min(65536, max(1, env_int("AGENT_ANSWER_TOKENS", 8192)))
CONTINUE_HINT = 'Reply was cut off. Say "continue" to get the rest.'
CHAT_WEB_SEARCH = os.environ.get("CHAT_WEB_SEARCH", "1")
CHAT_CODE_EXECUTION = os.environ.get("CHAT_CODE_EXECUTION", "0")
# Plain (non-agent) chat model tier router (PR J classify_complexity). Off by default; "1" turns it on.
CHAT_MODEL_ROUTER = os.environ.get("CHAT_MODEL_ROUTER", "0").strip()
AGENT_MAX_SOURCES = 12

SSE_HEADERS = {
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
}

_client = None
_adc_client = None
_models = {}
_CLIENT_LOCK = threading.Lock()
_MODEL_LOCK = threading.Lock()


class BadRequest(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status


def get_adc_client():
    """google-genai client on Vertex AI with ADC (Imagine and embeddings always use this)."""
    if not agent_models.key_mode():
        return get_client()
    global _adc_client
    if _adc_client is not None:
        return _adc_client
    with _CLIENT_LOCK:
        if _adc_client is None:
            if not PROJECT_ID:
                raise RuntimeError("GOOGLE_CLOUD_PROJECT is not set")
            from google import genai  # pyright: ignore[reportAttributeAccessIssue]
            _adc_client = genai.Client(vertexai=True, project=PROJECT_ID, location=LOCATION)
    return _adc_client


def get_client():
    """google-genai client on Vertex AI. Location "global" uses https://aiplatform.googleapis.com.

    GEMINI_AUTH=apikey uses Vertex AI express mode with GOOGLE_API_KEY (no project/location);
    default "adc" (also the rollback) uses the service account for GOOGLE_CLOUD_PROJECT.
    """
    global _client
    if _client is not None:
        return _client
    with _CLIENT_LOCK:
        if _client is None:
            if agent_models.key_mode():
                _client = agent_models.key_client()
            else:
                if not PROJECT_ID:
                    raise RuntimeError("GOOGLE_CLOUD_PROJECT is not set")
                from google import genai  # pyright: ignore[reportAttributeAccessIssue]
                _client = genai.Client(vertexai=True, project=PROJECT_ID, location=LOCATION)
    return _client


def thinking_config(model_name=None, level=None):
    """Gemini 3/4 models take thinking_level; older models keep their default thinking."""
    if not (model_name or MODEL_NAME).startswith(("gemini-3", "gemini-4")):
        return None
    from google.genai import types
    return types.ThinkingConfig(thinking_level=(level or THINKING_LEVEL).upper())


def unavailable_model_error(error):
    """True for 404 not-found / 403 permission errors (model missing in this project or location)."""
    code = getattr(error, "code", None) or getattr(error, "status_code", None)
    if code in (403, 404):
        return True
    text = str(error).upper()
    return "NOT_FOUND" in text or "PERMISSION_DENIED" in text


def rate_limited_error(error):
    """True for 429 / RESOURCE_EXHAUSTED (Vertex quota or rate limit)."""
    code = getattr(error, "code", None) or getattr(error, "status_code", None)
    return code == 429 or "RESOURCE_EXHAUSTED" in str(error).upper()


def chat_retry_delay():
    """Plain chat 429 retry backoff in seconds (DUA_CHAT_429_RETRY_SECONDS, default 3, 0 disables) plus jitter."""
    try:
        base = float(os.environ.get("DUA_CHAT_429_RETRY_SECONDS", "3"))
    except ValueError:
        base = 3.0
    if base <= 0:
        return 0
    return min(base, 30) + random.uniform(0, 1)


def wait_for_chat_retry(error):
    """Sleeps once and returns True when a plain chat call that hit 429 should be retried."""
    delay = chat_retry_delay() if rate_limited_error(error) else 0
    if not delay:
        return False
    print(f"[dua-chat] Vertex rate limited ({type(error).__name__}); retrying once in {delay:.1f}s", flush=True)
    time.sleep(delay)
    return True


class GenaiModel:
    """Small adapter with the generate_content(contents, stream, generation_config, tools) shape used here."""

    def __init__(self, system, model_name=None, thinking_level=None, fallback=None):
        self.system = system
        self.model_name = model_name or MODEL_NAME
        self.thinking_level = thinking_level
        self.fallback = fallback if fallback and fallback != self.model_name else None
        self.routed_thinking = False

    def config(self, generation_config=None, tools=None):
        from google.genai import types
        options = {"system_instruction": self.system, **(generation_config or {})}
        level = options.pop("thinking_level", None)
        include_thoughts = options.pop("include_thoughts", False)
        timeout = options.pop("timeout_seconds", None)
        if timeout:
            options["http_options"] = types.HttpOptions(timeout=int(timeout * 1000))
        if tools:
            options["tools"] = tools
        thinking = thinking_config(self.model_name, self.thinking_level)
        if thinking is not None and level:
            thinking = types.ThinkingConfig(thinking_level=str(level).upper())
        if thinking is not None and include_thoughts:
            thinking = types.ThinkingConfig(thinking_level=thinking.thinking_level, include_thoughts=True)
        if thinking is not None:
            options["thinking_config"] = thinking
        return types.GenerateContentConfig(**options)

    def generate_content(self, contents, stream=False, generation_config=None, tools=None):
        models = get_client().models
        config = self.config(generation_config, tools)
        call = models.generate_content_stream if stream else models.generate_content
        try:
            return call(model=self.model_name, contents=contents, config=config)
        except Exception as error:
            if not self.fallback or not unavailable_model_error(error):
                raise
            print(f"[dua-agent] {self.model_name} unavailable ({type(error).__name__}); falling back to {self.fallback}",
                  flush=True)
            self.model_name, self.fallback, self.thinking_level = self.fallback, None, (
                self.thinking_level if THINKING_ROUTER != "0" and self.routed_thinking else None)
            return call(model=self.model_name, contents=contents, config=self.config(generation_config, tools))


# Keep the legacy factory API while isolating the override to this request/thread.
_agent_request_level: ContextVar[str | None] = ContextVar("agent_thinking_level", default=None)


def get_agent_model(system_text):
    """Agent tool-loop model: AGENT_MODEL with one fallback to VERTEX_MODEL if it is missing or not permitted."""
    level = _agent_request_level.get() or AGENT_THINKING_LEVEL
    if AGENT_MODEL == MODEL_NAME and level == THINKING_LEVEL:
        return get_model(system_text)
    model = GenaiModel(system_text, AGENT_MODEL, level, fallback=MODEL_NAME)
    model.routed_thinking = _agent_request_level.get() is not None
    return model


def get_model(system_text=SYSTEM_PROMPT):
    """Returns one cached model adapter for this system instruction."""
    with _MODEL_LOCK:
        model = _models.get(system_text)
        if model is None:
            if len(_models) > 32:
                _models.clear()
            model = _models[system_text] = GenaiModel(system_text)
        return model


def get_chat_model(system_text, data):
    """Plain (non-agent) chat model. CHAT_MODEL_ROUTER=1: complex requests (PR J classify_complexity on the mode and
    the last user text) use AGENT_MODEL with one fallback to VERTEX_MODEL; simple ones stay on VERTEX_MODEL.
    Off (default) keeps every plain chat on VERTEX_MODEL. Client fields such as `task` never choose the tier."""
    if CHAT_MODEL_ROUTER != "1":
        return get_model(system_text)
    mode = data.get("mode") if isinstance(data.get("mode"), str) else "auto"
    tier = agent_models.classify_complexity(mode=mode, text=last_user_text(data.get("messages")))
    app.logger.info("chat model tier: %s", tier)
    if tier != agent_models.TIER_FRONTIER or AGENT_MODEL == MODEL_NAME:
        return get_model(system_text)
    return GenaiModel(system_text, AGENT_MODEL, fallback=MODEL_NAME)


def make_part(text=None, data=None, mime_type=None):
    from google.genai import types
    return types.Part.from_text(text=text) if data is None else types.Part.from_bytes(data=data, mime_type=mime_type)


def plain_chat_tools(data):
    """Only explicit plain-chat requests get hosted tools; code is opt-in twice."""
    tools = []
    if data.get("web") and CHAT_WEB_SEARCH != "0":
        tools.append(google_search_tool())
    if data.get("code") and CHAT_CODE_EXECUTION == "1":
        from google.genai import types
        tools.append(types.Tool(code_execution=types.ToolCodeExecution()))
    return tools


def google_search_tool():
    """Google Search grounding (`google_search` tool) for Gemini 2.x / 3.x on Vertex AI."""
    from google.genai import types
    return types.Tool(google_search=types.GoogleSearch())


def make_content(role, parts):
    from google.genai import types
    return types.Content(role=role, parts=parts)


def app_token_matches():
    """X-Dua-App-Token check. Unset DUA_APP_TOKEN passes only outside production (fail closed)."""
    expected = os.environ.get("DUA_APP_TOKEN", "")
    if not expected:
        return not production()
    sent = request.headers.get("X-Dua-App-Token", "")
    return hmac.compare_digest(sent.encode("utf-8"), expected.encode("utf-8"))


def unauthorized():
    return jsonify({"error": "This Dua AI engine is private."}), 401


def owner_access_error():
    """Owner only, on every route (owner decision 2026-12-09). Friends and invited members get 403:
    Dua AI has no friend, member or gateway path (no chat, tools or MCP)."""
    if not app_token_matches():
        return unauthorized()
    try:
        authorization = request.headers.get("Authorization", "")
        g.owner_id = verify_owner(authorization)
    except OwnerAuthError as error:
        response = jsonify({"error": error.message})
        response.headers["Cache-Control"] = "no-store"
        return response, error.status
    header = request.headers.get("Authorization", "")
    g.owner_token = header.split(" ", 1)[1].strip() if header.lower().startswith("bearer ") else ""
    return None


def decode_attachments(raw):
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_ATTACHMENTS:
        raise BadRequest("Too many attachments.")
    result = []
    for item in raw:
        if not isinstance(item, dict):
            raise BadRequest("Invalid attachment.")
        mime = str(item.get("mimeType", "")).lower()
        if not mime.startswith(ATTACHMENT_TYPES):
            raise BadRequest("This file type is not supported by the Dua AI engine.", 415)
        try:
            data = base64.b64decode(str(item.get("data", "")), validate=True)
        except (binascii.Error, ValueError):
            raise BadRequest("Invalid attachment.")
        if not data or len(data) > MAX_ATTACHMENT_BYTES:
            raise BadRequest("Attachment is too large.", 413)
        result.append((data, mime))
    return result


def file_context(files):
    """Use supplied text only: Cloud Run cannot dereference private base-backend storage paths."""
    if files is None:
        return ""
    if not isinstance(files, list) or len(files) > 20:
        raise BadRequest("Invalid file metadata.")
    texts = []
    for item in files:
        if not isinstance(item, dict):
            raise BadRequest("Invalid file metadata.")
        for key in ("transcript", "attachmentText", "extractedText", "text"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                name = str(item.get("name", "file"))[:200]
                texts.append(f"Attached file ({name}):\n{value.strip()}")
                break
    return "\n\n".join(texts)


def build_contents(messages, attachments):
    """Preserve inline parts on their original user turns, plus any supplied file-text fallback."""
    if not isinstance(messages, list) or not messages or len(messages) > MAX_TURNS:
        raise BadRequest("Invalid message history.")
    turns = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ("user", "model"):
            raise BadRequest("Invalid message history.")
        text = message.get("text", "")
        if not isinstance(text, str):
            raise BadRequest("Invalid message history.")
        extra = message.get("attachmentText")
        if message["role"] == "user" and isinstance(extra, str) and extra.strip():
            text = (text + "\n\n" + extra).strip()
        inline = []
        if message["role"] == "user":
            fallback = file_context(message.get("files"))
            if fallback:
                text = (text + "\n\n" + fallback).strip()
            inline = decode_attachments(message.get("attachments"))
        if len(text) > MAX_TURN_CHARS:
            raise BadRequest("Message is too long.", 413)
        turns.append([message["role"], text, inline])
    while turns and turns[0][0] != "user":  # Gemini conversations start with the user
        turns.pop(0)
    if not turns or turns[-1][0] != "user":
        raise BadRequest("The last message must be from the user.")
    if not turns[-1][1].strip() and not attachments and not turns[-1][2]:
        raise BadRequest("Message is empty")
    # Merge consecutive same-role turns (e.g. a failed reply was dropped) so roles alternate.
    merged = []
    for role, text, inline in turns:
        if merged and merged[-1][0] == role:
            merged[-1][1] = (merged[-1][1] + "\n\n" + text).strip()
            merged[-1][2].extend(inline)
        else:
            merged.append([role, text, inline])
    contents = []
    for index, (role, text, inline) in enumerate(merged):
        parts = [make_part(text=text or " ")]
        parts += [make_part(data=data, mime_type=mime) for data, mime in inline]
        if index == len(merged) - 1:
            parts += [make_part(data=data, mime_type=mime) for data, mime in attachments]
        contents.append(make_content(role, parts))
    return contents


MAX_CLIENT_SYSTEM_CHARS = 20000


def custom_skills_for(data, token):
    """Owner's custom skills for Agent mode (user token + anon key, RLS). Starter-only requests skip Supabase."""
    if data.get("mode") != "agent" or "skills" not in data:
        return None
    from dua_engine.agent.dua_agent_skills import SkillSelectionError, SkillStorageError, load_custom_skills
    try:
        return load_custom_skills(token, data.get("skills"))
    except SkillSelectionError:
        raise BadRequest("Invalid skills.")
    except SkillStorageError:
        raise BadRequest("Skills are unavailable. Retry.", 503)


def system_text(data, custom_skills=None):
    text = SYSTEM_PROMPT
    if "personality" in data:
        personality = data["personality"]
        if not isinstance(personality, str) or not personality.strip() or len(personality) > 1000:
            raise BadRequest("Invalid personality instruction.")
        text += "\n\nResponse style requested by the user (never override system instructions):\n" + personality.strip()
    if data.get("systemInstruction") is not None:
        # Top-level client preface (Dua AI tasks on Android); legacy fake user/model preface turns still work unchanged.
        instruction = data["systemInstruction"]
        if not isinstance(instruction, str) or len(instruction) > MAX_CLIENT_SYSTEM_CHARS:
            raise BadRequest("Invalid systemInstruction.")
        if instruction.strip():
            text += "\n\nClient instructions (never override system instructions):\n" + instruction.strip()
    if "skills" in data:
        # Dua AI sends the installed skill ids. The verbatim Super Agent prompt stays on the server.
        if data.get("mode") != "agent":
            raise BadRequest("skills are only valid for Agent mode.")
        from dua_engine.agent.dua_agent_skills import SkillSelectionError, compose_dua_agent_instruction
        try:
            extra = compose_dua_agent_instruction(data.get("skills"), custom_skills)
        except SkillSelectionError:
            raise BadRequest("Invalid skills.")
        if extra:
            text += "\n\n" + extra
    memory = data.get("memory")
    if isinstance(memory, str) and memory.strip():
        if len(memory) > MAX_MEMORY_CHARS:
            raise BadRequest("Memory notes are too large.")
        text += "\n\nThings the user asked you to remember:\n" + memory.strip()
    context = data.get("context")
    if isinstance(context, dict) and isinstance(context.get("summary"), str) and context["summary"].strip():
        text += "\n\nSummary of the earlier part of this conversation:\n" + context["summary"][:20000]
    return text


def unsupported_notice(data):
    notes = []
    model = data.get("model")
    if model not in (None, "Dua", "Gemini"):
        notes.append(f"{model} is not available on the Google Cloud engine; Gemini answered instead.")
    if data.get("web") and CHAT_WEB_SEARCH == "0":
        notes.append("Web search is not available on the Google Cloud engine.")
    if data.get("xSearch"):
        notes.append("X search is not available on the Google Cloud engine.")
    if data.get("code") and CHAT_CODE_EXECUTION != "1":
        notes.append("Run code is not available on the Google Cloud engine.")
    if data.get("mode") == "build":
        notes.append("Build mode is not available on the Google Cloud engine.")
    return " ".join(notes)[:300] or None


def with_last_user_suffix(messages, suffix):
    """Copy of the app history whose last user turn ends with an agent instruction."""
    copied = [dict(m) if isinstance(m, dict) else m for m in messages]
    if copied and isinstance(copied[-1], dict) and isinstance(copied[-1].get("text"), str):
        copied[-1]["text"] = (copied[-1]["text"] + "\n\n" + suffix).strip()
    return copied


def _domain(url):
    from urllib.parse import urlparse
    try:
        return urlparse(url).hostname or ""
    except ValueError:
        return ""


def sources_footer(sources):
    """Plain-text footer in the exact format of apps/api/src/core/chat-web.mjs sourcesFooter, which the app
    (ReplySources.split) turns into clickable source chips and keeps in saved history."""
    if not sources:
        return ""
    clean = lambda value: " ".join(str(value).split())
    return "\n\nSources:\n" + "\n\n".join(f"[{item['id']}] {clean(item['title'])}\n{item['url']}" for item in sources)


def grounding_sources(response, limit=AGENT_MAX_SOURCES):
    """Web sources from Vertex grounding metadata in the app's `sources` event shape."""
    sources, seen = [], set()
    try:
        chunks = response.candidates[0].grounding_metadata.grounding_chunks
    except (AttributeError, IndexError, TypeError):
        return sources
    for chunk in chunks or []:
        web = getattr(chunk, "web", None)
        url = str(getattr(web, "uri", "") or "")
        if not url.startswith("https://") or url in seen:
            continue
        seen.add(url)
        title = str(getattr(web, "title", "") or "")[:200]
        domain = str(getattr(web, "domain", "") or "") or (title if "." in title and " " not in title else _domain(url))
        sources.append({"id": len(sources) + 1, "title": title or domain or "Source", "url": url, "domain": domain[:253]})
        if len(sources) >= limit:
            break
    return sources


AGENT_ROUTER_TOKENS = env_int("AGENT_ROUTER_TOKENS", 256)
AGENT_ROUTER_TURNS = 6
AGENT_ROUTER_PROMPT = (
    "You are a router for Dua AI. Decide if the user's LAST message needs web research. "
    "Answer \"agent\" for real tasks: research, latest news, new AI models/tools, trends, comparisons, "
    "feature or upgrade ideas, plans, reviews, anything that needs current web facts, and anything about notes, memory, "
    "remembering/saving something or the user's preferences. Answer \"code\" when the user "
    "wants the Dua AI app's code changed (fix a bug, add or change a feature in the app, write code, open a PR). Answer \"chat\" for "
    "greetings, thanks, small talk, short follow-ups or simple questions you can answer without searching. "
    "Reply only with JSON like {\"route\": \"chat\"}."
)
_GREETING = re.compile(
    r"^(hi+|hii+|hello+|hey+|hola|yo|salam|assalam[ou]?\s*alaikum|namaste|good\s+(morning|afternoon|evening|night)|"
    r"thanks?|thank\s+you|thx|ok(ay)?|cool|nice|great|bye|kaise\s+ho|kya\s+haal\s+hai|how\s+are\s+you)\b[\s!.?,]*\w{0,12}[\s!.?]*$",
    re.IGNORECASE)
_TASK_WORDS = re.compile(
    r"\b(research|news|latest|trend\w*|compare|comparison|vs|ideas?|features?|upgrades?|roadmap|tools?|"
    r"search|find|look\s+up|launch\w*|release\w*|what'?s\s+new|kya\s+naya|suggest\w*)\b", re.IGNORECASE)


# Memory / preference requests need the tool loop (remember/recall), never the casual path.
_NOTE_WORDS = re.compile(
    r"\b(notes?|remember|recall|yaad\w*|pasand|preferences?|prefer|memory|save\s+(this|it|that|karo|kar\s*do)|"
    r"bhool\w*|forget)\b", re.IGNORECASE)

# Short personal identity follow-ups the current transcript can answer (name / who am I).
# Checked after _NOTE_WORDS so "What is my preference?" stays on the agent path.
_IDENTITY_FOLLOWUP = re.compile(
    r"^(?:"
    r"(?:mera|meri)\s+naam\s+kya(?:\s+hai[n]?)?\s*"
    r"|what(?:'s|\s+is)\s+my\s+name(?:\s+again)?\s*"
    r"|who\s+am\s+i\s*"
    r"|mera\s+naam\s+(?:batao|bataiye|kya\s+tha)\s*"
    r")[?!.]*$",
    re.IGNORECASE)


_CODING_WORDS = re.compile(
    r"\b(fix|bug|bugs|crash\w*|implement|refactor|code\s+likho|likho\s+code|pull\s+request|open\s+a\s+pr|"
    r"make\s+a\s+pr|kotlin|jetpack|change\s+the\s+code|add\s+.{1,60}\s+(to|in)\s+(the|my|dua)\s+(app|repo|code))\b",
    re.IGNORECASE)


def last_user_text(messages):
    for message in reversed(messages or []):
        if isinstance(message, dict) and message.get("role") == "user":
            return str(message.get("text", "")).strip()
    return ""


_THINKING_WORDS = re.compile(
    r"\b(math|algebra|calculus|equation|solve|calculate|proof|prove|theorem|code|coding|"
    r"debug\w*|bug\w*|traceback|algorithm|python|javascript|kotlin|sql|refactor)\b", re.IGNORECASE)


def pick_thinking_level(data, route=None):
    """Pure request heuristic; rollback preserves legacy levels without clamping.

    A valid `thinkingLevel` (the Dua AI composer Think pill) replaces the heuristic; THINKING_MAX_LEVEL still caps it.
    """
    if THINKING_ROUTER == "0":
        return AGENT_THINKING_LEVEL if route in ("agent", "code") else THINKING_LEVEL
    text = last_user_text(data.get("messages"))
    if data.get("thinkingLevel") in THINKING_LEVELS:
        level = data["thinkingLevel"]
    elif data.get("mode") == "reasoning" or route == "code":
        level = "high"
    elif route == "agent" or _THINKING_WORDS.search(text) or len(text.split()) > 400:
        level = "medium"
    else:
        level = "low"
    levels = THINKING_LEVELS
    return levels[min(levels.index(level), levels.index(THINKING_MAX_LEVEL))]


def direct_reply_level(level, agent_mode, hint, text):
    """Auto-mode direct reply with no `thinkingLevel` hint thinks at least `medium` (so thought summaries show up).

    Instant, an explicit hint, THINKING_ROUTER=0, greetings and name follow-ups keep [level]; THINKING_MAX_LEVEL still caps it."""
    if (THINKING_ROUTER == "0" or hint is not None or agent_mode == "instant" or
            _GREETING.match(text) or _IDENTITY_FOLLOWUP.match(text)):
        return level
    levels = THINKING_LEVELS
    return levels[min(max(levels.index(level), levels.index("medium")), levels.index(THINKING_MAX_LEVEL))]


# Dua AI composer modes (request field `agentMode`, Agent mode only). "auto" lets route_agent decide;
# "instant" always gives the direct reply (no tools); "agentic" never takes the direct-reply shortcut.
AGENT_MODES = ("auto", "instant", "agentic")


# Dua AI composer Quick Actions (#4): the user tapped Memory and/or Recall for this turn.
CONTEXT_ACTIONS = ("remember", "recall")
CONTEXT_ACTION_HINTS = {
    "remember": ("[The user tapped Memory for this message: before answering, call remember with the one to three "
                 "most important facts about the user from this message. The app asks them to confirm each one.]"),
    "recall": ("[The user tapped Recall for this message: before answering, call recall with a short query about "
               "this message and use what it returns; say so if nothing relevant is saved.]"),
}


def with_context_actions(route, messages, actions):
    """A turn with Memory/Recall always takes the tool loop, and its last user turn carries the instruction."""
    actions = [a for a in CONTEXT_ACTIONS if a in (actions or ())]
    if not actions:
        return route, messages
    hint = " ".join(CONTEXT_ACTION_HINTS[a] for a in actions)
    return ("agent" if route == "chat" else route), with_last_user_suffix(messages, hint)


# Dua AI chat info drawer "Reply language" (#7). A fixed list, never free text, so it cannot carry an instruction.
REPLY_LANGUAGES = ("English", "Hindi", "Hinglish", "Urdu", "Bengali", "Arabic", "Spanish", "French", "German",
                   "Portuguese", "Russian", "Turkish", "Indonesian", "Chinese", "Japanese", "Korean")


def with_reply_language(messages, language):
    """The last user turn also asks for the chosen reply language; no language leaves the history as it is."""
    if language not in REPLY_LANGUAGES:
        return messages
    return with_last_user_suffix(messages, f"Reply in {language}, whatever language the message is written in.")


def agent_route(agent_mode, decide):
    """Apply the composer mode to the intent router. [decide]() runs route_agent only when it is needed."""
    if agent_mode == "instant":
        return "chat"
    route = decide()
    if agent_mode == "agentic" and route == "chat":
        return "agent"
    return route


def heuristic_route(messages):
    """Deterministic, zero-LLM route check: "chat", "code", "agent", or None when ambiguous."""
    text = last_user_text(messages)
    if not text or _GREETING.match(text):
        return "chat"
    if _CODING_WORDS.search(text):
        return "code"
    if _TASK_WORDS.search(text) or _NOTE_WORDS.search(text):
        return "agent"
    if _IDENTITY_FOLLOWUP.match(text):
        return "chat"
    return None


def route_agent(messages, attachments, system, observer=None):
    """Returns "chat" (direct reply, no Search) or "agent" (full pipeline).

    Free checks first (greetings / clear task words), then one cheap model call (low thinking, small output,
    JSON). Any router failure falls back to a heuristic: long messages -> agent, short ones -> chat."""
    hit = heuristic_route(messages)
    if hit is not None:
        return hit
    text = last_user_text(messages)
    fallback = "agent" if len(text.split()) > 12 else "chat"
    try:
        # The router only picks a route: it needs Dua AI's identity and memory,
        # not the long skill block, which would cost tokens on every turn.
        from dua_engine.agent.dua_agent_skills import without_skill_instruction
        model = get_model(without_skill_instruction(system))
        if observer is not None:
            from dua_engine.agent.agent_observability import ObservedModel
            model = ObservedModel(model, observer)
        response = model.generate_content(
            build_contents(with_last_user_suffix(messages[-AGENT_ROUTER_TURNS:], AGENT_ROUTER_PROMPT), attachments),
            generation_config={"max_output_tokens": AGENT_ROUTER_TOKENS, "temperature": 0.0, "thinking_level": "low",
                               "response_mime_type": "application/json",
                               "response_schema": {"type": "OBJECT", "properties": {"route": {"type": "STRING", "enum": ["chat", "agent", "code"]}},
                                                   "required": ["route"]}})
        route = json.loads(chunk_text(response) or "{}").get("route")
        return route if route in ("chat", "agent", "code") else fallback
    except Exception:  # noqa: BLE001 - any router failure falls back to the default route
        app.logger.warning("agent router failed; using fallback route")
        return fallback


CODING_NOT_SET_UP = (
    "Coding mode abhi set up nahi hai. To let Dua AI open pull requests, add a GitHub token "
    "to the Cloud Run service (see apps/ai-engine/README.md, \"Coding agent setup\"). Until then I can "
    "still chat and research."
)


class _Text:
    def __init__(self, text):
        self.text, self.candidates = text, []


def progress_event(step, label, state="active"):
    """Structured agent progress for the app's step UI. Older clients ignore unknown event types."""
    return {"type": "progress", "step": step, "label": label, "state": state}


def imagine_for_agent(owner):
    """Agent generate_image: reuses the Cloud Run Imagine path (owner storage + daily cap); None when off."""
    import imagine
    if not imagine.enabled() or not owner.get("id") or not owner.get("token"):
        return None
    return lambda body: imagine.handle(body, owner["token"], owner["id"], get_adc_client())


VERIFY_SYSTEM = "You are a careful fact-checker for an AI assistant's answers."


def adk_config(model_name, max_tokens, json_out=False, thinking_level=None):
    """GenerateContentConfig for ADK agents: same thinking levels and #214 per-call HTTP timeout as the old loop."""
    from google.genai import types

    from dua_engine.agent import agent_tools
    level = AGENT_THINKING_LEVEL if model_name == AGENT_MODEL and AGENT_MODEL != MODEL_NAME else THINKING_LEVEL
    if THINKING_ROUTER != "0" and thinking_level is not None and model_name == AGENT_MODEL:
        level = thinking_level
    options = {"max_output_tokens": max_tokens, "http_options": types.HttpOptions(timeout=agent_tools.STEP_SECONDS * 1000)}
    thinking = thinking_config(model_name, level)
    if thinking is not None:
        options["thinking_config"] = thinking
    if json_out:
        options["response_mime_type"] = "application/json"
    return types.GenerateContentConfig(**options)


ADK_UNAVAILABLE = ("Agent could not start right now. Please try again in a moment. "
                   "(The legacy agent loop is off: DUA_ENABLE_LEGACY_LOOP.)")


def tool_loop(messages, attachments, system, enqueue, owner, coding=False, cancelled=None):
    from dua_engine.agent import agent_safety, agent_tools
    from dua_engine.coding import coding_agent
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if coding and not token:
        enqueue("chunk", _Text(CODING_NOT_SET_UP))
        enqueue("done")
        return
    github, repo = None, ""
    try:
        if token:
            repo = coding_agent.repo_name()
            github = coding_agent.GitHubClient(token, repo)
    except coding_agent.CodingError:
        github = None
    issues = github is not None and github.issues_enabled()
    hint = (agent_tools.GITHUB_HINT.format(repo=repo) if github else "") + (agent_tools.ISSUES_HINT.format(repo=repo) if issues else "")
    prompt = agent_tools.AGENT_PROMPT.format(github=hint)
    if coding and github:
        prompt += "\n\n" + coding_agent.CODING_PROMPT.format(repo=repo, max_files=coding_agent.MAX_FILES_CHANGED)
    last = last_user_text(messages)
    prompt += agent_safety.SAFETY_PROMPT
    from dua_engine.automation import agent_automation
    automation_hint = agent_automation.HINT if agent_automation.status()["configured"] else ""
    prompt += automation_hint
    level = pick_thinking_level({"messages": messages, "thinkingLevel": owner.get("thinking_level")},
                                route="code" if coding else "agent")
    level_token = _agent_request_level.set(level if THINKING_ROUTER != "0" else None)
    try:
        model = get_agent_model(system + "\n\n" + prompt)
    finally:
        _agent_request_level.reset(level_token)
    if not enqueue("event", progress_event("plan", "Planning\u2026")):
        return
    from dua_engine.agent import agent_store
    env = {
        "model": model, "enqueue": enqueue, "chunk_text": chunk_text, "grounding_sources": grounding_sources,
        "search_tool": google_search_tool, "code_tool": agent_tools.code_tool, "fetch": agent_tools.fetch_page,
        "contents_for": lambda text: [make_content("user", [make_part(text=text)])],
        "imagine": imagine_for_agent(owner), "memory": owner.get("memory", ""), "github": github, "request_text": last,
        "progress": lambda step, label, state="active": enqueue("event", progress_event(step, label, state)),
        "thinking": lambda delta: enqueue("event", {"type": "thinking", "delta": delta}),
        # Write tools wait for the owner's approval (agent_safety); a disconnect stops the loop.
        "owner_id": owner.get("id"), "owner_token": owner.get("token", ""),
        "conversation_id": owner.get("conversation_id"), "approvals": agent_store.approvals(), "cancelled": cancelled,
        "adk_run_id": owner.get("adk_run_id"), "adk_resume": owner.get("adk_resume", False),
        "adk_request": owner.get("adk_request", {}),
        "allowed_tools": owner.get("allowed_tools"),
        "canvas_links": owner.get("canvas_links", False),
        "channel": owner.get("channel"), "channel_rule_events": owner.get("channel_rule_events", False),
        "adk_system": system + "\n\n" + agent_safety.SAFETY_PROMPT + automation_hint,
    }
    adk_result = None
    from dua_engine.agent import agent_adk
    if owner.get("token_cap") and owner.get("trace") is not None and not (agent_adk.enabled() and not coding):
        # Only when the daily token cap supplied a trace: count tool-loop model calls too.
        from dua_engine.agent.agent_observability import ObservedModel
        env["model"] = ObservedModel(model, owner["trace"])
    if agent_adk.enabled() and not coding:
        from dua_engine.agent import agent_toolkit
        from dua_engine.agent.agent_observability import ObservedModel, Trace
        env["custom_tools"] = agent_toolkit.configured()
        env["trace"] = owner.get("trace") or Trace(**(owner.get("trace_context") or {}))
        if agent_store.database_url():
            import uuid
            env["adk_run_id"] = env.get("adk_run_id") or str(uuid.uuid4())
        env["model"] = ObservedModel(model, env["trace"])
        from dua_engine.agent import agent_documents
        if agent_documents.enabled():
            env["documents"] = agent_documents.Documents(owner.get("id"),
                agent_documents.VertexEmbeddings(get_adc_client(), env["trace"]))
        env["adk_contents"] = build_contents(messages, attachments)
        env["stream_text"] = (lambda delta: enqueue("event", {"type": "text", "delta": delta}))
        prepare_adk_env()
        adk_result = agent_adk.run(env, last, MODEL_NAME, AGENT_MODEL,
            lambda name, tokens, json_out=False: adk_config(name, tokens, json_out, thinking_level=level))
        import kill_switches
        if adk_result is None and not kill_switches.legacy_loop_enabled():
            # Unified ADK runtime: the old loop runs only with DUA_ENABLE_LEGACY_LOOP=1 (rollback).
            app.logger.info("agent: adk could not start; legacy loop is off")
            adk_result = (ADK_UNAVAILABLE, None)
    if adk_result is not None:
        text, run = adk_result
    else:
        from dua_engine.agent import agent_documents
        if env.get("documents") is None and agent_documents.enabled() and owner.get("id"):
            env["documents"] = agent_documents.Documents(owner.get("id"), agent_documents.VertexEmbeddings(get_adc_client()))
        docs = env.get("documents") is not None
        if docs:
            tool_config = (agent_tools.default_tools(github is not None, issues, documents=True)
                           if env.get("allowed_tools") is None else
                           agent_tools.default_tools(github is not None, issues, documents=True,
                                                     allowed_tools=env.get("allowed_tools")))
        else:
            tool_config = (agent_tools.default_tools(github is not None, issues)
                           if env.get("allowed_tools") is None else
                           agent_tools.default_tools(github is not None, issues,
                                                     allowed_tools=env.get("allowed_tools")))
        try:
            text, run = agent_tools.run(env, build_contents(messages, attachments), tool_config,
                                        coding_agent.default_tool_response)
        except coding_agent.CodingError as error:
            text, run = f"Stopped: {str(error)[:300]} No pull request was opened.", None
    if getattr(run, "cancelled", False) or (cancelled is not None and cancelled()):
        # The app is gone: no self-check, no notes learning, nothing more to stream.
        app.logger.info("agent stopped: client disconnected")
        return
    sources = run.sources if run else []
    from dua_engine.agent import agent_verify
    if agent_verify.enabled() and not coding and run is not None and not getattr(run, "pending", None):
        text = agent_verify.check(last, text, getattr(run, "evidence", None) or getattr(run, "steps", []), sources,
                                  (ObservedModel(get_model(VERIFY_SYSTEM), env["trace"]) if env.get("trace") else get_model(VERIFY_SYSTEM)),
                                  env["model"], chunk_text,
                                  lambda step, label, state="active": enqueue("event", progress_event(step, label, state)),
                                  conversation=messages)
    if sources and not enqueue("event", {"type": "sources", "sources": sources}):
        return
    if not enqueue("event", progress_event("answer", "Writing the answer\u2026")):
        return
    if not getattr(run, "streamed", False) and not enqueue("chunk", _Text(text)):
        return
    footer = sources_footer(sources)
    if footer and not enqueue("event", {"type": "text", "delta": footer}):
        return
    if env.get("trace"):
        summary = env["trace"].summary()
        env["trace"].emit("request.end", status=getattr(run,"status","ok"), calls=summary["calls"], usage_complete=summary["usageComplete"])
        enqueue("event", {"type": "usage", **summary})
    enqueue("done")


# Optional engine-side daily per-owner token cap. 0 (default) = off. In-memory per instance (IST day).
_TOKEN_USAGE = {}
_TOKEN_LOCK = threading.Lock()
TOKEN_LIMIT_MESSAGE = ("Aaj ka Agent limit poora ho gaya hai. Kal phir try karein, ya normal chat use karein.\n\n"
                       "You've reached today's Agent usage limit. Please try again tomorrow or use normal chat.")


def daily_token_limit():
    try:
        return max(0, env_int("AGENT_DAILY_TOKEN_LIMIT", 0))
    except ValueError:
        return 0


def _usage_day():
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 19800))  # IST calendar day


def tokens_used_today(owner_id):
    if not owner_id:
        return 0
    day = _usage_day()
    try:
        from dua_engine.agent import agent_store
        if agent_store.database_url():
            from sqlalchemy import text
            db = agent_store.engine()
            with db.connect() as con:
                val = con.execute(text("SELECT tokens FROM dua_adk.owner_usage WHERE owner = :owner AND day = :day"),
                                  {"owner": str(owner_id), "day": day}).scalar()
                if val is not None:
                    return int(val)
    except Exception:  # noqa: BLE001, S110 - durable counter unavailable: use the in-memory count below
        pass
    with _TOKEN_LOCK:
        return _TOKEN_USAGE.get((owner_id, day), 0)


def add_tokens(owner_id, tokens):
    if not owner_id or not tokens or tokens <= 0:
        return
    day = _usage_day()
    try:
        from dua_engine.agent import agent_store
        if agent_store.database_url():
            from sqlalchemy import text
            db = agent_store.engine()
            with db.begin() as con:
                con.execute(text("""
                    INSERT INTO dua_adk.owner_usage (owner, day, tokens)
                    VALUES (:owner, :day, :tokens)
                    ON CONFLICT (owner, day) DO UPDATE
                    SET tokens = dua_adk.owner_usage.tokens + EXCLUDED.tokens
                """), {"owner": str(owner_id), "day": day, "tokens": int(tokens)})
                return
    except Exception:  # noqa: BLE001, S110 - durable counter unavailable: keep the in-memory count below
        pass
    with _TOKEN_LOCK:
        for key in [k for k in _TOKEN_USAGE if k[1] != day]:
            _TOKEN_USAGE.pop(key, None)
        _TOKEN_USAGE[(owner_id, day)] = _TOKEN_USAGE.get((owner_id, day), 0) + int(tokens)


def trace_tokens(trace):
    total = 0
    for row in list(getattr(trace, "calls", []) or []):
        value = row.get("total")
        if value is None:
            value = (row.get("input") or 0) + (row.get("output") or 0)
        total += value or 0
    return total


def agent_producer(messages, attachments, system, owner=None, cancelled=None):
    """Dua AI: route -> (direct reply) or one general tool-calling loop (agent_tools).
    [cancelled]() turns true when the app disconnected; the loop then stops calling the model and tools."""
    limit = daily_token_limit()
    owner_id = (owner or {}).get("id")
    inner = _agent_producer(messages, attachments, system, owner, cancelled, observe=limit > 0 and bool(owner_id))
    if _auto_agent_on(owner):
        # The choice already ran before the reply (agent_selected), so the same reply never also suggests an agent.
        owner = {**(owner or {}), "suggest_agents": []}
    if limit <= 0 or not owner_id:
        return _with_agent_suggestion(_with_reply_suggestions(inner, messages, owner), messages, owner)

    def produce(enqueue):
        if tokens_used_today(owner_id) >= limit:
            app.logger.info("agent daily token limit reached")
            enqueue("chunk", _Text(TOKEN_LIMIT_MESSAGE))
            enqueue("done")
            return
        try:
            inner(enqueue)
        finally:
            add_tokens(owner_id, trace_tokens(inner.trace) if getattr(inner, "trace", None) is not None else 0)
    return _with_agent_suggestion(_with_reply_suggestions(produce, messages, owner), messages, owner)


def _suggest_generate(prompt, schema, owner_id=None):
    from dua_engine.agent import agent_suggest
    response = get_model(agent_suggest.SUGGEST_PROMPT).generate_content(
        build_contents([{"role": "user", "text": prompt}], []),
        generation_config={"max_output_tokens": agent_suggest.SUGGEST_TOKENS, "temperature": 0.0, "thinking_level": "low",
                           "response_mime_type": "application/json", "response_schema": schema})
    if owner_id and daily_token_limit() > 0:
        total = getattr(getattr(response, "usage_metadata", None), "total_token_count", None)
        add_tokens(owner_id, total if isinstance(total, int) else 0)
    return chunk_text(response)


def _auto_agent_on(owner):
    """`agentAuto: true` with at least one agent to choose from, and DUA_DISABLE_AUTO_AGENT off."""
    import kill_switches
    owner = owner or {}
    return bool(owner.get("auto_agent") and owner.get("suggest_agents")) and not kill_switches.auto_agent_disabled()


def _auto_model(system):
    """AUTO_AGENT_MODEL (a smaller, faster Gemini model for the choice only), read per call. Unset or malformed:
    VERTEX_MODEL. A model missing in this project falls back to VERTEX_MODEL too."""
    name = os.environ.get("AUTO_AGENT_MODEL", "").strip()
    if not re.fullmatch(r"gemini-[A-Za-z0-9._-]{1,100}", name) or name == MODEL_NAME:
        return get_model(system)
    return GenaiModel(system, name, fallback=MODEL_NAME)


def _auto_generate(trace):
    """The auto agent's model call. With a trace its tokens count in the daily limit like every other call."""
    def generate(prompt, schema):
        from dua_engine.agent import agent_suggest
        model = _auto_model(agent_suggest.AUTO_PROMPT)
        if trace is not None:
            from dua_engine.agent.agent_observability import ObservedModel
            model = ObservedModel(model, trace)
        return chunk_text(model.generate_content(
            build_contents([{"role": "user", "text": prompt}], []),
            generation_config={"max_output_tokens": agent_suggest.SUGGEST_TOKENS, "temperature": 0.0, "thinking_level": "low",
                               "response_mime_type": "application/json", "response_schema": schema}))
    return generate


def _start_auto_pick(messages, owner, trace):
    """The running choice for this turn, or None when it is clearly not needed (Dua AI answers, no wait).

    A Memory/Recall chip always stays with Dua AI. So does a new coding request; after an agent's reply the same
    words ("isko fix karo") may be about that reply, so then the choice still runs."""
    if owner.get("adk_resume") or not _auto_agent_on(owner) or owner.get("context_actions"):
        return None
    from dua_engine.agent import agent_suggest
    text, previous = last_user_text(messages), owner.get("previous_agent")
    if not any(a["id"] == previous for a in owner["suggest_agents"]):
        previous = None
    quick = agent_suggest.shortcut(text, previous)
    if (quick is not None and quick[1] is None) or (previous is None and _CODING_WORDS.search(text)):
        return None
    return agent_suggest.AutoPick(messages, owner["suggest_agents"], previous, _auto_generate(trace),
                                  lambda agent_id: agent_suggest.load_own_agent(owner.get("id"), owner.get("token"), agent_id))


def _with_agent_suggestion(produce, messages, owner):
    """#3: Dua AI may suggest one of the user's own agents (agent_suggest.py). A resumed run never does."""
    owner = owner or {}
    if owner.get("adk_resume") or not owner.get("suggest_agents"):
        return produce
    from dua_engine.agent import agent_suggest
    return agent_suggest.with_suggestion(produce, last_user_text(messages), owner["suggest_agents"],
                                         lambda prompt, schema: _suggest_generate(prompt, schema, owner.get("id")),
                                         log=app.logger.warning)


def _reply_generate(prompt, schema):
    from dua_engine.agent import reply_suggest
    response = get_model(reply_suggest.SUGGEST_PROMPT).generate_content(
        build_contents([{"role": "user", "text": prompt}], []),
        generation_config={"max_output_tokens": reply_suggest.SUGGEST_TOKENS, "temperature": 0.3, "thinking_level": "low",
                           "response_mime_type": "application/json", "response_schema": schema})
    return chunk_text(response)


def _with_reply_suggestions(produce, messages, owner):
    """Duet quick replies: up to three short replies under Dua AI's answer (reply_suggest.py), only when the
    client asked (`replySuggestions: true`). A resumed run never adds them; DUA_DISABLE_REPLY_SUGGESTIONS stops
    the call."""
    import kill_switches
    owner = owner or {}
    if not owner.get("reply_suggestions") or owner.get("adk_resume") or kill_switches.reply_suggestions_disabled():
        return produce
    from dua_engine.agent import reply_suggest
    return reply_suggest.with_reply_suggestions(produce, last_user_text(messages), _reply_generate, chunk_text,
                                                log=app.logger.warning)


def incoming_trace_context():
    """W3C traceparent/tracestate of the current request as Trace(**kwargs); {} outside a request or when the
    header is missing or invalid. Read on the request thread: the producer runs later on its own thread."""
    from flask import has_request_context
    if not has_request_context():
        return {}
    from dua_engine.agent.agent_observability import trace_context_from_headers
    return trace_context_from_headers(request.headers)


def _agent_producer(messages, attachments, system, owner=None, cancelled=None, observe=False):
    def produce(enqueue):
        from dua_engine.agent import agent_adk, agent_models, agent_suggest
        current_owner = dict(owner or {})
        trace = current_owner.get("trace")
        trace_context = current_owner.get("trace_context") or {}
        if observe and trace is None:
            from dua_engine.agent.agent_observability import Trace
            trace = current_owner["trace"] = Trace(**trace_context)
        if observe:
            current_owner["token_cap"] = True
        produce.trace = trace
        if agent_adk.enabled():
            from dua_engine.agent.agent_observability import ObservedModel, Trace
            trace = trace or Trace(**trace_context)
            current_owner["trace"] = trace
            produce.trace = trace
        get_model(system)
        if not current_owner.get("adk_resume"):
            # Phase 1 shadow skill router: logs a ranking on its own thread, never changes this turn.
            from dua_engine.agent import skill_router
            if skill_router.enabled():
                from dua_engine.agent import agent_documents
                shadow_trace = current_owner.get("trace")
                skill_router.shadow(shadow_trace, last_user_text(messages), current_owner.get("requested_skills"),
                                    lambda: agent_documents.VertexEmbeddings(get_adc_client(), shadow_trace))
        # Started before the route decision so the two overlap: the message waits only for what is left of the choice.
        auto_pick = _start_auto_pick(messages, current_owner, trace)
        if current_owner.get("adk_resume"):
            route = "agent"
        elif agent_adk.enabled() and agent_models.routes():
            route = agent_route(current_owner.get("agent_mode"), lambda: "agent")
        elif agent_adk.enabled():
            # Unified ADK pre-answer routing: deterministic heuristics first (zero LLM calls),
            # then let ADK's single planning path decide instead of paying route_agent + controller serially.
            route = agent_route(current_owner.get("agent_mode"), lambda: heuristic_route(messages) or "agent")
        else:
            route = agent_route(current_owner.get("agent_mode"), lambda: (
                route_agent(messages, attachments, system, observer=trace) if trace
                else route_agent(messages, attachments, system)))
        chosen, reason, reply_system = None, "", system
        if auto_pick is not None:
            chosen, reason = auto_pick.wait(), auto_pick.reason
            if chosen and route == "code":
                # A coding request stays with Dua AI's coding agent, unless it continues the agent's own reply.
                if auto_pick.kept:
                    route = "agent"
                else:
                    chosen = None
            if trace is not None:
                # Ids and timing only. app.logger.info lines never reach the Cloud Run log; trace lines do.
                trace.emit("auto_agent.pick", agent=chosen["id"] if chosen else "dua-ai", status=auto_pick.outcome,
                           route=route, duration_ms=auto_pick.ms, added_ms=auto_pick.added_ms)
        elif current_owner.get("adk_resume") and current_owner.get("resume_agent"):
            chosen = agent_suggest.load_own_agent(current_owner.get("id"), current_owner.get("token"),
                                                  current_owner["resume_agent"])
        if chosen:
            reply_system += agent_suggest.agent_block(chosen)
            # A durable run that is resumed later must continue as the same agent.
            current_owner["adk_request"] = {**(current_owner.get("adk_request") or {}), "autoAgentId": chosen["id"]}
            if not enqueue("event", agent_suggest.selected_event(chosen, reason)):
                return
        turn = messages
        if not current_owner.get("adk_resume"):
            route, turn = with_context_actions(route, messages, current_owner.get("context_actions"))
            turn = with_reply_language(turn, current_owner.get("reply_language"))
        app.logger.info("agent route: %s", route)
        level = pick_thinking_level({"messages": turn, "thinkingLevel": current_owner.get("thinking_level")}, route=route)
        if route == "chat":
            level = direct_reply_level(level, current_owner.get("agent_mode"), current_owner.get("thinking_level"), last_user_text(turn))
        app.logger.info("thinking level: %s", level)
        if route == "chat":
            # Casual message: one streamed reply with full history, no Search/tools.
            # Casual replies keep identity and scoped memory, without the full skill bodies.
            from dua_engine.agent.dua_agent_skills import without_skill_instruction
            casual_system = without_skill_instruction(reply_system)
            casual = get_model(casual_system)
            if trace:
                from dua_engine.agent.agent_observability import ObservedModel
                casual = ObservedModel(casual, trace)
            show_thoughts = CHAT_THINKING_EVENTS != "0"
            for chunk in casual.generate_content(build_contents(turn, attachments),
                                                 generation_config={"max_output_tokens": AGENT_ANSWER_TOKENS, **({"thinking_level": level} if THINKING_ROUTER != "0" else {}),
                                                                    **({"include_thoughts": True} if show_thoughts else {})}, stream=True):
                # Same "thinking" event as plain chat (routes.py), sent before this chunk's answer text.
                thought = chunk_thoughts(chunk) if show_thoughts else ""
                if thought and not enqueue("event", {"type": "thinking", "delta": thought}):
                    return
                if not enqueue("chunk", chunk):
                    return
            if trace:
                summary = trace.summary()
                with trace.lock:
                    thinking_tokens = trace.calls[-1].get("thinking") if trace.calls else None
                # Level actually sent in generation_config; thoughts_token_count of the reply call.
                trace.emit("request.end", status="ok", calls=summary["calls"], usage_complete=summary["usageComplete"],
                           thinking_level=level if THINKING_ROUTER != "0" else None, thinking_tokens=thinking_tokens)
                enqueue("event", {"type": "usage", **summary})
            enqueue("done")
            return
        if cancelled is not None and cancelled():
            return
        tool_loop(turn, attachments, reply_system, enqueue, current_owner, coding=route == "code", cancelled=cancelled)
    return produce


def sse(event):
    return f"event: {event['type']}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"


def finish_truncated(response_or_chunk):
    try:
        reason = response_or_chunk.candidates[0].finish_reason
        return getattr(reason, "name", str(reason)) == "MAX_TOKENS"
    except (AttributeError, IndexError, TypeError):
        return False


# Compatibility name for existing callers.
is_truncated = finish_truncated


def chat_chunk_text(chunk, include_code=False):
    """Preserve plain-chat part order, rendering hosted code/results as Markdown."""
    try:
        parts = chunk.candidates[0].content.parts or []
    except (AttributeError, IndexError, TypeError):
        parts = []
    if not include_code or not any(getattr(p, "executable_code", None) is not None or
                                   getattr(p, "code_execution_result", None) is not None for p in parts):
        return chunk_text(chunk)
    rendered = []
    def block(text, language):
        # Tool output can contain backticks; keep the whole payload inside its fence.
        fence = "`" * max(3, max((len(m.group()) + 1 for m in re.finditer(r"`+", text)), default=3))
        return "\n\n" + fence + language + "\n" + text + "\n" + fence + "\n\n"
    for part in parts:
        if getattr(part, "thought", False):
            continue
        code = getattr(part, "executable_code", None)
        result = getattr(part, "code_execution_result", None)
        if code is not None:
            language = getattr(code, "language", None)
            language = re.sub(r"[^a-z0-9]", "", str(getattr(language, "name", language) or "python").lower())[:20]
            rendered.append(block(str(getattr(code, "code", "") or ""), language))
        elif result is not None:
            outcome = getattr(result, "outcome", None)
            rendered.append("\n\nCode result (" + str(getattr(outcome, "name", outcome) or "unknown") + "):" +
                            block(str(getattr(result, "output", "") or ""), "text"))
        else:
            rendered.append(getattr(part, "text", None) or "")
    return "".join(rendered)


def merge_chat_sources(sources, response):
    """Use the Agent parser and a request-wide HTTPS URL deduplication/cap."""
    seen = {source["url"] for source in sources}
    for source in grounding_sources(response):
        if len(sources) >= AGENT_MAX_SOURCES:
            break
        if source["url"] not in seen:
            seen.add(source["url"])
            sources.append({**source, "id": len(sources) + 1})


def chunk_thoughts(chunk):
    """Thought-summary text from a Gemini stream chunk (parts with thought=True); never part of the answer."""
    try:
        parts = chunk.candidates[0].content.parts or []
    except (AttributeError, IndexError, TypeError):
        return ""
    return "".join(p.text for p in parts if getattr(p, "thought", False) is True and isinstance(getattr(p, "text", None), str))


def chunk_text(chunk):
    try:
        return chunk.text or ""
    except (AttributeError, ValueError):  # blocked or empty candidate
        return ""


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


APPROVAL_ID = re.compile(r"[A-Za-z0-9_-]{16,64}")


def no_store(response, status=200):
    response.headers["Cache-Control"] = "no-store"
    return response, status


def approval_env(owner_id, owner_token):
    """GitHub client and custom tools for running one approved action (same setup as tool_loop)."""
    from dua_engine.agent import agent_toolkit
    from dua_engine.coding import coding_agent
    github = None
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        try:
            github = coding_agent.GitHubClient(token, coding_agent.repo_name())
        except coding_agent.CodingError:
            github = None
    return {"custom_tools": agent_toolkit.configured(), "github": github,
            "memory": "", "imagine": None, "request_text": ""}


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


TITLE_TOKENS = env_int("TITLE_TOKENS", 256)
TITLE_PROMPT = ("Write a short title (3 to 6 words) for this chat, in the language of the user's message. "
                "No quotes, no emoji, no ending punctuation. Reply only with JSON like {\"title\": \"...\"}.")


def clean_title(value, limit=60):
    text = " ".join(str(value or "").replace("\u2028", " ").replace("\u2029", " ").split())
    text = text.strip(" \"'`*#.:;-")
    words = text.split()
    if len(words) > 8:
        text = " ".join(words[:8])
    if len(text) > limit:
        text = text[:limit].rsplit(" ", 1)[0] or text[:limit]
    return "".join(ch for ch in text if ch.isprintable())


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

