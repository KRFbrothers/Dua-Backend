"""Step 0.5 hardening: kill switches, /readyz session DB probe, Redactor, fail-fast boot, approvals.

Runs in the Flask+pytest-only CI venv: no psycopg, sqlalchemy or google SDK is imported here.
"""
import json
import os
import sys
import types
from pathlib import Path
from unittest import mock

import pytest
from flask import Flask

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import env_config
import kill_switches
from dua_engine import health as health_module
from dua_engine.agent import agent_policy

GEMINI = "AIzaFAKE-gemini-key-0123456789abcdef"
GATEWAY = "gw-fake-gateway-token-0123456789"
MCP_BEARER = "mcp-fake-bearer-token-abcdefgh"
MCP_ENV_KEY = "mcp-fake-env-api-key-12345678"


# ---------------------------------------------------------------- kill switches
@pytest.mark.parametrize(("name", "function"), [
    ("DUA_DISABLE_MCP", kill_switches.mcp_disabled),
    ("DUA_ENABLE_LEGACY_LOOP", kill_switches.legacy_loop_enabled),
])
def test_new_switches_default_off_and_follow_truthy_values(monkeypatch, name, function):
    monkeypatch.delenv(name, raising=False)
    assert function() is False
    for value in ("1", " TRUE ", "yes", "On"):
        monkeypatch.setenv(name, value)
        assert function() is True
    for value in ("", "0", "false", "off", "nope"):
        monkeypatch.setenv(name, value)
        assert function() is False


def test_mcp_switch_stops_the_call_before_any_client_is_opened(monkeypatch):
    agent_mcp = pytest.importorskip("dua_engine.agent.agent_mcp")  # needs pydantic (SDK CI job)
    monkeypatch.setenv("DUA_DISABLE_MCP", "1")
    opened = []
    monkeypatch.setattr(agent_mcp, "_call_remote", lambda *a, **k: opened.append(a))
    tool = agent_mcp.build_tool("fake", {"command": ["x"]}, {"name": "echo", "inputSchema": {}})
    assert tool.function() == {"error": kill_switches.MCP_PAUSED}
    assert opened == []


# ---------------------------------------------------------------- /readyz session_db
def _client():
    app = Flask(__name__)
    app.register_blueprint(health_module.health)
    return app.test_client()


def _ready_others():
    return mock.patch.multiple(health_module, _check_supabase=mock.Mock(return_value={"ok": True}),
                               _check_vertex=mock.Mock(return_value={"ok": True}))


def test_session_db_is_skipped_outside_production():
    with mock.patch.dict(os.environ, {}, clear=True), _ready_others():
        response = _client().get("/readyz")
    assert response.status_code == 200
    assert response.get_json()["checks"]["session_db"] == {"ok": True, "reason": "skipped_non_prod"}


def test_session_db_missing_in_production_is_503():
    with mock.patch.dict(os.environ, {"ADK_PRODUCTION": "true"}, clear=True), _ready_others():
        response = _client().get("/readyz")
    body = response.get_json()
    assert response.status_code == 503
    assert body["failed"] == ["session_db"]
    assert body["checks"]["session_db"] == {"ok": False, "reason": "not_configured"}


class _FakeCursor:
    def __init__(self, row):
        self.row, self.sql = row, None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql):
        self.sql = sql

    def fetchone(self):
        return self.row


class _FakeConnection(_FakeCursor):
    def cursor(self):
        return _FakeCursor(self.row)


def _fake_psycopg(connect):
    return mock.patch.dict(sys.modules, {"psycopg": types.SimpleNamespace(connect=connect)})


def test_session_db_ok_in_production_is_200_with_a_bounded_select():
    connect = mock.Mock(return_value=_FakeConnection((1,)))
    env = {"ADK_PRODUCTION": "1", "ADK_SESSION_DB_URL": "postgresql+asyncpg://u:pw-secret@db.example/x"}
    with mock.patch.dict(os.environ, env, clear=True), _ready_others(), _fake_psycopg(connect):
        response = _client().get("/readyz")
    assert response.status_code == 200
    assert response.get_json()["checks"]["session_db"] == {"ok": True}
    url = connect.call_args.args[0]
    assert url.startswith("postgresql://")  # SQLAlchemy driver suffix stripped for libpq
    assert connect.call_args.kwargs["connect_timeout"] == int(health_module._TIMEOUT)
    assert "statement_timeout=4000" in connect.call_args.kwargs["options"]


