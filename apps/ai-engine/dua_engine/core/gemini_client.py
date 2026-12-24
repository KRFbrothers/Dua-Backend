"""Gemini/Vertex AI client setup, retry logic, GenaiModel adapter, and content/tool factories."""
import math
import os
import random

from dua_engine.agent import agent_models


def _engine():
    import app as engine
    return engine


def get_adc_client():
    """google-genai client on Vertex AI with ADC (Imagine and embeddings always use this)."""
    engine = _engine()
    if not agent_models.key_mode():
        return engine.get_client()
    if engine._adc_client is not None:
        return engine._adc_client
    with engine._CLIENT_LOCK:
        if engine._adc_client is None:
            if not engine.PROJECT_ID:
                raise RuntimeError("GOOGLE_CLOUD_PROJECT is not set")
            from google import genai  # pyright: ignore[reportAttributeAccessIssue]
            engine._adc_client = genai.Client(vertexai=True, project=engine.PROJECT_ID, location=engine.LOCATION)
    return engine._adc_client


def get_client():
    """google-genai client on Vertex AI. Location "global" uses https://aiplatform.googleapis.com.

    GEMINI_AUTH=apikey uses Vertex AI express mode with GOOGLE_API_KEY (no project/location);
    default "adc" (also the rollback) uses the service account for GOOGLE_CLOUD_PROJECT.
    """
    engine = _engine()
    if engine._client is not None:
        return engine._client
    with engine._CLIENT_LOCK:
        if engine._client is None:
            if agent_models.key_mode():
                engine._client = agent_models.key_client()
            else:
                if not engine.PROJECT_ID:
                    raise RuntimeError("GOOGLE_CLOUD_PROJECT is not set")
                from google import genai  # pyright: ignore[reportAttributeAccessIssue]
                engine._client = genai.Client(vertexai=True, project=engine.PROJECT_ID, location=engine.LOCATION)
    return engine._client


def thinking_config(model_name=None, level=None):
    """Gemini 3/4 models take thinking_level; older models keep their default thinking."""
    engine = _engine()
    if not (model_name or engine.MODEL_NAME).startswith(("gemini-3", "gemini-4")):
        return None
    from google.genai import types
    return types.ThinkingConfig(thinking_level=(level or engine.THINKING_LEVEL).upper())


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


def _retry_after_seconds(error):
    """Extracts a bounded positive integer retry delay in seconds from an upstream exception, or None."""
    candidates = []
    for attr in ("retry_after", "retry_after_seconds", "retryAfterSeconds"):
        val = getattr(error, attr, None)
        if val is not None:
            candidates.append(val)
    response = getattr(error, "response", None)
    headers = getattr(response, "headers", None)
    if headers is not None and hasattr(headers, "get"):
        header = headers.get("retry-after") or headers.get("Retry-After")
        if header is not None:
            candidates.append(header)
    valid = []
    for item in candidates:
        if isinstance(item, bool):
            continue
        try:
            num = float(item)
        except (TypeError, ValueError):
            continue
        if math.isfinite(num) and 0 < num <= 604800:
            valid.append(math.ceil(num))
    return max(valid) if valid else None


def classify_upstream_error(error):
    """Maps an upstream exception to a safe structured error record without leaking raw provider text."""
    engine = _engine()
    code = getattr(error, "code", None) or getattr(error, "status_code", None)
    text = str(error).upper()
    name = type(error).__name__.upper()
    if rate_limited_error(error):
        delay = _retry_after_seconds(error)
        info = {
            "code": "rate_limited",
            "retryable": True,
            "message": "The AI provider is temporarily rate limited. Please wait and try again.",
            "status": 429,
        }
        if delay is not None:
            info["retryAfterSeconds"] = delay
        return info
    if (
        "CONTEXT_LENGTH" in text
        or "CONTEXT LENGTH" in text
        or "MAX_TOKENS" in text
        or "TOO MANY TOKENS" in text
        or "INPUT IS TOO LONG" in text
        or "PAYLOAD SIZE EXCEEDS" in text
        or ("TOKEN" in text and any(k in text for k in ("LIMIT", "EXCEED", "TOO LONG", "MAXIMUM")))
        or ("CONTEXT" in text and any(k in text for k in ("LIMIT", "EXCEED", "TOO LONG", "WINDOW")))
    ):
        return {
            "code": "context_limit",
            "retryable": False,
            "message": "This conversation is too long for the model context limit. Start a new chat or shorten your message.",
            "status": 400,
        }
    if (
        isinstance(error, TimeoutError)
        or code in (408, 504)
        or "DEADLINE_EXCEEDED" in text
        or "DEADLINEEXCEEDED" in name
        or "TIMEOUT" in text
        or "TIMED OUT" in text
        or "TIMEOUT" in name
    ):
        return {
            "code": "timeout",
            "retryable": True,
            "message": "The AI engine timed out before completing the reply. Please try again.",
            "status": 504,
        }
    return {
        "code": "upstream_error",
        "retryable": True,
        "message": engine.GENERIC_ERROR,
        "status": 502,
    }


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
    _engine().time.sleep(delay)
    return True


