"""Step 0.5 hardening: kill switches, /readyz session DB probe, Redactor, fail-fast boot, approvals.

Runs in the Flask+pytest-only CI venv: no psycopg, sqlalchemy or google SDK is imported here.
"""
import importlib.util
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
    health_module._reset_readiness_cache()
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


@pytest.mark.parametrize("prod_env", [{"ADK_PRODUCTION": "true"}, {"K_SERVICE": "dua-ai-engine"}])
def test_session_db_missing_in_production_is_503(prod_env):
    with mock.patch.dict(os.environ, prod_env, clear=True), _ready_others():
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
    assert all(any(ok in line for ok in ("__future__", " os", " threading", " time", "urllib", "flask", "dua_engine.http_config")) for line in top), top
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


def test_redactor_cache_invalidates_on_env_change_and_keeps_fresh_lists(monkeypatch):
    first_key = "first-gemini-secret-1234"
    second_key = "second-gemini-secret-5678"
    first_mcp = "first-mcp-secret-abcdef12"
    second_mcp = "second-mcp-secret-ghijkl34"
    monkeypatch.setenv("GEMINI_API_KEY", first_key)
    monkeypatch.setenv("ADK_MCP_SERVERS", json.dumps({"srv": {"headers": {"Authorization": "Bearer " + first_mcp}}}))

    assert agent_policy.filter_text(f"{first_key} {first_mcp}") == "[redacted secret] [redacted secret]"
    found = agent_policy.mcp_secrets()
    assert first_mcp in found
    found.append("mutated-entry")
    assert "mutated-entry" not in agent_policy.mcp_secrets()

    redactor = agent_policy.Redactor()
    assert isinstance(redactor.secrets, list)
    assert redactor.secrets == sorted(redactor.secrets, key=len, reverse=True)
    redactor.secrets.clear()
    assert first_key in agent_policy.Redactor().secrets

    monkeypatch.setenv("GEMINI_API_KEY", second_key)
    monkeypatch.setenv("ADK_MCP_SERVERS", json.dumps({"srv": {"env": {"TOKEN": second_mcp}}}))
    assert agent_policy.filter_text(f"{first_key} {second_key} {second_mcp}") == f"{first_key} [redacted secret] [redacted secret]"
    assert second_mcp in agent_policy.mcp_secrets() and first_mcp not in agent_policy.mcp_secrets()

    monkeypatch.delenv("ADK_MCP_SERVERS", raising=False)
    assert agent_policy.mcp_secrets() == []
    assert agent_policy.filter_text(second_mcp) == second_mcp

    monkeypatch.setattr(agent_policy.Redactor, "clean", lambda self, text: "patched:" + text)
    assert agent_policy.filter_text("hello") == "patched:hello"


def _reference_feed_chunks(secrets, chunks):
    sorted_secrets = sorted({v for v in secrets if isinstance(v, str) and len(v) >= 8}, key=len, reverse=True)
    secret_pattern = (agent_policy.re.compile("|".join(agent_policy.re.escape(v) for v in sorted_secrets))
                      if sorted_secrets else None)
    buf = ""
    emitted = []

    def clean(text):
        if secret_pattern is not None:
            text = secret_pattern.sub(agent_policy.REDACTED, text)
        for pattern in agent_policy.PATTERNS:
            text = pattern.sub(agent_policy.REDACTED, text)
        return text

    prefixes = sorted_secrets + list(agent_policy.TOKEN_PREFIXES) + ["-----BEGIN "]
    for delta in chunks:
        buf += delta
        cut = len(buf)
        for value in prefixes:
            for size in range(1, min(len(value), len(buf)) + 1):
                if buf.endswith(value[:size]):
                    cut = min(cut, len(buf) - size)
        unfinished = agent_policy.UNFINISHED.search(buf)
        if unfinished:
            cut = min(cut, unfinished.start())
        begin = buf.find("-----BEGIN ")
        if begin >= 0 and "-----END " not in buf[begin:]:
            cut = min(cut, begin)
        if secret_pattern is not None:
            for match in secret_pattern.finditer(buf):
                if match.start() < cut < match.end():
                    cut = match.start()
        for pattern in agent_policy.PATTERNS:
            for match in pattern.finditer(buf):
                if match.start() < cut < match.end():
                    cut = match.start()
        prefix, buf = buf[:cut], buf[cut:]
        emitted.append(clean(prefix))
    emitted.append(clean(buf))
    return emitted