def test_session_db_failure_never_leaks_the_url_or_the_error():
    connect = mock.Mock(side_effect=RuntimeError("password pw-secret rejected for db.example"))
    env = {"ADK_PRODUCTION": "yes", "ADK_SESSION_DB_URL": "postgresql://u:pw-secret@db.example/x"}
    with mock.patch.dict(os.environ, env, clear=True), _ready_others(), _fake_psycopg(connect):
        response = _client().get("/readyz")
    assert response.status_code == 503
    assert response.get_json()["checks"]["session_db"] == {"ok": False, "reason": "unreachable"}
    text = response.get_data(as_text=True)
    assert "pw-secret" not in text and "db.example" not in text and "rejected" not in text


def test_health_module_imports_no_db_driver_at_top_level():
    from dua_engine import http_config
    source = Path(health_module.__file__).read_text()
    top = [line for line in source.splitlines() if line.startswith(("import ", "from "))]
    assert all(any(ok in line for ok in ("__future__", " os", " time", "urllib", "flask", "dua_engine.http_config")) for line in top), top
    cfg_top = [line for line in Path(http_config.__file__).read_text().splitlines() if line.startswith(("import ", "from "))]
    assert all(any(ok in line for ok in ("__future__", " os", "urllib")) for line in cfg_top), cfg_top


