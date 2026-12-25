"""Opt-in BigQuery traces: the official ADK BigQuery Agent Analytics plugin on every Dua ADK runner.

Off by default (`DUA_ENABLE_BQ_TRACES`, packages/contracts/KILL_SWITCHES.md). Off, this module imports nothing
from google.cloud and `plugins()` is an empty list, so every runner is built exactly as before.

On, one plugin per process writes one row per ADK event (user message received, model request and response with
token counts, tool start/end/error, agent response, invocation end) to `DUA_BQ_DATASET`.`DUA_BQ_TABLE` in
`DUA_BQ_PROJECT` (default GOOGLE_CLOUD_PROJECT). By default no chat text is written: `content` keeps only the
tool name, its origin and token counts (`metadata_only`), `content_parts` is projected out and session state is
not logged, so a row holds names, ids, status, latency and tokens only.

`DUA_ENABLE_BQ_TRACE_TEXT` (also off by default, and only with the first switch) keeps the whole `content`
column: prompts, replies, system prompts and tool arguments/results, scrubbed by agent_policy.Redactor and cut
at TEXT_LIMIT characters. Images and files are never stored (no Cloud Storage offload).

Writing never blocks or breaks a chat: the plugin batches on its own background loop, and a setup error
(missing package, no dataset name, bad credentials) is logged by class name only and leaves tracing off.
"""
import os
import threading

DEFAULT_TABLE = "agent_events"
DEFAULT_LOCATION = "us-central1"
TEXT_LIMIT = 20000
NO_TEXT_COLUMNS = ["content_parts"]
# The only `content` keys kept without the text switch: the plugin puts the tool name there (its views read
# `$.tool`), and an LLM_RESPONSE's token counts under `usage`. Everything else (prompt, system_prompt, response,
# text_summary, args, result, error_traceback) is dropped.
SAFE_KEYS = ("tool", "tool_origin", "usage")

_LOCK = threading.Lock()
_STATE = {"plugin": None, "tried": False}


def settings(env=None):
    """The plugin's target and privacy mode, or None when tracing is off or no dataset is named."""
    import kill_switches
    env = os.environ if env is None else env
    if not kill_switches.bq_traces_enabled(env):
        return None
    dataset = str(env.get("DUA_BQ_DATASET", "") or "").strip()
    project = str(env.get("DUA_BQ_PROJECT", "") or env.get("GOOGLE_CLOUD_PROJECT", "") or "").strip()
    if not dataset or not project:
        return None
    return {"project": project, "dataset": dataset,
            "table": str(env.get("DUA_BQ_TABLE", "") or "").strip() or DEFAULT_TABLE,
            "location": str(env.get("DUA_BQ_LOCATION", "") or "").strip() or DEFAULT_LOCATION,
            "text": kill_switches.bq_trace_text_enabled(env)}


def scrubber(redactor=None):
    """content_formatter for text mode: every string in the payload goes through agent_policy.Redactor; keys stay,
    so the plugin's views can still read them. Anything that is not str/dict/list/number becomes scrubbed text."""
    if redactor is None:
        from dua_engine.agent.agent_policy import Redactor
        redactor = Redactor()

    def scrub(value):
        if isinstance(value, str):
            return redactor.clean(value)
        if value is None or isinstance(value, (bool, int, float)):
            return value
        if isinstance(value, dict):
            return {str(key): scrub(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [scrub(item) for item in value]
        return redactor.clean(str(value))

    def formatter(content, _event_type):
        return scrub(content)
    return formatter


def metadata_only(content, _event_type):
    """content_formatter without the text switch: a dict with SAFE_KEYS only (short names, whole-number token
    counts), or None. No free text survives."""
    if not isinstance(content, dict):
        return None
    out = {}
    for key in ("tool", "tool_origin"):
        value = content.get(key)
        if isinstance(value, str) and len(value) <= 200:
            out[key] = value
    usage = content.get("usage")
    if isinstance(usage, dict):
        counts = {str(k): v for k, v in usage.items() if isinstance(v, int) and not isinstance(v, bool)}
        if counts:
            out["usage"] = counts
    return out or None


def logger_config_kwargs(text):
    """BigQueryLoggerConfig arguments. Without text: `content` holds tool names and token counts only. Always: no
    `content_parts`, images, Cloud Storage or session state, rows flushed by the background writer (never on the
    reply path)."""
    kwargs = {"log_session_metadata": False, "log_multi_modal_content": False, "flush_on_run_end": False,
              "custom_tags": {"service": "dua-ai-engine"}, "payload_column_denylist": list(NO_TEXT_COLUMNS),
              "max_content_length": TEXT_LIMIT}
    kwargs["content_formatter"] = scrubber() if text else metadata_only
    return kwargs


def build_plugin(config, module=None):
    """One BigQueryAgentAnalyticsPlugin for [config] (from settings). [module] is for tests."""
    if module is None:
        from google.adk.plugins import bigquery_agent_analytics_plugin as module
    logger = module.BigQueryLoggerConfig(table_id=config["table"], **logger_config_kwargs(config["text"]))
    return module.BigQueryAgentAnalyticsPlugin(project_id=config["project"], dataset_id=config["dataset"],
                                               table_id=config["table"], config=logger, location=config["location"])


def plugins(env=None, log=None, module=None):
    """[plugin] when tracing is on and set up, else []. Built once per process; a failed setup is not retried."""
    config = settings(env)
    if config is None:
        return []
    with _LOCK:
        if not _STATE["tried"]:
            _STATE["tried"] = True
            try:
                _STATE["plugin"] = build_plugin(config, module=module)
                mode = "with chat text" if config["text"] else "without chat text"
                (log or print)(f"[dua-adk] BigQuery traces on ({mode})")
            except Exception as error:  # noqa: BLE001 - traces must never stop a chat
                (log or print)(f"[dua-adk] BigQuery traces off: setup failed ({type(error).__name__})")
        plugin = _STATE["plugin"]
    return [plugin] if plugin is not None else []


def reset_for_tests():
    with _LOCK:
        _STATE.update(plugin=None, tried=False)
