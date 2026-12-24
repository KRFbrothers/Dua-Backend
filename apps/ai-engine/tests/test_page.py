"""Tests for the single-call website page endpoint (POST /api/page)."""

import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as engine
from dua_engine.chat import page as page_mod


def _authed_client(monkeypatch):
    monkeypatch.setenv("DUA_ALLOWED_EMAIL", "owner@example.com")
    monkeypatch.setenv("DUA_REQUIRE_LOGIN", "0")
    monkeypatch.setattr(engine, "_TOKEN_USAGE", {})
    monkeypatch.setattr(engine, "verify_owner", lambda _auth="": "owner-1")
    return engine.app.test_client()


def test_page_requires_owner_and_rejects_an_empty_topic(monkeypatch):
    client = _authed_client(monkeypatch)

    def deny(_auth=""):
        raise engine.OwnerAuthError("Dua AI is only for the owner account.", 403)

    monkeypatch.setattr(engine, "verify_owner", deny)
    denied = client.post("/api/page", json={"topic": "A cafe page"})
    assert denied.status_code == 403

    client = _authed_client(monkeypatch)
    empty = client.post("/api/page", json={"topic": "   "})
    assert empty.status_code == 400
    missing = client.post("/api/page", json={})
    assert missing.status_code == 400


def test_page_respects_kill_switches_with_zero_model_calls(monkeypatch):
    client = _authed_client(monkeypatch)
    calls = 0

    def fail_if_called(_system):
        nonlocal calls
        calls += 1
        return SimpleNamespace(generate_content=lambda *a, **kw: SimpleNamespace(text="should not run"))

    monkeypatch.setattr(engine, "get_model", fail_if_called)
    monkeypatch.setenv("DUA_MAINTENANCE", "1")
    paused = client.post("/api/page", json={"topic": "A cafe page"})
    assert paused.status_code == 503
    assert calls == 0

    monkeypatch.delenv("DUA_MAINTENANCE", raising=False)
    monkeypatch.setenv("DUA_DISABLE_AGENT", "1")
    stopped = client.post("/api/page", json={"topic": "A cafe page"})
    assert stopped.status_code == 503
    assert calls == 0


def test_page_makes_one_model_call_and_enforces_daily_token_limit(monkeypatch):
    client = _authed_client(monkeypatch)
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "100")
    calls = 0

    class _FakeModel:
        model_name = "gemini-test"

        def generate_content(self, prompt, **kwargs):
            nonlocal calls
            calls += 1
            assert "<topic>" in prompt
            assert "Cafe page" in prompt
            assert kwargs["generation_config"]["max_output_tokens"] == page_mod.PAGE_MAX_OUTPUT_TOKENS
            usage = SimpleNamespace(prompt_token_count=40, candidates_token_count=20, total_token_count=60)
            return SimpleNamespace(
                text="<!DOCTYPE html><html><body><h1>Cafe</h1></body></html>",
                usage_metadata=usage,
                model_version="gemini-test",
            )

    monkeypatch.setattr(engine, "get_model", lambda _system: _FakeModel())

    ok = client.post("/api/page", json={"topic": "Cafe page"})
    assert ok.status_code == 200
    assert ok.headers["Cache-Control"] == "no-store"
    assert calls == 1
    assert engine.tokens_used_today("owner-1") == 60
    assert "<h1>Cafe</h1>" in ok.get_json()["html"]
    assert "100 KB" in page_mod.PAGE_SYSTEM

    engine.add_tokens("owner-1", 40)
    blocked = client.post("/api/page", json={"topic": "Cafe page"})
    assert blocked.status_code == 429
    assert blocked.get_json()["code"] == "token_limit"
    assert calls == 1


