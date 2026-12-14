"""Tests for the single-call Morning brief engine endpoint (POST /api/brief)."""

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as engine  # noqa: E402
from dua_engine.chat import brief as brief_mod  # noqa: E402


def _authed_client(monkeypatch):
    monkeypatch.setenv("DUA_ALLOWED_EMAIL", "owner@example.com")
    monkeypatch.setenv("DUA_REQUIRE_LOGIN", "0")
    monkeypatch.setattr(engine, "_TOKEN_USAGE", {})
    monkeypatch.setattr(engine, "verify_owner", lambda req=None: ({"id": "owner-1", "email": "owner@example.com"}, None))
    return engine.app.test_client()


def test_brief_requires_owner_and_validates_payload(monkeypatch):
    client = _authed_client(monkeypatch)
    monkeypatch.setattr(
        engine, "verify_owner",
        lambda req=None: (None, ({"error": "Dua AI is only for the owner account."}, 403)),
    )
    denied = client.post("/api/brief", json={"summary": "Open tasks (1):\n- Check logs"})
    assert denied.status_code == 403

    client = _authed_client(monkeypatch)
    empty = client.post("/api/brief", json={"summary": "   "})
    assert empty.status_code == 400


def test_brief_respects_kill_switches_with_zero_model_calls(monkeypatch):
    client = _authed_client(monkeypatch)
    calls = 0

    def fail_if_called(_system):
        nonlocal calls
        calls += 1
        return SimpleNamespace(generate_content=lambda *a, **kw: SimpleNamespace(text="should not run"))

    monkeypatch.setattr(engine, "get_model", fail_if_called)
    monkeypatch.setenv("DUA_MAINTENANCE", "1")
    r_maint = client.post("/api/brief", json={"summary": "Open tasks (1): A"})
    assert r_maint.status_code == 503
    assert calls == 0

    monkeypatch.delenv("DUA_MAINTENANCE", raising=False)
    monkeypatch.setenv("DUA_DISABLE_AGENT", "1")
    r_agent = client.post("/api/brief", json={"summary": "Open tasks (1): A"})
    assert r_agent.status_code == 503
    assert calls == 0


def test_brief_makes_one_model_call_and_enforces_daily_token_limit(monkeypatch):
    client = _authed_client(monkeypatch)
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "100")
    calls = 0

    class _FakeModel:
        def generate_content(self, prompt, **kwargs):
            nonlocal calls
            calls += 1
            assert "<summary_data>" in prompt
            assert "Check deployment" in prompt
            usage = SimpleNamespace(prompt_token_count=40, candidates_token_count=20, total_token_count=60)
            return SimpleNamespace(
                text="## Morning\n- **Today schedule:** 09:00 Check backups\n- Open task: Check deployment\n- Everything looks on track.",
                usage_metadata=usage,
                model_version="gemini-test",
            )

    monkeypatch.setattr(engine, "get_model", lambda _system: _FakeModel())

    ok = client.post("/api/brief", json={"summary": "Open tasks (1):\n- Check deployment"})
    assert ok.status_code == 200
    assert ok.headers["Cache-Control"] == "no-store"
    body = ok.get_json()
    assert calls == 1
    assert engine.tokens_used_today("owner-1") == 60
    assert "Today schedule: 09:00 Check backups" in body["text"]
    assert "**" not in body["text"]

    # Exceeding AGENT_DAILY_TOKEN_LIMIT blocks any further brief model call cleanly.
    engine.add_tokens("owner-1", 40)
    blocked = client.post("/api/brief", json={"summary": "Open tasks (1):\n- Check deployment"})
    assert blocked.status_code == 429
    assert blocked.get_json()["code"] == "token_limit"
    assert calls == 1


def test_clean_brief_text_bounds_to_five_plain_lines():
    raw = "```\n# Heading\n- Line 1\n* Line 2\n**Line 3**\nLine 4\nLine 5\nLine 6\n```"
    cleaned = brief_mod.clean_brief_text(raw)
    assert cleaned.splitlines() == ["Heading", "Line 1", "Line 2", "Line 3", "Line 4"]
