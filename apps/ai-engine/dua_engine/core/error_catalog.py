"""Centralized plain-English user-facing error catalog and safe operator logging for the AI engine.

Every user-facing string here must stay plain English without internal environment variable names,
SQL migration paths, documentation references, architecture jargon, raw JSON field names, or Hinglish.
"""

from __future__ import annotations

import contextlib
import logging
from collections.abc import Iterable, Sequence

_DEFAULT_LOGGER = logging.getLogger("dua.errors")


class ENGINE_ERRORS:
    # Agent startup and capabilities
    AGENT_UNAVAILABLE = "The agent could not start right now. Please try again in a moment."
    AGENT_CAPABILITIES_UNAVAILABLE = "Agent features are currently unavailable."
    AGENT_DOCUMENTS_UNAVAILABLE = "Document search is not available right now."
    RESUMABLE_SESSIONS_UNAVAILABLE = "Resumable agent sessions are not available right now."

    # Imagine usage storage / config
    IMAGINE_USAGE_UNAVAILABLE = "Image generation is temporarily unavailable. Please try again later."

    # Token cap stop notes
    RUN_TOKEN_CAP_NOTE = (
        "Note: this run reached its token limit, so I stopped early. "
        "The answer above covers only what was done so far."
    )
    SESSION_TOKEN_CAP_NOTE = (
        "Note: this conversation reached its token limit, so I stopped before calling the model again. "
        "Start a new conversation to continue."
    )
    TEAM_TOKEN_CAP_NOTE = (
        "This team run reached its token limit, so no new model call was started. "
        "Below are the results that were ready; the missing parts are not done."
    )

    # Chat validation errors
    INVALID_CONVERSATION_ID = "Invalid conversation ID."
    UNSUPPORTED_MODEL = "Please choose a supported model."
    INVALID_AGENT_MODE = "Agent mode must be Auto, Instant, or Agentic."
    INVALID_CONTEXT_ACTIONS = "Quick actions must be Remember or Recall in Agent mode."
    INVALID_REPLY_LANGUAGE = "Please choose a supported reply language in Agent mode."
    INVALID_THINKING_LEVEL = "Thinking level must be Low, Medium, or High in Agent mode."
    TOOLS_REQUIRE_AGENT_MODE = "Tool selection is only available in Agent mode."
    INVALID_ALLOWED_TOOLS = "Selected tools must be a list of unique tool names."

    # Lane-specific agent stop notes
    AGENT_DEADLINE_PARALLEL = (
        "Agent stopped: the parallel helpers took longer than the time limit. Please try a smaller request."
    )
    AGENT_DEADLINE_SINGLE = (
        "Agent stopped: the request took longer than the time limit. Please try a smaller request."
    )
    AGENT_MID_RUN_ERROR_PARALLEL = "Agent stopped: the parallel helpers hit an error. Please try again."
    AGENT_MID_RUN_ERROR_SINGLE = (
        "Agent stopped: the agent hit an error while working on your request. Please try again."
    )


def agent_deadline_note(lane: str | None) -> str:
    """Return a deadline stop note that accurately reflects the active execution lane."""
    if lane == "parallel":
        return ENGINE_ERRORS.AGENT_DEADLINE_PARALLEL
    return ENGINE_ERRORS.AGENT_DEADLINE_SINGLE


def agent_mid_run_error_note(lane: str | None) -> str:
    """Return a mid-run error stop note that accurately reflects the active execution lane."""
    if lane == "parallel":
        return ENGINE_ERRORS.AGENT_MID_RUN_ERROR_PARALLEL
    return ENGINE_ERRORS.AGENT_MID_RUN_ERROR_SINGLE


def format_completed_steps(steps: Sequence[str] | None) -> str:
    """Format completed steps consistently with the token-cap stop note."""
    if not steps:
        return ""
    body = "".join(steps).strip()
    if not body:
        return ""
    return "Steps completed so far:\n" + body


def all_catalog_messages() -> list[str]:
    """Return all user-facing strings in the engine catalog for guardrail tests."""
    return [
        value
        for name, value in vars(ENGINE_ERRORS).items()
        if not name.startswith("_") and isinstance(value, str)
    ]


def log_config_error(
    code: str,
    *,
    env_vars: Iterable[str] = (),
    migration: str | None = None,
    detail: str | None = None,
    logger: logging.Logger | None = None,
) -> None:
    """Emit a safe server-side diagnostic log for configuration or migration failures.

    Never pass raw provider bodies, API keys, prompts, or authorization headers.
    """
    parts = [f"[dua-config] code={code}"]
    cleaned_vars = [name for name in env_vars if name]
    if cleaned_vars:
        parts.append("env=" + ",".join(cleaned_vars))
    if migration:
        parts.append(f"migration={migration}")
    if detail:
        parts.append(f"detail={detail}")
    target = logger or _DEFAULT_LOGGER
    with contextlib.suppress(Exception):
        target.error(" ".join(parts))