def test_page_does_not_call_the_model_again_when_generation_fails(monkeypatch):
    client = _authed_client(monkeypatch)
    calls = 0

    class _FailingModel:
        model_name = "gemini-test"

        def generate_content(self, prompt, **kwargs):
            nonlocal calls
            calls += 1
            raise RuntimeError("provider down")

    monkeypatch.setattr(engine, "get_model", lambda _system: _FailingModel())
    failed = client.post("/api/page", json={"topic": "Cafe page"})
    assert failed.status_code == 502
    assert calls == 1

    class _EmptyModel:
        model_name = "gemini-test"

        def generate_content(self, prompt, **kwargs):
            nonlocal calls
            calls += 1
            return SimpleNamespace(text="   ", usage_metadata=None, model_version="gemini-test")

    monkeypatch.setattr(engine, "get_model", lambda _system: _EmptyModel())
    empty = client.post("/api/page", json={"topic": "Cafe page"})
    assert empty.status_code == 502
    assert calls == 2


def test_page_slides_kind_makes_one_slides_call_and_enforces_daily_token_limit(monkeypatch):
    client = _authed_client(monkeypatch)
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "100")
    systems = []
    prompts = []

    class _FakeModel:
        model_name = "gemini-test"

        def generate_content(self, prompt, **kwargs):
            prompts.append(prompt)
            usage = SimpleNamespace(prompt_token_count=40, candidates_token_count=20, total_token_count=60)
            return SimpleNamespace(
                text="<!DOCTYPE html><html><body><section>One</section></body></html>",
                usage_metadata=usage,
                model_version="gemini-test",
            )

    def fake_get_model(system):
        systems.append(system)
        return _FakeModel()

    monkeypatch.setattr(engine, "get_model", fake_get_model)

    ok = client.post("/api/page", json={"topic": "Cafe deck", "kind": "slides"})
    assert ok.status_code == 200
    assert "<section>" in ok.get_json()["html"]
    assert len(prompts) == 1 and "slide deck" in prompts[0] and "<topic>" in prompts[0]
    assert systems == [page_mod.SLIDES_SYSTEM]
    assert "5 and 10 slides" in page_mod.SLIDES_SYSTEM and "scroll-snap" in page_mod.SLIDES_SYSTEM
    assert "JavaScript" in page_mod.SLIDES_SYSTEM
    assert engine.tokens_used_today("owner-1") == 60

    engine.add_tokens("owner-1", 40)
    blocked = client.post("/api/page", json={"topic": "Cafe deck", "kind": "slides"})
    assert blocked.status_code == 429
    assert blocked.get_json()["code"] == "token_limit"
    assert len(prompts) == 1


def test_page_rejects_an_unknown_kind_and_an_empty_slides_topic(monkeypatch):
    client = _authed_client(monkeypatch)
    calls = 0

    def fail_if_called(_system):
        nonlocal calls
        calls += 1
        return SimpleNamespace(generate_content=lambda *a, **kw: SimpleNamespace(text="should not run"))

    monkeypatch.setattr(engine, "get_model", fail_if_called)
    assert client.post("/api/page", json={"topic": "Cafe", "kind": "spreadsheet"}).status_code == 400
    assert client.post("/api/page", json={"topic": "   ", "kind": "slides"}).status_code == 400
    assert calls == 0


def test_html_prompts_include_wcag_22_baseline_rules():
    for system_prompt in (page_mod.PAGE_SYSTEM, page_mod.SLIDES_SYSTEM):
        assert page_mod.HTML_WCAG_RULES in system_prompt
        assert "lang" in system_prompt and "<html>" in system_prompt
        assert "<title>" in system_prompt
        assert "<main>" in system_prompt and "<h1>" in system_prompt
        assert "4.5:1" in system_prompt and "3:1" in system_prompt
        assert ":focus-visible" in system_prompt
        assert 'alt=""' in system_prompt and 'aria-hidden="true"' in system_prompt
        assert "Do not use a script tag" in system_prompt


def test_slides_system_requires_prefers_reduced_motion_override():
    assert page_mod.SLIDES_MOTION_RULE in page_mod.SLIDES_SYSTEM
    assert "prefers-reduced-motion: reduce" in page_mod.SLIDES_SYSTEM
    assert "scroll-snap-type: none" in page_mod.SLIDES_SYSTEM
    assert "prefers-reduced-motion" not in page_mod.PAGE_SYSTEM