def test_redactor_feed_split_token_and_edge_case_parity():
    pem_begin = "-----BEGIN " + "PRIVATE KEY-----"
    pem_end = "-----END " + "PRIVATE KEY-----"
    pem_block = f"{pem_begin}\nFAKEBODYDATA\n{pem_end}"
    pem_inline = f"{pem_begin}body{pem_end}"
    cases = [
        ([], [f"pre {FAKE_TOKENS['jwt']} mid ", pem_block[:18], pem_block[18:], " tail"]),
        ([], list(f"prefix {FAKE_TOKENS['aws_long_term']} {pem_block} end")),
        (["overlap-secret-alpha", "secret-alpha-beta", "repeat-secret-1234", "sec.ret+val[0]$1"],
         ["a overlap-sec", "ret-alpha-beta b repeat-secret-1234repeat-secret-1234 c sec.ret+", "val[0]$1 d"]),
        (["overlap-secret-alpha", "secret-alpha-beta"],
         list(f"xx overlap-secret-alpha yy secret-alpha-beta zz {pem_inline}")),
    ]
    for secrets, chunks in cases:
        redactor = agent_policy.Redactor(secrets=secrets)
        actual = [redactor.feed(chunk) for chunk in chunks] + [redactor.feed(final=True)]
        expected = _reference_feed_chunks(secrets, chunks)
        assert actual == expected
        joined = "".join(actual)
        for secret in secrets:
            assert secret not in joined
    first_redactor = agent_policy.Redactor(secrets=[])
    pem_out = "".join(first_redactor.feed(c) for c in cases[0][1]) + first_redactor.feed(final=True)
    assert "FAKEBODYDATA" not in pem_out and FAKE_TOKENS["jwt"] not in pem_out


# ---------------------------------------------------------------- fail-fast production boot
def test_validate_production_config_is_a_no_op_outside_production(monkeypatch):
    for name in ("ADK_PRODUCTION", "K_SERVICE", "ADK_SESSION_DB_URL", "DUA_ALLOWED_EMAIL", "DUA_AI_OWNER_USER_ID"):
        monkeypatch.delenv(name, raising=False)
    assert env_config.production() is False
    env_config.validate_production_config()
    monkeypatch.setenv("ADK_PRODUCTION", "0")
    monkeypatch.setenv("K_SERVICE", "   ")
    assert env_config.production() is False
    env_config.validate_production_config()


