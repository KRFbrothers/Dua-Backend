"""Guardrail, diagnostic logging, and lane-accurate stop note tests for the AI engine error catalog."""

import logging
import re
from email.message import Message
from io import BytesIO
from urllib.error import HTTPError

import pytest

import app as engine
import imagine
from dua_engine.agent import agent_adk, agent_tools
from dua_engine.coding import coding_agent
from dua_engine.core.error_catalog import (
    ENGINE_ERRORS,
    agent_deadline_note,
    agent_mid_run_error_note,
    all_catalog_messages,
    format_completed_steps,
)
from dua_engine.team import team_run

BANNED_PATTERNS = [
    re.compile(r"\bGEMINI_MODEL\b"),
    re.compile(r"\bDUA_ENABLE_LEGACY_LOOP\b"),
    re.compile(r"\bMAX_RUN_TOTAL_TOKENS\b"),
    re.compile(r"\bAGENT_SESSION_TOKEN_CAP\b"),
    re.compile(r"\bTEAM_RUN_MAX_TOKENS\b"),
    re.compile(r"\bSUPABASE_SERVICE_ROLE_KEY\b"),
    re.compile(r"\.sql\b", re.IGNORECASE),
    re.compile(r"\bSUPABASE\.md\b", re.IGNORECASE),
    re.compile(r"\bADK\b"),
    re.compile(r"\b(agentMode|contextActions|replyLanguage|thinkingLevel|allowedTools|conversation_id)\b"),
]

HINGLISH_PATTERN = re.compile(
    r"\b(karein|nahi|hua|hui|dobara|ghante|aaj|chhote|rakhein|baad|abhi|thodi|der|mein|aur|karta|hai|gayi|aaya|kuch|din|phir|poora)\b",
    re.IGNORECASE,
)


def test_engine_error_catalog_rejects_banned_tokens_and_hinglish():
    messages = all_catalog_messages()
    assert len(messages) >= 16
    for text in messages:
        assert isinstance(text, str) and text.strip()
        assert text[0].isupper(), f"Catalog message should start with an uppercase letter: {text!r}"
        for pattern in BANNED_PATTERNS:
            assert not pattern.search(text), f"Banned token {pattern.pattern} found in {text!r}"
        assert not HINGLISH_PATTERN.search(text), f"Hinglish text found in {text!r}"

    # Verify exported constants point to the plain-English catalog.
    assert engine.ADK_UNAVAILABLE == ENGINE_ERRORS.AGENT_UNAVAILABLE
    assert coding_agent.TOKEN_CAP_NOTE == ENGINE_ERRORS.RUN_TOKEN_CAP_NOTE
    assert coding_agent.SESSION_TOKEN_CAP_NOTE == ENGINE_ERRORS.SESSION_TOKEN_CAP_NOTE
    assert team_run.CAP_NOTE == ENGINE_ERRORS.TEAM_TOKEN_CAP_NOTE


def test_imagine_missing_service_key_hides_env_var_and_logs_diagnostic(monkeypatch, caplog):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon-key")
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY", raising=False)

    with caplog.at_level(logging.ERROR, logger="dua.errors"), pytest.raises(imagine.ImagineError) as exc:
        imagine.consume("owner-1")

    assert exc.value.status == 503
    assert exc.value.message == ENGINE_ERRORS.IMAGINE_USAGE_UNAVAILABLE
    assert "SUPABASE_SERVICE_ROLE_KEY" not in exc.value.message
    assert "F-01" not in exc.value.message
    assert any(
        "code=IMAGINE_USAGE_SERVICE_KEY_MISSING" in rec.message
        and "env=SUPABASE_SERVICE_ROLE_KEY" in rec.message
        and "migration=F-01" in rec.message
        for rec in caplog.records
    )


def test_imagine_missing_migration_hides_doc_reference_and_logs_diagnostic(monkeypatch, caplog):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon-key")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "service-key")

    def fake_call(_request, limit=65536):
        raise HTTPError("https://example.supabase.co/rest/v1/rpc/dua_consume_imagine", 404, "Not Found", Message(), BytesIO(b"{}"))

    monkeypatch.setattr(imagine, "_call", fake_call)

    with caplog.at_level(logging.ERROR, logger="dua.errors"), pytest.raises(imagine.ImagineError) as exc:
        imagine.consume("owner-1")

    assert exc.value.status == 503
    assert exc.value.message == ENGINE_ERRORS.IMAGINE_USAGE_UNAVAILABLE
    assert "SUPABASE.md" not in exc.value.message
    assert ".sql" not in exc.value.message
    assert any(
        "code=IMAGINE_USAGE_MIGRATION_MISSING" in rec.message
        and "migration=supabase/migrations/202610090001_dua_imagine.sql" in rec.message
        for rec in caplog.records
    )


