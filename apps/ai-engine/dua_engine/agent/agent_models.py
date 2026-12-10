"""Provider routing through official ADK adapters; configuration is server-only.

ADK_MODELS_JSON: {"controller": ["gemini-..."], "helper": [...], "merger": [...]}.
3-tier cost routing (env only, each unset = the caller's default model, i.e. no change):
ADK_LITE_MODEL for fast/classifier/direct, ADK_FLASH_MODEL for helper/tool, ADK_PRO_MODEL for
controller/merger/reviewer/reviser. Precedence: ADK_MODELS_JSON route > tier env > caller default.
Non-Gemini routes use ADK's LiteLlm adapter (optional requirements-adapters.txt).
FallbackModel preserves the SDK's no-fallback-after-first-stream-event rule.
"""
import json
import logging
import os
import re
import threading

ROLES = {'controller', 'helper', 'merger'}
PROVIDERS = ('openai/', 'anthropic/', 'ollama/', 'ollama_chat/', 'vllm/', 'openrouter/')

TIER_FAST = "fast"
TIER_FRONTIER = "frontier"

DEFAULT_FAST_MODEL = "gemini-3.8-flash"
DEFAULT_FRONTIER_MODEL = "gemini-4-argon"

_FAST_TASKS = {"title", "mention", "memory_extraction", "tagging", "summary_short"}
_FRONTIER_TASKS = {"revise", "coding", "agent_loop", "pr_review", "deep_analysis"}

_FRONTIER_KEYWORDS = re.compile(
    r"\b(pull request|create pr|git diff|refactor architecture|debug|traceback|"
    r"deep analysis|comprehensive report|prove theorem|formal proof|complex math|"
    r"/revise|revise artifact|codebase review)\b",
    re.IGNORECASE
)


def get_fast_model():
    return os.environ.get("FAST_MODEL") or os.environ.get("VERTEX_MODEL") or DEFAULT_FAST_MODEL


def get_frontier_model():
    return os.environ.get("FRONTIER_MODEL") or os.environ.get("AGENT_MODEL") or DEFAULT_FRONTIER_MODEL


def classify_complexity(data=None, mode="auto", text="", task=None):
    """Classify request complexity into 'fast' or 'frontier' tier.

    Fast/Low-Cost Tier (Gemini Flash): Title generation, @mention routing,
    short casual Q&A, memory fact extraction.
    Frontier Reasoning Tier (Gemini Pro/Claude): Multi-step mode: 'agent'
    tool loops, coding/PR tasks, Studio artifact revisions (/revise),
    and complex analysis.
    """
    if data and isinstance(data, dict):
        if not mode or mode == "auto":
            mode = data.get("mode", mode)
        if not task:
            task = data.get("task")
        if not text:
            msgs = data.get("messages")
            if isinstance(msgs, list) and msgs:
                last_msg = msgs[-1]
                if isinstance(last_msg, dict):
                    text = last_msg.get("text", "")

    task_str = str(task or "").strip().lower()
    if task_str in _FAST_TASKS:
        return TIER_FAST
    if task_str in _FRONTIER_TASKS:
        return TIER_FRONTIER

    if task_str == "revise" or (text and "/revise" in text):
        return TIER_FRONTIER

    if mode in ("agent", "build", "reasoning"):
        return TIER_FRONTIER

    if text:
        if _FRONTIER_KEYWORDS.search(text):
            return TIER_FRONTIER
        if len(text.split()) > 400:
            return TIER_FRONTIER

    return TIER_FAST


def select_semantic_model(data=None, mode="auto", text="", task=None, default_model=None):
    """Return tuple (model_name, tier) based on semantic complexity."""
    tier = classify_complexity(data=data, mode=mode, text=text, task=task)
    if default_model:
        return default_model, tier
    if tier == TIER_FRONTIER:
        return get_frontier_model(), tier
    return get_fast_model(), tier