def test_k_service_alone_enables_production_checks(monkeypatch):
    for name in ("ADK_PRODUCTION", "ADK_SESSION_DB_URL", "DUA_ALLOWED_EMAIL", "DUA_AI_OWNER_USER_ID"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("K_SERVICE", "dua-ai-engine")
    assert env_config.production() is True
    with pytest.raises(RuntimeError) as error:
        env_config.validate_production_config()
    assert "ADK_SESSION_DB_URL" in str(error.value)
    assert "DUA_ALLOWED_EMAIL or DUA_AI_OWNER_USER_ID" in str(error.value)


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


# ---------------------------------------------------------------- wsgi preflight checks
def _fake_sqlalchemy(backend_name):
    make_url = mock.Mock(return_value=types.SimpleNamespace(get_backend_name=lambda: backend_name))
    engine_mod = types.SimpleNamespace(make_url=make_url)
    root_mod = types.SimpleNamespace(engine=engine_mod)
    return mock.patch.dict(sys.modules, {"sqlalchemy": root_mod, "sqlalchemy.engine": engine_mod}), make_url


def _import_wsgi_clean(monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    monkeypatch.delenv("ADK_MODELS_JSON", raising=False)
    monkeypatch.delenv("ADK_TOOL_MODULES", raising=False)
    fake_app_mod = types.SimpleNamespace(app=Flask("wsgi-preflight-test"))
    with mock.patch.dict(sys.modules, {"app": fake_app_mod}):
        spec = importlib.util.spec_from_file_location(
            "_wsgi_preflight_test", Path(__file__).resolve().parents[1] / "wsgi.py"
        )
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


def test_wsgi_preflight_validates_adapters_and_tools(monkeypatch):
    wsgi = _import_wsgi_clean(monkeypatch)
    from dua_engine.agent import agent_models, agent_store, agent_toolkit

    calls = []
    monkeypatch.setattr(agent_models, "check_adapters", lambda: calls.append("adapters") or True)
    monkeypatch.setattr(agent_toolkit, "configured", lambda: calls.append("tools") or object())
    monkeypatch.setattr(agent_store, "database_url", lambda: "")

    wsgi.validate_engine_preflight()
    assert calls == ["adapters", "tools"]


def test_wsgi_preflight_propagates_adapter_and_tool_errors(monkeypatch):
    wsgi = _import_wsgi_clean(monkeypatch)
    from dua_engine.agent import agent_models, agent_toolkit

    monkeypatch.setattr(agent_models, "check_adapters", mock.Mock(side_effect=ValueError("bad adapter")))
    with pytest.raises(ValueError, match="bad adapter"):
        wsgi.validate_engine_preflight()

    monkeypatch.setattr(agent_models, "check_adapters", lambda: True)
    monkeypatch.setattr(agent_toolkit, "configured", mock.Mock(side_effect=ValueError("bad tool")))
    with pytest.raises(ValueError, match="bad tool"):
        wsgi.validate_engine_preflight()


@pytest.mark.parametrize("prod_env", [{"K_SERVICE": "dua-ai-engine"}, {"ADK_PRODUCTION": "1"}])
def test_wsgi_preflight_rejects_non_postgresql_in_production(monkeypatch, prod_env):
    wsgi = _import_wsgi_clean(monkeypatch)
    from dua_engine.agent import agent_models, agent_store, agent_toolkit

    for key, value in prod_env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(agent_models, "check_adapters", lambda: True)
    monkeypatch.setattr(agent_toolkit, "configured", lambda: object())
    monkeypatch.setattr(agent_store, "database_url", lambda: "sqlite:///tmp/adk.db")

    patch_sa, make_url = _fake_sqlalchemy("sqlite")
    with patch_sa, pytest.raises(ValueError, match="PostgreSQL"):
        wsgi.validate_engine_preflight()
    make_url.assert_called_once_with("sqlite:///tmp/adk.db")


@pytest.mark.parametrize("prod_env", [{"K_SERVICE": "dua-ai-engine"}, {"ADK_PRODUCTION": "1"}])
def test_wsgi_preflight_rejects_uninitialized_schema_in_production(monkeypatch, prod_env):
    wsgi = _import_wsgi_clean(monkeypatch)
    from dua_engine.agent import agent_models, agent_store, agent_toolkit

    for key, value in prod_env.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(agent_models, "check_adapters", lambda: True)
    monkeypatch.setattr(agent_toolkit, "configured", lambda: object())
    monkeypatch.setattr(agent_store, "database_url", lambda: "postgresql://u:p@db.example/app")
    monkeypatch.setattr(agent_store, "status", lambda: {"configured": True, "ready": False, "reason": "migration_required"})

    patch_sa, _ = _fake_sqlalchemy("postgresql")
    with patch_sa, pytest.raises(ValueError, match="not initialized"):
        wsgi.validate_engine_preflight()


def test_wsgi_preflight_passes_for_ready_postgresql_in_production(monkeypatch):
    wsgi = _import_wsgi_clean(monkeypatch)
    from dua_engine.agent import agent_models, agent_store, agent_toolkit

    monkeypatch.setenv("ADK_PRODUCTION", "1")
    monkeypatch.setattr(agent_models, "check_adapters", lambda: True)
    monkeypatch.setattr(agent_toolkit, "configured", lambda: object())
    monkeypatch.setattr(agent_store, "database_url", lambda: "postgresql://u:p@db.example/app")
    monkeypatch.setattr(agent_store, "status", lambda: {"configured": True, "ready": True, "reason": "ok"})

    patch_sa, make_url = _fake_sqlalchemy("postgresql")
    with patch_sa:
        wsgi.validate_engine_preflight()
    make_url.assert_called_once_with("postgresql://u:p@db.example/app")
