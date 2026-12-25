"""Engine implementation of packages/contracts/KILL_SWITCHES.md (authoritative).

DUA_DISABLE_AGENT and DUA_DISABLE_IMAGINE pause the corresponding engine work.
DUA_MAINTENANCE pauses selected AI work; DUA_MAINTENANCE_MESSAGE is optional.
DUA_DISABLE_MCP stops external MCP tool calls;
DUA_ENABLE_LEGACY_LOOP opts back into the legacy agent loop; DUA_ENABLE_SKILL_ROUTER_SHADOW turns on the
shadow skill router (log only, one embedding call per turn); DUA_DISABLE_REPLY_SUGGESTIONS stops the quick
replies under Dua AI's answers (one small model call per answer); DUA_DISABLE_CHANNEL_RULES stops chat channel
rules (no channel block in the prompt, no save_channel_rule, no dua://channel links); DUA_DISABLE_COMPUTER_READS
stops Dua AI reading files on the owner's linked computers (list_computer_files and read_computer_file are not
offered); DUA_DISABLE_AUTO_AGENT stops the choice of one of the owner's agents before the reply (one small
model call per message, only for a client that sends `agentAuto`); DUA_ENABLE_CHAT_SUMMARY turns on the running
summary of a chat's older turns (one fast-model call per 10 older turns, off by default); DUA_ENABLE_BQ_TRACES
turns on BigQuery traces (dua_engine/agent/bq_analytics.py, no chat text, off by default) and DUA_ENABLE_BQ_TRACE_TEXT
adds the chat text to them (off by default, only with the first). The first four, DUA_DISABLE_COMPUTER_READS,
DUA_DISABLE_AUTO_AGENT, DUA_ENABLE_CHAT_SUMMARY, DUA_ENABLE_BQ_TRACES and DUA_ENABLE_BQ_TRACE_TEXT are engine-only; DUA_DISABLE_CHANNEL_RULES is shared (the API worker also leaves channel rules out of scheduled runs).
DUA_DISABLE_VOICE belongs to the API only; this engine does not implement it.
DUA_DISABLE_MENTIONS belongs to the API only; it disables mention parsing for the exact value "1".
DUA_DISABLE_QUERY_REWRITE belongs to the API only; it disables multi-turn Brave query rewriting for the exact value "1".
All switches default off. Each service reads its own Cloud Run environment;
shared names/messages do not synchronize service configuration automatically.
"""
import os
import re

DEFAULT_MAINTENANCE_MESSAGE = "Dua is taking a short break for maintenance. Please check back soon."
AGENT_PAUSED = "Agent mode is paused right now. Normal chat still works; try Agent again later."
IMAGINE_PAUSED = "Imagine is paused right now. Please try again later."
MCP_PAUSED = "External MCP tools are paused right now. Nothing was sent to the external server."


def on(name, env=None):
    env = os.environ if env is None else env
    return str(env.get(name, "") or "").strip().lower() in ("1", "true", "yes", "on")


def agent_disabled():
    return on("DUA_DISABLE_AGENT")


def imagine_disabled():
    return on("DUA_DISABLE_IMAGINE")


def mcp_disabled():
    return on("DUA_DISABLE_MCP")


def legacy_loop_enabled():
    return on("DUA_ENABLE_LEGACY_LOOP")


def skill_router_shadow_enabled():
    return on("DUA_ENABLE_SKILL_ROUTER_SHADOW")


def reply_suggestions_disabled():
    return on("DUA_DISABLE_REPLY_SUGGESTIONS")


def channel_rules_disabled():
    return on("DUA_DISABLE_CHANNEL_RULES")


def computer_reads_disabled():
    return on("DUA_DISABLE_COMPUTER_READS")


def auto_agent_disabled():
    return on("DUA_DISABLE_AUTO_AGENT")


def chat_summary_enabled():
    return on("DUA_ENABLE_CHAT_SUMMARY")


def bq_traces_enabled(env=None):
    return on("DUA_ENABLE_BQ_TRACES", env)


def bq_trace_text_enabled(env=None):
    return on("DUA_ENABLE_BQ_TRACE_TEXT", env)


def maintenance_message():
    """None when maintenance is off; otherwise the cleaned message (max 300 characters)."""
    if not on("DUA_MAINTENANCE"):
        return None
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", os.environ.get("DUA_MAINTENANCE_MESSAGE", "")).strip()[:300]
    return text or DEFAULT_MAINTENANCE_MESSAGE