def routes():
    raw = os.environ.get('ADK_MODELS_JSON', '').strip()
    data = json.loads(raw) if raw else {}
    if not isinstance(data, dict) or set(data) - ROLES:
        raise ValueError('ADK_MODELS_JSON must contain only controller/helper/merger routes')
    for values in data.values():
        if not isinstance(values, list) or not 1 <= len(values) <= 3 or any(
                not isinstance(v, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}',v) or '://' in v or not v.startswith(('gemini-',) + PROVIDERS) for v in values):
            raise ValueError('Each ADK route needs 1–3 explicit supported model names')
        if any(v.startswith(('ollama/', 'ollama_chat/', 'vllm/')) for v in values) and os.environ.get('ADK_ALLOW_LOCAL_MODELS') != '1':
            raise ValueError('Local model routes require ADK_ALLOW_LOCAL_MODELS=1 on the server')
    return data


def gemini_retry_enabled():
    """ADK_GEMINI_RETRY=1 (default) retries the default Gemini model on 429 RESOURCE_EXHAUSTED/5xx
    with exponential backoff + jitter (about 2s, 4s, 8s; 3 retries). 0 = plain model name (rollback)."""
    return os.environ.get('ADK_GEMINI_RETRY', '1').strip() != '0'


def gemini_with_retry(name, backoff=False):
    """backoff=False: short retry for ADK_MODELS_JSON routes (2 attempts, 0.5-2s).
    backoff=True: quota backoff for the default model (1 call + 3 retries, 2s/4s/8s with jitter, ~15s worst
    case), well inside the AGENT_ADK_SECONDS deadline that still wraps the whole run."""
    from google.adk.models import Gemini
    from google.genai import types
    if backoff:
        options = types.HttpRetryOptions(attempts=4, initial_delay=2.0, max_delay=8.0, exp_base=2.0, jitter=1.0,
                                         http_status_codes=[429, 500, 502, 503, 504])
    else:
        options = types.HttpRetryOptions(attempts=2, initial_delay=0.5, max_delay=2.0,
                                         http_status_codes=[429, 500, 502, 503, 504])
    return Gemini(model=name, retry_options=options)


TIER_LITE = "lite"
TIER_FLASH = "flash"
TIER_PRO = "pro"
TIER_ENV = {TIER_LITE: "ADK_LITE_MODEL", TIER_FLASH: "ADK_FLASH_MODEL", TIER_PRO: "ADK_PRO_MODEL"}
ROLE_TIERS = {
    "fast": TIER_LITE, "classifier": TIER_LITE, "direct": TIER_LITE,
    "helper": TIER_FLASH, "tool": TIER_FLASH,
    "controller": TIER_PRO, "merger": TIER_PRO, "reviewer": TIER_PRO, "reviser": TIER_PRO,
}
_MODEL_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}')


def tier_for(role):
    """'lite' | 'flash' | 'pro' for a known role, else None."""
    return ROLE_TIERS.get(str(role or "").strip().lower())


def tier_model(role, default):
    """The model name for role's tier from server env, or default when that tier is not configured.

    Tiers take Gemini names only (non-Gemini providers stay behind ADK_MODELS_JSON and its checks); a
    malformed value (URL, spaces, other provider) is ignored, so a typo never sends traffic anywhere new.
    """
    tier = tier_for(role)
    raw = os.environ.get(TIER_ENV[tier], "").strip() if tier else ""
    if raw and _MODEL_NAME.fullmatch(raw) and raw.startswith('gemini-'):
        return raw
    return default


def resolve(role, default, tiered=True):  # pyright: ignore[reportRedeclaration] - wrapped below by the key-mode resolve
    names = routes().get(role)
    if names is None:
        if tiered:
            default = tier_model(role, default)
        if gemini_retry_enabled() and isinstance(default, str) and default.startswith('gemini-'):
            try:
                return gemini_with_retry(default, backoff=True)
            except ImportError:  # no ADK/genai installed: keep the plain name
                return default
        return default
    from google.adk.models import FallbackModel
    models = []
    for name in names:
        if name.startswith('gemini-'):
            models.append(gemini_with_retry(name))
        else:
            from google.adk.models.lite_llm import LiteLlm
            # SDK adapters read their provider credentials/endpoints from server env.
            # No raw keys or caller-supplied base URLs enter the request contract.
            models.append(LiteLlm(model=name, num_retries=0))
    return models[0] if len(models) == 1 else FallbackModel(models=models)


