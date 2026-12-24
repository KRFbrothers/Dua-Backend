import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from owner_auth import OwnerAuthError


@pytest.fixture
def client(monkeypatch):
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("DUA_DISABLE_AGENT", raising=False)
    monkeypatch.delenv("DUA_MAINTENANCE", raising=False)
    monkeypatch.setattr(engine, "verify_owner", lambda _authorization: "owner-id")
    return engine.app.test_client()


def auth_post(client, path, payload):
    return client.post(path, json=payload, headers={"Authorization": "Bearer token"})


def test_plan_uses_only_research_checker_and_writer(client):
    response = auth_post(client, "/api/tasks/plan", {"prompt": "Research three competitors and write a document"})
    assert response.status_code == 200
    body = response.get_json()
    assert [agent["id"] for agent in body["agents"]] == ["research", "checker", "writer"]
    assert body["agents"][0]["tools"] == ["search"]
    assert body["agents"][1]["tools"] == []
    assert body["agents"][2]["tools"] == []
    assert [step["dependsOn"] for step in body["steps"]] == [[], ["research"], ["check"]]
    assert "memory" in body["agents"][0]["cannot"].lower()


def _reject_owner(_authorization):
    raise OwnerAuthError("Authentication required. Sign in from Profile before using online AI.", 401)


def test_missing_login_is_rejected(monkeypatch):
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.setattr(engine, "verify_owner", _reject_owner)
    response = engine.app.test_client().post("/api/tasks/plan", json={"prompt": "Research competitors"})
    assert response.status_code == 401


def test_agent_pause_stops_a_plan(client, monkeypatch):
    monkeypatch.setenv("DUA_DISABLE_AGENT", "1")
    response = auth_post(client, "/api/tasks/plan", {"prompt": "Research competitors"})
    assert response.status_code == 503
    assert response.get_json()["paused"] == "agent"


def test_research_stops_when_search_is_off(client, monkeypatch):
    monkeypatch.setenv("CHAT_WEB_SEARCH", "0")
    called = []
    monkeypatch.setattr(engine, "get_model", lambda system: called.append(system))
    response = auth_post(client, "/api/tasks/step", {"agent": "research", "prompt": "Find competitors", "inputs": {}})
    assert response.status_code == 200
    body = response.get_json()
    assert body["status"] == "failed"
    assert "Search is not connected" in body["error"]
    assert called == []


def test_checker_reads_research_without_search(client, monkeypatch):
    class Fake:
        def __init__(self):
            self.tools = "unset"
            self.contents = ""

        def generate_content(self, contents, stream=False, generation_config=None, tools=None):
            self.tools = tools
            self.contents = contents
            return SimpleNamespace(text="VERDICT: fail\nNo sources.")

    fake = Fake()
    monkeypatch.setattr(engine, "get_model", lambda _system: fake)
    response = auth_post(client, "/api/tasks/step", {
        "agent": "checker",
        "prompt": "Find competitors",
        "inputs": {"research": "A note with no sources.", "memory": "do not pass this memory"},
    })
    assert response.status_code == 200
    assert response.get_json()["status"] == "failed"
    assert fake.tools is None
    assert "A note with no sources." in fake.contents
    assert "do not pass this memory" not in fake.contents


def test_writer_does_not_receive_a_search_tool(client, monkeypatch):
    class Fake:
        def generate_content(self, contents, stream=False, generation_config=None, tools=None):
            self.tools = tools
            self.contents = contents
            return SimpleNamespace(text="# Brief\n\n- Item 1\n- Item 2")

    fake = Fake()
    monkeypatch.setattr(engine, "get_model", lambda _system: fake)
    response = auth_post(client, "/api/tasks/step", {
        "agent": "writer",
        "prompt": "Find competitors",
        "inputs": {"research": "Source: example.com\n\n- Fact A", "check": "VERDICT: pass\nLooks good.", "memory": "private note"},
    })
    body = response.get_json()
    assert body["status"] == "completed"
    assert body["output"] == "# Brief\n\n- Item 1\n- Item 2"
    assert fake.tools is None
    assert "Source: example.com\n\n- Fact A" in fake.contents
    assert "private note" not in fake.contents


