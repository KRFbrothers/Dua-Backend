"""3-tier cost routing (agent_models.ROLE_TIERS): env-only, every tier unset = the caller's default model."""
import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dua_engine.agent import agent_models

TIERS = ("ADK_LITE_MODEL", "ADK_FLASH_MODEL", "ADK_PRO_MODEL")


@pytest.fixture(autouse=True)
def plain(monkeypatch):
    for name in TIERS + ("ADK_MODELS_JSON", "GEMINI_AUTH"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ADK_GEMINI_RETRY", "0")  # plain names, no SDK objects


@pytest.mark.parametrize("role,tier", [
    ("fast", "lite"), ("classifier", "lite"), ("direct", "lite"),
    ("helper", "flash"), ("tool", "flash"),
    ("controller", "pro"), ("merger", "pro"), ("reviewer", "pro"), ("reviser", "pro")])
def test_roles_map_to_three_tiers(role, tier):
    assert agent_models.tier_for(role) == tier


def test_unset_tiers_keep_the_callers_default():
    for role in ("direct", "helper", "controller"):
        assert agent_models.resolve(role, "gemini-default") == "gemini-default"


def test_each_tier_selects_its_own_model(monkeypatch):
    monkeypatch.setenv("ADK_LITE_MODEL", "gemini-lite-x")
    monkeypatch.setenv("ADK_FLASH_MODEL", "gemini-flash-x")
    monkeypatch.setenv("ADK_PRO_MODEL", "gemini-pro-x")
    assert agent_models.resolve("direct", "gemini-default") == "gemini-lite-x"
    assert agent_models.resolve("classifier", "gemini-default") == "gemini-lite-x"
    assert agent_models.resolve("helper", "gemini-default") == "gemini-flash-x"
    for role in ("controller", "merger", "reviewer", "reviser"):
        assert agent_models.resolve(role, "gemini-default") == "gemini-pro-x"
    assert agent_models.resolve("unknown-role", "gemini-default") == "gemini-default"
    assert agent_models.resolve("reviewer", "gemini-explicit", tiered=False) == "gemini-explicit"


@pytest.mark.parametrize("bad", ["https://evil.test/m", "openai/gpt-x", "gemini x", "ollama/llama"])
def test_malformed_or_non_gemini_tier_values_are_ignored(monkeypatch, bad):
    monkeypatch.setenv("ADK_PRO_MODEL", bad)
    assert agent_models.resolve("controller", "gemini-default") == "gemini-default"


def test_adk_models_json_route_beats_the_tier(monkeypatch):
    pytest.importorskip("google.adk")
    monkeypatch.setenv("ADK_PRO_MODEL", "gemini-pro-x")
    monkeypatch.setenv("ADK_MODELS_JSON", '{"controller": ["gemini-route-x"]}')
    model = agent_models.resolve("controller", "gemini-default")
    assert getattr(model, "model", None) == "gemini-route-x"


def test_adk_pipeline_uses_the_tier_per_role(monkeypatch):
    import json

    from test_agent_adk import PLAN, cfg, fake_adk, make_env

    from dua_engine.agent import agent_adk
    monkeypatch.setenv("ADK_LITE_MODEL", "gemini-lite-x")
    monkeypatch.setenv("ADK_FLASH_MODEL", "gemini-flash-x")
    monkeypatch.setenv("ADK_PRO_MODEL", "gemini-pro-x")
    monkeypatch.delenv("DUA_ENABLE_LEGACY_LOOP", raising=False)
    made = {}
    adk, _ = fake_adk(json.dumps(PLAN), {"research": ["r"], "general": ["n"]}, merge_text="ok")
    base = adk.LlmAgent

    def agent(**kw):
        made[kw["name"]] = kw["model"]
        return base(**kw)
    adk.LlmAgent = agent
    text, _ = agent_adk.run(make_env([]), "x", "gemini-flash-default", "gemini-pro-default", cfg, adk=adk,
                            log=lambda m: None)
    assert text == "ok"
    assert made == {"controller": "gemini-pro-x", "research_agent": "gemini-flash-x",
                    "general_agent": "gemini-flash-x", "merger": "gemini-pro-x"}
    made.clear()
    adk2, _ = fake_adk('{"split": false}', {})
    adk2.LlmAgent = agent
    text, _ = agent_adk.run(make_env([]), "hi", "gemini-flash-default", "gemini-pro-default", cfg, adk=adk2,
                            log=lambda m: None)
    assert text == "DIRECT" and made["dua_direct"] == "gemini-lite-x"