def observed(model, trace):
    """Meter actual delegate attempts, including failed fallback providers.

    Streaming usage snapshots are counted once at the end of each attempt. An
    interrupted/error attempt without usage remains unknown, never zero cost.
    """
    import time
    import uuid
    from typing import Any

    from google.adk.models import BaseLlm, FallbackModel
    from google.adk.models.registry import LLMRegistry
    from pydantic import Field
    if isinstance(model,str):model=LLMRegistry.new_llm(model)
    if isinstance(model,FallbackModel):
        model.models=[observed(item,trace) for item in model.models]
        return model

    class Metered(BaseLlm):
        delegate: Any = Field(exclude=True)
        observer: Any = Field(exclude=True)

        async def generate_content_async(self,llm_request,stream=False):
            key=uuid.uuid4().hex
            started=time.monotonic()
            metadata=None
            label=self.delegate.model
            status='ok'
            self.observer.emit('provider.start',model=label)
            try:
                async for response in self.delegate.generate_content_async(llm_request,stream=stream):
                    if response.usage_metadata is not None:metadata=response.usage_metadata
                    label=response.model_version or label
                    yield response
            except BaseException:
                status='interrupted'
                raise
            finally:
                self.observer.usage(key,label,metadata)
                self.observer.emit('provider.end',model=label,status=status,
                    duration_ms=round((time.monotonic()-started)*1000))

    trace.sdk_metered=True
    return Metered(model=model.model,delegate=model,observer=trace)


def check_adapters():
    import importlib.util
    configured=routes()
    if any(not name.startswith('gemini-') for values in configured.values() for name in values):  # noqa: SIM102
        if importlib.util.find_spec('litellm') is None:
            raise ValueError('Install requirements-adapters-lock.txt for configured non-Gemini routes')
    return True


# --- GEMINI_AUTH=apikey: Vertex AI express mode with GOOGLE_API_KEY (default "adc" is the rollback) ---
_warned = []
_key_client = None
_KEY_CLIENT_LOCK = threading.Lock()


def key_mode():
    """True only for GEMINI_AUTH=apikey with GOOGLE_API_KEY set.

    A missing key logs one warning and keeps ADC; the key itself is never logged.
    """
    if os.environ.get('GEMINI_AUTH', 'adc').strip().lower() != 'apikey':
        return False
    if os.environ.get('GOOGLE_API_KEY', '').strip():
        return True
    if not _warned:
        _warned.append(1)
        logging.getLogger('dua').warning('[dua-engine] GEMINI_AUTH=apikey but GOOGLE_API_KEY is not set; using ADC')
    return False


def key_client_kwargs():
    return {'vertexai': True, 'api_key': os.environ['GOOGLE_API_KEY'].strip(), 'project': None, 'location': None}


def key_client():
    """One shared google-genai client in express mode (API key, no project/location) for chat/helpers/search."""
    global _key_client
    if _key_client is not None:
        return _key_client
    with _KEY_CLIENT_LOCK:
        if _key_client is None:
            from google import genai  # pyright: ignore[reportAttributeAccessIssue] - optional SDK, imported lazily
            _key_client = genai.Client(**key_client_kwargs())
        return _key_client


def with_key(model):
    """Key mode: make every ADK Gemini model build its client from the API key, never ADC.

    Uses ADK's own Gemini.client_kwargs (keeps its retry options and per-event-loop client cache).
    Plain "gemini-*" names become Gemini objects; FallbackModel members are updated in place.
    """
    if not key_mode():
        return model
    from google.adk.models import Gemini
    if isinstance(model, str):
        return Gemini(model=model, client_kwargs=key_client_kwargs()) if model.startswith('gemini-') else model
    if isinstance(model, Gemini):
        model.client_kwargs = {**(model.client_kwargs or {}), **key_client_kwargs()}
    for member in getattr(model, 'models', None) or ():
        with_key(member)
    return model


_resolve_routes = resolve


def resolve(role, default, tiered=True):
    return with_key(_resolve_routes(role, default, tiered=tiered))