def test_unknown_agent_is_refused(client):
    response = auth_post(client, "/api/tasks/step", {"agent": "email", "prompt": "Send the report", "inputs": {}})
    assert response.get_json()["status"] == "failed"
    assert "not available" in response.get_json()["error"]


def test_custom_team_plan_rejects_disallowed_tools_and_allows_search(client):
    rejected = auth_post(client, "/api/tasks/plan", {
        "prompt": "Email a summary",
        "team": [{"id": "mailer", "name": "Mailer", "tools": ["email"], "can": "Send email."}],
    })
    assert rejected.status_code == 400
    assert "not allowed" in rejected.get_json()["error"].lower()

    allowed = auth_post(client, "/api/tasks/plan", {
        "prompt": "Research and draft brief",
        "team": [
            {"id": "scout", "name": "Scout", "tools": ["search"], "can": "Search the web."},
            {"id": "editor", "name": "Editor", "tools": [], "can": "Write Markdown brief."},
        ],
    })
    assert allowed.status_code == 200
    plan = allowed.get_json()
    assert [a["id"] for a in plan["agents"]] == ["scout", "editor"]
    assert plan["agents"][0]["tools"] == ["search"]
    assert plan["agents"][1]["tools"] == []
    assert [s["dependsOn"] for s in plan["steps"]] == [[], ["scout"]]


def test_custom_agent_step_executes_with_spec_forwards_deps_blocks_memory_and_preserves_markdown(client, monkeypatch):
    seen = []

    class Fake:
        def __init__(self, system):
            self.system = system

        def generate_content(self, contents, stream=False, generation_config=None, tools=None):
            seen.append({"system": self.system, "contents": contents, "tools": tools})
            return SimpleNamespace(text="# Custom Brief\n\n- Finding 1\n- Finding 2")

    monkeypatch.setattr(engine, "get_model", lambda system: Fake(system))
    monkeypatch.setattr(engine, "google_search_tool", lambda: {"google_search": {}})

    # Step 1: custom agent with search tool attaches web search and fixed prohibitions.
    step1 = auth_post(client, "/api/tasks/step", {
        "agent": "scout",
        "prompt": "Compare two tools",
        "inputs": {},
        "agentSpec": {"id": "scout", "name": "Scout", "tools": ["search"], "can": "Find facts.", "cannot": "Send email."},
    })
    assert step1.status_code == 200
    assert step1.get_json()["status"] == "completed"
    assert step1.get_json()["output"] == "# Custom Brief\n\n- Finding 1\n- Finding 2"
    assert seen[-1]["tools"] == [{"google_search": {}}]
    assert "Never send email" in seen[-1]["system"]
    assert "memory" in seen[-1]["system"].lower()

    # Step 2: custom agent without search forwards dependency output, blocks memory, and attaches no tools.
    step2 = auth_post(client, "/api/tasks/step", {
        "agent": "editor",
        "prompt": "Compare two tools",
        "inputs": {"scout": "# Findings\n\n- Source A", "memory": "secret owner memory"},
        "agentSpec": {"id": "editor", "name": "Editor", "tools": [], "can": "Summarize findings.", "cannot": "Search web."},
    })
    assert step2.status_code == 200
    assert step2.get_json()["status"] == "completed"
    assert seen[-1]["tools"] is None
    assert "# Findings\n\n- Source A" in seen[-1]["contents"]
    assert "secret owner memory" not in seen[-1]["contents"]

    # Custom agent requesting a disallowed tool in agentSpec is refused.
    bad_tool = auth_post(client, "/api/tasks/step", {
        "agent": "mailer",
        "prompt": "Send email",
        "inputs": {},
        "agentSpec": {"id": "mailer", "name": "Mailer", "tools": ["email"], "can": "Send mail.", "cannot": "Nothing."},
    })
    assert bad_tool.status_code == 200
    assert bad_tool.get_json()["status"] == "failed"
    assert "not allowed" in bad_tool.get_json()["error"].lower()