# ---------------------------------------------------------------- Redactor
def test_redactor_covers_gemini_and_gateway_keys(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", GEMINI)
    monkeypatch.setenv("DUA_GATEWAY_TOKEN", GATEWAY)
    monkeypatch.delenv("ADK_MCP_SERVERS", raising=False)
    cleaned = agent_policy.Redactor().clean(f"key={GEMINI} token={GATEWAY}")
    assert GEMINI not in cleaned and GATEWAY not in cleaned
    assert {"GOOGLE_API_KEY", "GEMINI_API_KEY", "DUA_GATEWAY_TOKEN"} <= set(agent_policy.KEY_NAMES)


def test_redactor_reads_dynamic_mcp_credentials(monkeypatch):
    servers = {
        "notion": {"url": "https://mcp.example.com/mcp", "headers": {"Authorization": "Bearer " + MCP_BEARER},
                   "allow": ["search_pages"]},
        "files": {"command": ["npx", "server"], "env": {"SERVICE_API_KEY": MCP_ENV_KEY}, "allow": ["read_file"]},
    }
    monkeypatch.setenv("ADK_MCP_SERVERS", json.dumps(servers))
    redactor = agent_policy.Redactor()
    out = redactor.feed("auth: Bearer " + MCP_BEARER[:10]) + redactor.feed(MCP_BEARER[10:] + " env " + MCP_ENV_KEY,
                                                                          final=True)
    assert MCP_BEARER not in out and MCP_ENV_KEY not in out
    found = agent_policy.mcp_secrets()
    assert MCP_BEARER in found and MCP_ENV_KEY in found
    # Only credentials are hidden: server names, URLs, commands and tool names stay readable.
    assert not {"notion", "search_pages", "read_file", "npx", "https://mcp.example.com/mcp"} & set(found)


@pytest.mark.parametrize("raw", ["", "not json", "[1, 2]", json.dumps({"a": {"headers": {"Authorization": "short"}}})])
def test_redactor_ignores_bad_or_short_mcp_config(monkeypatch, raw):
    monkeypatch.setenv("ADK_MCP_SERVERS", raw)
    assert agent_policy.Redactor().clean("plain answer") == "plain answer"


# Fake credentials built by concatenation, so the repo's secret scan never sees a real-looking literal.
FAKE_TOKENS = {
    "jwt": "eyJ" + "hbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0NTY3ODkwIn0" + "." + "dozjgNryP4J3jVmNHl0w5N_XgL0n",
    "supabase_secret": "sb_" + "secret_" + "Zx9TestOnlyValue123456",
    "supabase_publishable": "sb_" + "publishable_" + "Zx9TestOnlyValue123456",
    "aws_long_term": "AK" + "IA" + "Z" * 8 + "TESTONLY",
    "aws_temporary": "AS" + "IA" + "Q" * 8 + "TESTONLY",
    "slack_bot": "xo" + "xb-" + "1234567890-TestOnlyValue",
    "slack_user": "xo" + "xp-" + "1234567890-TestOnlyValue",
    "slack_app": "xo" + "xa-" + "1234567890-TestOnlyValue",
    "slack_refresh": "xo" + "xr-" + "1234567890-TestOnlyValue",
}


@pytest.mark.parametrize("name", sorted(FAKE_TOKENS))
def test_redactor_catches_jwt_supabase_aws_and_slack_tokens(monkeypatch, name):
    monkeypatch.delenv("ADK_MCP_SERVERS", raising=False)
    token = FAKE_TOKENS[name]
    cleaned = agent_policy.Redactor(secrets=[]).clean(f"before {token} after")
    assert cleaned == "before [redacted secret] after"


@pytest.mark.parametrize("name", sorted(FAKE_TOKENS))
def test_redactor_catches_new_tokens_split_across_streamed_deltas(name):
    token = FAKE_TOKENS[name]
    redactor = agent_policy.Redactor(secrets=[])
    out = "".join(redactor.feed(ch) for ch in f"key: {token} done") + redactor.feed(final=True)
    assert token not in out and token[:6] not in out and out == "key: [redacted secret] done"


@pytest.mark.parametrize("text", ["plain answer with eyJ and AKIA words", "sb_publishable_test", "xoxb- short",
                                  "AKIA1234 is too short", "a.b.c and eyJx.y.z"])
def test_redactor_leaves_short_or_ordinary_text_alone(text):
    assert agent_policy.Redactor(secrets=[]).clean(text) == text


# ---------------------------------------------------------------- fail-fast production boot
def test_validate_production_config_is_a_no_op_outside_production(monkeypatch):
    for name in ("ADK_PRODUCTION", "ADK_SESSION_DB_URL", "DUA_ALLOWED_EMAIL", "DUA_AI_OWNER_USER_ID"):
        monkeypatch.delenv(name, raising=False)
    env_config.validate_production_config()
    monkeypatch.setenv("ADK_PRODUCTION", "0")
    env_config.validate_production_config()


def test_validate_production_config_names_missing_vars_never_values(monkeypatch):
    monkeypatch.setenv("ADK_PRODUCTION", "TRUE")
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    monkeypatch.delenv("DUA_ALLOWED_EMAIL", raising=False)
    monkeypatch.delenv("DUA_AI_OWNER_USER_ID", raising=False)
    with pytest.raises(RuntimeError) as error:
        env_config.validate_production_config()
    assert "ADK_SESSION_DB_URL" in str(error.value)
    assert "DUA_ALLOWED_EMAIL or DUA_AI_OWNER_USER_ID" in str(error.value)
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://u:pw-secret@db/x")
    with pytest.raises(RuntimeError) as error:
        env_config.validate_production_config()
    assert "pw-secret" not in str(error.value) and "ADK_SESSION_DB_URL" not in str(error.value)


@pytest.mark.parametrize("owner", [{"DUA_ALLOWED_EMAIL": "owner@example.test"}, {"DUA_AI_OWNER_USER_ID": "uid-1"}])
def test_validate_production_config_passes_when_complete(monkeypatch, owner):
    monkeypatch.setenv("ADK_PRODUCTION", "1")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://db/x")
    monkeypatch.delenv("DUA_ALLOWED_EMAIL", raising=False)
    monkeypatch.delenv("DUA_AI_OWNER_USER_ID", raising=False)
    for name, value in owner.items():
        monkeypatch.setenv(name, value)
    env_config.validate_production_config()


def test_wsgi_calls_the_production_check_before_importing_the_app():
    source = (Path(__file__).resolve().parents[1] / "wsgi.py").read_text()
    assert source.index("validate_production_config()") < source.index("from app import app")
