import json
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine  # noqa: E402
import dua_engine.agent.agent_suggest as agent_suggest  # noqa: E402

AGENTS = [{"id": "writer", "name": "Writer", "about": "Blog posts and captions"},
          {"id": "coach", "name": "Coach", "about": "Fitness plans"}]


def test_clean_agents_keeps_only_valid_rows_and_never_dua_ai():
    raw = [*AGENTS, {"id": "dua-ai", "name": "Dua AI"}, {"id": "Bad Id", "name": "x"}, {"id": "writer", "name": "Dup"},
           {"id": "empty", "name": "  "}, "junk", {"id": "long", "name": "N" * 300, "about": "A" * 900}]
    cleaned = agent_suggest.clean_agents(raw)
    assert [a["id"] for a in cleaned] == ["writer", "coach", "long"]
    assert len(cleaned[2]["name"]) == 100 and len(cleaned[2]["about"]) == 200
    assert agent_suggest.clean_agents("x") == [] and agent_suggest.clean_agents(None) == []
    assert len(agent_suggest.clean_agents([{"id": f"a{i}", "name": "A"} for i in range(40)])) == agent_suggest.MAX_AGENTS


def test_pick_returns_only_a_listed_agent():
    seen = {}

    def generate(prompt, schema):
        seen.update(prompt=prompt, schema=schema)
        return json.dumps({"agentId": "writer", "reason": "Blog likhne ke liye"})
    event = agent_suggest.pick("Ek blog post likho", AGENTS, generate)
    assert event == {"type": "agent_suggestion", "agentId": "writer", "agentName": "Writer", "reason": "Blog likhne ke liye"}
    assert seen["schema"]["properties"]["agentId"]["enum"] == ["writer", "coach", "none"]
    assert "Blog posts and captions" in seen["prompt"] and "Ek blog post likho" in seen["prompt"]
    assert agent_suggest.pick("hi", AGENTS, lambda p, s: '{"agentId": "none"}') is None
    assert agent_suggest.pick("hi", AGENTS, lambda p, s: '{"agentId": "someone-else"}') is None
    assert agent_suggest.pick("hi", AGENTS, lambda p, s: "not json") is None
    # A message that already @mentions an agent never asks the model.
    assert agent_suggest.pick("@Writer do it", AGENTS, lambda p, s: pytest.fail("no call")) is None


def run(producer):
    out = []
    producer(lambda kind, chunk=None: out.append((kind, chunk)) or True)
    return out


def test_with_suggestion_sends_the_pick_just_before_done():
    def produce(enqueue):
        enqueue("chunk", "answer")
        enqueue("done")
    wrapped = agent_suggest.with_suggestion(produce, "Blog likho", AGENTS,
                                            lambda p, s: '{"agentId": "writer", "reason": "fits"}')
    out = run(wrapped)
    assert [k for k, _ in out] == ["chunk", "event", "done"]
    assert out[1][1]["agentId"] == "writer"


def test_with_suggestion_fails_open():
    def produce(enqueue):
        enqueue("chunk", "answer")
        enqueue("done")

    def boom(prompt, schema):
        raise RuntimeError("model down")
    assert [k for k, _ in run(agent_suggest.with_suggestion(produce, "Blog likho", AGENTS, boom))] == ["chunk", "done"]
    # No agents or no text: the producer is returned untouched.
    assert agent_suggest.with_suggestion(produce, "Blog likho", [], boom) is produce
    assert agent_suggest.with_suggestion(produce, "", AGENTS, boom) is produce


class SuggestModel:
    def __init__(self):
        self.calls = []

    def generate_content(self, contents, stream=False, generation_config=None, tools=None):
        self.calls.append(generation_config or {})
        if (generation_config or {}).get("response_mime_type") == "application/json":
            return SimpleNamespace(text=json.dumps({"agentId": "writer", "reason": "Writing fits"}), candidates=[])
        if stream:
            return iter([SimpleNamespace(text="Sure", candidates=[])])
        return SimpleNamespace(text="Sure", candidates=[])


@pytest.fixture
def model(monkeypatch):
    m = SuggestModel()
    monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: m)
    monkeypatch.setattr(engine, "get_agent_model", lambda system: m)
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    return m


def events(response):
    return [json.loads(line[6:]) for line in response.get_data(as_text=True).splitlines() if line.startswith("data: ")]


BODY = {"model": "Dua", "messages": [{"role": "user", "text": "Ek blog post likho"}], "stream": True, "mode": "agent",
        "agentMode": "instant"}


def test_dua_ai_reply_ends_with_an_agent_suggestion(model):
    r = engine.app.test_client().post("/api/chat", json={**BODY, "agents": AGENTS})
    evs = events(r)
    assert [e["type"] for e in evs][-2:] == ["agent_suggestion", "done"]
    assert evs[-2] == {"type": "agent_suggestion", "agentId": "writer", "agentName": "Writer", "reason": "Writing fits"}


def test_no_agents_list_means_no_suggestion_call(model):
    r = engine.app.test_client().post("/api/chat", json=BODY)
    assert all(e["type"] != "agent_suggestion" for e in events(r))
    assert all(c.get("response_mime_type") != "application/json" for c in model.calls)


def test_agents_outside_agent_mode_are_ignored(model):
    body = {"model": "Dua", "messages": [{"role": "user", "text": "Ek blog post likho"}], "stream": True, "agents": AGENTS}
    r = engine.app.test_client().post("/api/chat", json=body)
    assert r.status_code == 200
    assert all(e["type"] != "agent_suggestion" for e in events(r))
