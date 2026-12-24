"""Tests for temporary and useMemory flags on Python engine POST /api/chat."""
import json
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.agent import agent_context

OWNER_ID = "11111111-2222-4333-8444-555555555555"
CONV_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
OWNER_HEADERS = {"Authorization": "Bearer owner-token-xyz"}
HISTORY = [{"role": "user", "text": "Hello"}]


def _sse_events(response):
    parsed = []
    for line in response.get_data(as_text=True).splitlines():
        if line.startswith("data: "):
            parsed.append(json.loads(line[6:]))
    return parsed


@pytest.fixture
def chat_client(monkeypatch):
    from flask import g

    def allow():
        g.owner_id = OWNER_ID
        g.owner_token = "owner-token-xyz"

    monkeypatch.setattr(engine, "owner_access_error", allow)
    monkeypatch.setattr(engine, "make_part", lambda text=None, **kwargs: text)
    monkeypatch.setattr(engine, "make_content", lambda role, parts: (role, parts))
    monkeypatch.setattr(engine, "HEARTBEAT_SECONDS", 5)

    def fake_chat_model(system, data):
        def generate(contents, stream=False, **kwargs):
            chunks = [SimpleNamespace(text="Hi ", candidates=[]), SimpleNamespace(text="there", candidates=[])]
            return iter(chunks) if stream else SimpleNamespace(text="Hi there", candidates=[])
        return SimpleNamespace(generate_content=generate)

    monkeypatch.setattr(engine, "get_chat_model", fake_chat_model)
    return engine.app.test_client()


@pytest.mark.parametrize("bad_value", ["true", 1, 0, None, []])
def test_api_chat_rejects_non_boolean_temporary_and_use_memory(chat_client, bad_value):
    res1 = chat_client.post("/api/chat", headers=OWNER_HEADERS, json={"messages": HISTORY, "temporary": bad_value})
    assert res1.status_code == 400
    assert res1.headers.get("Cache-Control") == "no-store"
    assert "error" in res1.get_json()

    res2 = chat_client.post("/api/chat", headers=OWNER_HEADERS, json={"messages": HISTORY, "useMemory": bad_value})
    assert res2.status_code == 400
    assert res2.headers.get("Cache-Control") == "no-store"
    assert "error" in res2.get_json()


@pytest.mark.parametrize("conflict", [
    {"conversation_id": CONV_ID},
    {"conversationId": CONV_ID},
    {"persistence": {"chatId": "c1"}},
    {"resumeRun": "run-123"},
])
def test_api_chat_rejects_temporary_combined_with_stateful_fields(chat_client, conflict):
    payload = {"messages": HISTORY, "temporary": True, **conflict}
    res = chat_client.post("/api/chat", headers=OWNER_HEADERS, json=payload)
    assert res.status_code == 400
    assert res.headers.get("Cache-Control") == "no-store"
    assert "error" in res.get_json()


def test_api_chat_temporary_skips_memory_lookup_message_save_and_artifact_save(chat_client, monkeypatch):
    mem_calls = []
    msg_calls = []
    art_calls = []
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **kw: mem_calls.append((a, kw)) or "- [global] secret")
    monkeypatch.setattr(agent_context, "save_conversation_message", lambda *a, **kw: msg_calls.append((a, kw)) or True)
    monkeypatch.setattr(agent_context, "save_chat_artifact", lambda *a, **kw: art_calls.append((a, kw)) or True)

    res = chat_client.post(
        "/api/chat",
        headers=OWNER_HEADERS,
        json={"messages": HISTORY, "stream": True, "temporary": True, "conversation_id": None, "resumeRun": None},
    )
    assert res.status_code == 200
    events = _sse_events(res)
    assert any(ev.get("type") == "done" for ev in events)
    assert mem_calls == []
    assert msg_calls == []
    assert art_calls == []


def test_api_chat_use_memory_false_skips_memory_lookup_but_saves_conversation_messages(chat_client, monkeypatch):
    mem_calls = []
    msg_calls = []
    art_calls = []
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **kw: mem_calls.append((a, kw)) or "- [global] secret")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **kw: None)
    monkeypatch.setattr(agent_context, "save_conversation_message", lambda *a, **kw: msg_calls.append((a, kw)) or True)
    monkeypatch.setattr(agent_context, "save_chat_artifact", lambda *a, **kw: art_calls.append((a, kw)) or True)

    res = chat_client.post(
        "/api/chat",
        headers=OWNER_HEADERS,
        json={"messages": HISTORY, "stream": True, "conversation_id": CONV_ID, "useMemory": False},
    )
    assert res.status_code == 200
    events = _sse_events(res)
    assert any(ev.get("type") == "done" for ev in events)
    assert mem_calls == []
    assert len(msg_calls) == 2
    assert msg_calls[0][0][3] == "user"
    assert msg_calls[1][0][3] == "assistant"


@pytest.mark.parametrize("flags", [
    {"temporary": True},
    {"useMemory": False},
])
def test_api_chat_rejects_remember_context_action_when_memory_disabled(chat_client, monkeypatch, flags):
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **kw: "")
    res = chat_client.post(
        "/api/chat",
        headers=OWNER_HEADERS,
        json={
            "messages": HISTORY,
            "mode": "agent",
            "stream": True,
            "contextActions": ["remember"],
            **flags,
        },
    )
    assert res.status_code == 400
    assert res.headers.get("Cache-Control") == "no-store"
    assert "remember" in res.get_json()["error"].lower()