class GenaiModel:
    """Small adapter with the generate_content(contents, stream, generation_config, tools) shape used here."""

    def __init__(self, system, model_name=None, thinking_level=None, fallback=None):
        engine = _engine()
        self.system = system
        self.model_name = model_name or engine.MODEL_NAME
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
        engine = _engine()
        models = engine.get_client().models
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
                self.thinking_level if engine.THINKING_ROUTER != "0" and self.routed_thinking else None)
            return call(model=self.model_name, contents=contents, config=self.config(generation_config, tools))


def get_agent_model(system_text):
    """Agent tool-loop model: AGENT_MODEL with one fallback to VERTEX_MODEL if it is missing or not permitted."""
    engine = _engine()
    level = engine._agent_request_level.get() or engine.AGENT_THINKING_LEVEL
    if engine.AGENT_MODEL == engine.MODEL_NAME and level == engine.THINKING_LEVEL:
        return engine.get_model(system_text)
    model = engine.GenaiModel(system_text, engine.AGENT_MODEL, level, fallback=engine.MODEL_NAME)
    model.routed_thinking = engine._agent_request_level.get() is not None
    return model


def get_model(system_text=None):
    """Returns one cached model adapter for this system instruction."""
    engine = _engine()
    if system_text is None:
        system_text = engine.SYSTEM_PROMPT
    with engine._MODEL_LOCK:
        model = engine._models.get(system_text)
        if model is None:
            if len(engine._models) > 32:
                engine._models.clear()
            model = engine._models[system_text] = engine.GenaiModel(system_text)
        return model


def get_chat_model(system_text, data):
    """Plain (non-agent) chat model. CHAT_MODEL_ROUTER=1: complex requests (PR J classify_complexity on the mode and
    the last user text) use AGENT_MODEL with one fallback to VERTEX_MODEL; simple ones stay on VERTEX_MODEL.
    Off (default) keeps every plain chat on VERTEX_MODEL. Client fields such as `task` never choose the tier."""
    engine = _engine()
    if engine.CHAT_MODEL_ROUTER != "1":
        return engine.get_model(system_text)
    mode = data.get("mode") if isinstance(data.get("mode"), str) else "auto"
    tier = agent_models.classify_complexity(mode=mode, text=engine.last_user_text(data.get("messages")))
    engine.app.logger.info("chat model tier: %s", tier)
    if tier != agent_models.TIER_FRONTIER or engine.AGENT_MODEL == engine.MODEL_NAME:
        return engine.get_model(system_text)
    return engine.GenaiModel(system_text, engine.AGENT_MODEL, fallback=engine.MODEL_NAME)


def make_part(text=None, data=None, mime_type=None):
    from google.genai import types
    return types.Part.from_text(text=text) if data is None else types.Part.from_bytes(data=data, mime_type=mime_type)


def plain_chat_tools(data):
    """Only explicit plain-chat requests get hosted tools; code is opt-in twice."""
    engine = _engine()
    tools = []
    if data.get("web") and engine.CHAT_WEB_SEARCH != "0":
        tools.append(engine.google_search_tool())
    if data.get("code") and engine.CHAT_CODE_EXECUTION == "1":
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


def adk_config(model_name, max_tokens, json_out=False, thinking_level=None):
    """GenerateContentConfig for ADK agents: same thinking levels and #214 per-call HTTP timeout as the old loop."""
    from google.genai import types

    from dua_engine.agent import agent_tools
    engine = _engine()
    level = (engine.AGENT_THINKING_LEVEL
             if model_name == engine.AGENT_MODEL and engine.AGENT_MODEL != engine.MODEL_NAME
             else engine.THINKING_LEVEL)
    if engine.THINKING_ROUTER != "0" and thinking_level is not None and model_name == engine.AGENT_MODEL:
        level = thinking_level
    options = {"max_output_tokens": max_tokens, "http_options": types.HttpOptions(timeout=agent_tools.STEP_SECONDS * 1000)}
    thinking = thinking_config(model_name, level)
    if thinking is not None:
        options["thinking_config"] = thinking
    if json_out:
        options["response_mime_type"] = "application/json"
    return types.GenerateContentConfig(**options)