def test_chat_and_agent_routes_return_plain_english_and_log_config_errors(monkeypatch, caplog):
    monkeypatch.setattr(engine, "owner_access_error", lambda: None)
    monkeypatch.setattr(engine, "build_contents", lambda messages, attachments=None: messages or [])
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    client = engine.app.test_client()

    with caplog.at_level(logging.ERROR):
        # Unsupported model: no Hinglish
        bad_model = client.post("/api/chat", json={"model": "UnknownModel", "messages": [{"role": "user", "text": "hi"}]})
        assert bad_model.status_code == 400
        assert bad_model.get_json()["error"] == ENGINE_ERRORS.UNSUPPORTED_MODEL

        # allowedTools outside Agent mode: no raw JSON key
        bad_tools = client.post("/api/chat", json={
            "model": "Dua", "mode": "auto", "allowedTools": ["google_search"],
            "messages": [{"role": "user", "text": "hi"}],
        })
        assert bad_tools.status_code == 400
        assert bad_tools.get_json()["error"] == ENGINE_ERRORS.TOOLS_REQUIRE_AGENT_MODE
        assert "allowedTools" not in bad_tools.get_json()["error"]

        # Unconfigured document search: no ADK jargon + diagnostic logged
        docs_res = client.get("/api/agent/documents")
        assert docs_res.status_code == 503
        assert docs_res.get_json()["error"] == ENGINE_ERRORS.AGENT_DOCUMENTS_UNAVAILABLE
        assert "ADK" not in docs_res.get_json()["error"]

    assert any(
        "code=AGENT_DOCUMENTS_UNCONFIGURED" in rec.message and "env=ADK_SESSION_DB_URL" in rec.message
        for rec in caplog.records
    )


def test_adk_direct_lane_deadline_and_mid_run_error_avoid_parallel_helpers_and_include_steps(monkeypatch):
    from test_agent_adk import cfg, fake_adk, make_env

    monkeypatch.delenv("DUA_ENABLE_LEGACY_LOOP", raising=False)
    monkeypatch.delenv("ADK_MODELS_JSON", raising=False)

    # 1. Direct lane deadline with completed steps
    env_deadline = make_env([])

    def direct_deadline(ctx):
        ctx["shared"].steps.append("- Checked repo status\n")
        raise agent_tools.DeadlineExceeded()

    monkeypatch.setattr("dua_engine.agent.adk_runtime._run_direct_lane", direct_deadline)
    adk, _ = fake_adk('{"split": false}', {})
    text, result = agent_adk.run(env_deadline, "quick check", "flash", "pro", cfg, adk=adk, log=lambda _m: None)
    assert result.status == "deadline"
    assert text.startswith(agent_deadline_note("direct"))
    assert "parallel helpers" not in text
    assert "Steps completed so far:\n- Checked repo status" in text

    # 2. Direct lane mid-run error with completed steps
    env_error = make_env([])

    def direct_error(ctx):
        ctx["shared"].steps.append("- Read README.md\n")
        raise RuntimeError("boom")

    monkeypatch.setattr("dua_engine.agent.adk_runtime._run_direct_lane", direct_error)
    text_err, result_err = agent_adk.run(env_error, "quick check", "flash", "pro", cfg, adk=adk, log=lambda _m: None)
    assert result_err.status == "error"
    assert text_err.startswith(agent_mid_run_error_note("direct"))
    assert "parallel helpers" not in text_err
    assert "Steps completed so far:\n- Read README.md" in text_err


def test_adk_parallel_lane_deadline_describes_parallel_helpers_and_includes_steps(monkeypatch):
    import json

    from test_agent_adk import PLAN, cfg, fake_adk, make_env

    monkeypatch.delenv("DUA_ENABLE_LEGACY_LOOP", raising=False)
    monkeypatch.setattr(agent_adk, "TOTAL_SECONDS", 0.2)
    env = make_env([])

    orig_agent_run = agent_tools.AgentRun

    def capture_run(*args, **kwargs):
        instance = orig_agent_run(*args, **kwargs)
        instance.steps.append("- Researched topic A\n")
        return instance

    monkeypatch.setattr(agent_tools, "AgentRun", capture_run)
    adk, _ = fake_adk(json.dumps(PLAN), {"research": ["r"], "code": ["c"]}, slow="code")
    text, result = agent_adk.run(env, "research A and compare with B", "flash", "pro", cfg, adk=adk, log=lambda _m: None)
    assert result.status == "deadline"
    assert text.startswith(agent_deadline_note("parallel"))
    assert "parallel helpers" in text
    assert format_completed_steps(["- Researched topic A\n"]) in text
