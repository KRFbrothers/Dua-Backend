import base64
import json
import os
import queue
import re
import sys
import threading
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine


class FakeModel:
    def __init__(self, chunks=("Hello", " there"), fail=False):
        self.chunks, self.fail, self.calls = chunks, fail, []
        self.systems = []

    def generate_content(self, contents, stream=False, generation_config=None, tools=None):
        self.calls.append((contents, stream))
        if self.fail:
            raise RuntimeError("secret internal detail")
        if stream:
            return iter([SimpleNamespace(text=c, candidates=[]) for c in self.chunks])
        return SimpleNamespace(text="".join(self.chunks))


@pytest.fixture
def fake(monkeypatch):
    model = FakeModel()
    systems = []
    monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: systems.append(system) or model)
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text) if data is None else ("data", mime_type, data))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.setattr(engine, "google_search_tool", lambda: "GOOGLE_SEARCH")
    model.systems = systems
    return model


@pytest.fixture
def client(monkeypatch):
    # These tests cover the existing chat contract; test_owner_auth exercises real verification.
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    return engine.app.test_client()


def events(response):
    body = response.get_data(as_text=True)
    return [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]


HISTORY = [{"role": "user", "text": "Hi"}, {"role": "model", "text": "Hello!"}, {"role": "user", "text": "My name?"}]


def test_stream_matches_app_wire_format(client, fake):
    r = client.post("/api/chat", json={"model": "Dua", "messages": HISTORY, "attachments": [], "memory": "", "stream": True, "mode": "auto"})
    assert r.status_code == 200 and r.headers["Content-Type"].startswith("text/event-stream")
    assert "event: text\ndata: " in r.get_data(as_text=True)
    assert events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]
    contents, stream = fake.calls[0]
    assert stream is True
    assert [c["role"] for c in contents] == ["user", "model", "user"]
    assert contents[2]["parts"] == [("text", "My name?")]


def test_non_stream_returns_text_json(client, fake):
    r = client.post("/api/chat", json={"model": "Gemini", "messages": HISTORY, "memory": "likes tea"})
    assert r.status_code == 200 and r.get_json() == {"text": "Hello there"}
    assert "likes tea" in fake.systems[-1]


def test_attachments_go_on_last_turn(client, fake):
    data = base64.b64encode(b"\x89PNG").decode()
    client.post("/api/chat", json={"messages": HISTORY, "attachments": [{"name": "a.png", "mimeType": "image/png", "data": data}], "stream": True})
    contents, _ = fake.calls[0]
    assert contents[-1]["parts"][1] == ("data", "image/png", b"\x89PNG")


def test_bad_inputs(client, fake):
    assert client.post("/api/chat", json={"messages": []}).status_code == 400
    assert client.post("/api/chat", json={"messages": [{"role": "model", "text": "x"}]}).status_code == 400
    assert client.post("/api/chat", json={"messages": HISTORY, "persistence": {}}).status_code == 400
    assert client.post("/api/chat", json={"messages": HISTORY, "attachments": [{"mimeType": "application/zip", "data": "AA=="}]}).status_code == 415
    assert fake.calls == []


def test_unsupported_model_gets_notice(client, fake):
    r = client.post("/api/chat", json={"model": "Claude", "messages": HISTORY, "stream": True, "web": "search"})
    assert events(r)[0]["type"] == "notice"


def test_errors_do_not_leak(client, fake):
    fake.fail = True
    r = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    assert events(r) == [{"type": "error", "message": engine.GENERIC_ERROR, "status": 502, "code": "upstream_error", "retryable": True}]
    assert "secret" not in r.get_data(as_text=True)


def test_shared_token(client, fake, monkeypatch):
    monkeypatch.setenv("DUA_APP_TOKEN", "abc")
    assert client.post("/api/chat", json={"messages": HISTORY}).status_code == 401
    assert client.post("/api/chat", json={"messages": HISTORY}, headers={"X-Dua-App-Token": "abc"}).status_code == 200
    assert client.get("/").status_code == 200


def test_file_metadata_text_is_included_on_its_original_user_turn(client, fake):
    history = [dict(HISTORY[0], files=[{"name": "voice.m4a", "transcript": "My name is Fareed"},
                                     {"name": "sales.csv", "extractedText": "Revenue,42"}]), *HISTORY[1:]]
    response = client.post("/api/chat", json={"messages": history})
    assert response.status_code == 200
    contents, _ = fake.calls[0]
    assert "My name is Fareed" in contents[0]["parts"][0][1]
    assert "Revenue,42" in contents[0]["parts"][0][1]
    assert contents[-1]["parts"] == [("text", "My name?")]


def test_follow_up_and_retry_keep_inline_parts_on_original_turns(client, fake):
    attachment = {"name": "a.pdf", "mimeType": "application/pdf", "data": base64.b64encode(b"pdf bytes").decode()}
    first = dict(HISTORY[0], attachments=[attachment], attachmentText="Original file text")
    for history in ([first, *HISTORY[1:]], [first]):
        response = client.post("/api/chat", json={"messages": history})
        assert response.status_code == 200
        contents, _ = fake.calls[-1]
        assert contents[0]["parts"][1] == ("data", "application/pdf", b"pdf bytes")
        assert "Original file text" in contents[0]["parts"][0][1]


def test_invalid_inline_history_attachments_and_large_file_text_are_rejected(client, fake):
    assert client.post("/api/chat", json={"messages": [dict(HISTORY[0], attachments=[{"mimeType": "application/pdf", "data": "bad!"}])]}).status_code == 400
    assert client.post("/api/chat", json={"messages": [dict(HISTORY[0], files=[{"transcript": "x" * engine.MAX_TURN_CHARS}])]}).status_code == 413
    assert fake.calls == []


@pytest.mark.parametrize("between_chunks", [False, True])
def test_heartbeats_while_vertex_waits_for_iterator_or_next_chunk(client, fake, monkeypatch, between_chunks):
    release = threading.Event()
    polls = []
    real_queue = queue.Queue

    def generate(contents, stream=False, generation_config=None):
        if not between_chunks:
            assert release.wait(3)
            return iter([SimpleNamespace(text="Late", candidates=[])])
        def chunks():
            yield SimpleNamespace(text="First", candidates=[])
            assert release.wait(3)
            yield SimpleNamespace(text="Late", candidates=[])
        return chunks()

    class PollQueue(real_queue):
        def get(self, block=True, timeout=None):
            polls.append(timeout)
            first_timeout = 2 if between_chunks else 1
            if first_timeout <= len(polls) < first_timeout + 2:
                raise queue.Empty
            if len(polls) >= first_timeout + 2:
                release.set()
            return super().get(block=block, timeout=2)

    monkeypatch.setattr(fake, "generate_content", generate)
    monkeypatch.setattr(engine.queue, "Queue", PollQueue)
    response = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    body = response.get_data(as_text=True)
    assert body.count(": heartbeat\n\n") == 3  # Immediate header flush + two 15-second polling intervals.
    assert polls and all(timeout == 15 for timeout in polls)
    # Wait pings use the existing progress shape and are Agent-mode only (see test_agent.py).
    assert not any(event.get("step") == "wait" for event in events(response))
    text = [event["delta"] for event in events(response) if event["type"] == "text"]
    assert text == (["First", "Late"] if between_chunks else ["Late"])
    assert events(response)[-1] == {"type": "done"}


def test_client_disconnect_stops_a_worker_blocked_on_a_full_queue(client, fake, monkeypatch):
    closed = threading.Event()
    def generate(contents, stream=False, generation_config=None):
        def chunks():
            try:
                for _ in range(10000):
                    yield SimpleNamespace(text="chunk", candidates=[])
            finally:
                closed.set()
        return chunks()
    monkeypatch.setattr(fake, "generate_content", generate)
    response = client.post("/api/chat", json={"messages": HISTORY, "stream": True}, buffered=False)
    response.close()
    assert closed.wait(2)


def test_vertex_error_after_partial_text_keeps_text_and_does_not_emit_done(client, fake, monkeypatch):
    def generate(contents, stream=False, generation_config=None):
        def chunks():
            yield SimpleNamespace(text="Partial", candidates=[])
            raise RuntimeError("secret Vertex detail")
        return chunks()
    monkeypatch.setattr(fake, "generate_content", generate)
    response = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    assert events(response) == [
        {"type": "text", "delta": "Partial"},
        {"type": "error", "message": engine.GENERIC_ERROR, "status": 502, "code": "upstream_error", "retryable": True},
    ]
    assert "secret Vertex detail" not in response.get_data(as_text=True)


def test_worker_preserves_truncation_state(client, fake, monkeypatch):
    monkeypatch.setattr(fake, "generate_content", lambda *args, **kwargs: iter([
        SimpleNamespace(text="Short", candidates=[SimpleNamespace(finish_reason=SimpleNamespace(name="MAX_TOKENS"))])
    ]))
    response = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    assert events(response)[-1] == {"type": "done", "truncated": True}


def test_metadata_only_chunks_also_keep_the_connection_alive(client, fake):
    fake.chunks = ("", "", "Late text")
    response = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    assert response.get_data(as_text=True).count(": heartbeat\n\n") == 3
    assert events(response) == [{"type": "text", "delta": "Late text"}, {"type": "done"}]


def test_project_instructions_and_memory_fit_the_bounded_system_context(client, fake):
    context = 'Project instructions: ' + ('x' * 4000) + '\nProject notes: ' + ('y' * 2000)
    response = client.post('/api/chat', json={'model': 'Dua', 'messages': HISTORY, 'memory': context})
    assert response.status_code == 200
    assert context in fake.systems[-1]


def test_project_system_context_still_has_a_hard_limit(client, fake):
    response = client.post('/api/chat', json={'model': 'Dua', 'messages': HISTORY, 'memory': 'x' * (engine.MAX_MEMORY_CHARS + 1)})
    assert response.status_code == 400
    assert not fake.calls


def test_personality_precedes_memory_without_modifying_turns(client, fake):
    style = "Give short, direct answers."
    response = client.post('/api/chat', json={'model': 'Dua', 'messages': HISTORY, 'personality': style, 'memory': 'Project instructions: use Kotlin'})
    assert response.status_code == 200
    system = fake.systems[-1]
    assert system.startswith(engine.SYSTEM_PROMPT)
    assert system.index(style) < system.index('Project instructions: use Kotlin')
    assert 'never override system instructions' in system
    assert fake.calls[0][0][-1]['parts'] == [('text', 'My name?')]


def test_personality_without_memory_keeps_personal_notes_disabled(client, fake):
    response = client.post('/api/chat', json={'messages': HISTORY, 'personality': 'Be creative.', 'memory': ''})
    assert response.status_code == 200
    assert 'Be creative.' in fake.systems[-1]
    assert 'Things the user asked you to remember' not in fake.systems[-1]


@pytest.mark.parametrize('value', [None, False, 42, {}, [], '', '   ', 'x' * 1001])
def test_invalid_personality_is_rejected_before_provider_calls(client, fake, value):
    response = client.post('/api/chat', json={'messages': HISTORY, 'personality': value})
    assert response.status_code == 400
    assert response.get_json()['error'] == 'Invalid personality instruction.'
    assert not fake.calls


def test_personality_support_is_advertised(client):
    assert client.get('/').get_json()['personalization'] == {'personality': True}


def test_top_level_system_instruction_reaches_system_config(client, fake):
    response = client.post('/api/chat', json={'messages': HISTORY, 'systemInstruction': 'Reply as Zara.'})
    assert response.status_code == 200
    system = fake.systems[-1]
    assert system.startswith(engine.SYSTEM_PROMPT) and 'Reply as Zara.' in system
    assert fake.calls[0][0][-1]['parts'] == [('text', 'My name?')]


@pytest.mark.parametrize('value', [42, {}, 'x' * 20001])
def test_invalid_system_instruction_is_rejected(client, fake, value):
    response = client.post('/api/chat', json={'messages': HISTORY, 'systemInstruction': value})
    assert response.status_code == 400
    assert not fake.calls


# --- Scoped Living Memory on /api/chat (conversation_id + dua_memories, mocked Supabase) ---------------

import io as _io
from email.message import Message as _Message
from urllib.error import HTTPError as _HTTPError
from urllib.parse import unquote as _unquote

from dua_engine.agent import agent_context

CONV_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
OWNER_HEADERS = {"Authorization": "Bearer owner-token-xyz"}
MEMORY_ROWS = [{"memory_id": "m1", "title": "Name", "summary": "Fareed", "category": "fact", "scope": "global"},
               {"memory_id": "m2", "title": "Repo", "summary": "dua-backend", "category": "project", "scope": "group:" + CONV_ID}]
MEMORY_TEXT = "- [global (fact)] Name: Fareed\n- [thread (project)] Repo: dua-backend"


class MemoryOpener:
    """Answers dua_memories reads with rows. Every request is recorded in requests."""

    def __init__(self, rows=None, error=None):
        self.rows, self.error, self.requests = rows or [], error, []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.error:
            raise self.error
        return _io.BytesIO(json.dumps(self.rows).encode())


@pytest.fixture
def memories(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "service-role-must-not-leak")
    opener = MemoryOpener(MEMORY_ROWS)
    monkeypatch.setattr(agent_context, "auth_opener", opener)
    return opener


@pytest.mark.parametrize("field", ["conversation_id", "conversationId"])
@pytest.mark.parametrize("value", ["not-a-uuid", "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee", 123, ["x"], CONV_ID + "\n"])
def test_invalid_conversation_id_is_400_before_any_call(client, fake, memories, field, value):
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={"model": "Dua", "messages": HISTORY, field: value})
    assert r.status_code == 400 and r.get_json() == {"error": "Invalid conversation ID."}
    assert not fake.calls and memories.requests == []


def test_valid_conversation_id_injects_scoped_memories_as_a_separate_system_block(client, fake, memories):
    r = client.post("/api/chat", headers=OWNER_HEADERS,
                    json={"model": "Dua", "messages": HISTORY, "memory": "likes tea", "conversation_id": CONV_ID})
    assert r.status_code == 200
    [memory_request] = [req for req in memories.requests if "/rest/v1/dua_memories?" in req.full_url]
    url = _unquote(memory_request.full_url)
    assert f"scope=in.(global,group:{CONV_ID})" in url and "owner_id=eq.verified-owner" in url
    assert memory_request.get_header("Authorization") == "Bearer owner-token-xyz"
    assert memory_request.get_header("Apikey") == "sb_publishable_test"
    assert "service-role-must-not-leak" not in str(memory_request.header_items())
    system = fake.systems[-1]
    assert agent_context.SCOPED_MEMORY_HEADER + MEMORY_TEXT in system
    assert system.index("likes tea") < system.index(agent_context.SCOPED_MEMORY_HEADER)


def test_missing_conversation_id_reads_global_memories_only(client, fake, memories):
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={"model": "Dua", "messages": HISTORY, "conversationId": ""})
    assert r.status_code == 200
    url = _unquote(memories.requests[0].full_url)
    assert "scope=eq.global" in url and "group:" not in url


def test_scoped_memories_do_not_count_against_the_client_memory_limit(client, fake, memories):
    memories.rows = [{"title": f"Fact {i}", "summary": "z" * 390, "category": "", "scope": "global"} for i in range(10)]
    client_memory = "m" * engine.MAX_MEMORY_CHARS
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={"model": "Dua", "messages": HISTORY, "memory": client_memory})
    assert r.status_code == 200
    assert client_memory in fake.systems[-1] and "- [global] Fact 0: " in fake.systems[-1]


def test_no_owner_token_skips_the_memory_read(client, fake, memories):
    r = client.post("/api/chat", json={"model": "Dua", "messages": HISTORY, "conversation_id": CONV_ID})
    assert r.status_code == 200 and memories.requests == []
    assert agent_context.SCOPED_MEMORY_HEADER not in fake.systems[-1]


@pytest.mark.parametrize("error", [TimeoutError("timed out"),
                                   _HTTPError("https://example.supabase.co", 500, "boom", _Message(), _io.BytesIO(b""))])
def test_supabase_timeout_or_500_falls_back_without_breaking_chat(client, fake, memories, error):
    memories.error = error
    r = client.post("/api/chat", headers=OWNER_HEADERS,
                    json={"model": "Dua", "messages": HISTORY, "stream": True, "conversation_id": CONV_ID})
    assert r.status_code == 200
    assert events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]
    assert agent_context.SCOPED_MEMORY_HEADER not in fake.systems[-1]


def test_agent_mode_gets_the_block_in_system_and_owner_memory_for_recall(client, fake, memories, monkeypatch):
    seen = {}

    def agent_producer(messages, attachments, system, owner, cancelled=None):
        seen["system"], seen["owner"] = system, owner
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "Fareed"})
            enqueue("done")
        return run

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "memory": "likes tea",
        "conversationId": CONV_ID})
    assert r.status_code == 200 and events(r)[-1] == {"type": "done"}
    # The same `system` feeds the casual reply, the fallback tool loop and ADK (adk_system).
    assert agent_context.SCOPED_MEMORY_HEADER + MEMORY_TEXT in seen["system"]
    assert seen["owner"]["memory"] == "likes tea\n\n" + MEMORY_TEXT
    assert seen["owner"]["adk_request"]["conversationId"] == CONV_ID


# --- Saving engine turns in dua_messages (conversation_id + owner token, mocked Supabase) ---------------

def _posted_rows(opener):
    return [json.loads(r.data) for r in opener.requests if r.get_method() == "POST"]


def test_streamed_reply_with_conversation_id_saves_user_turn_then_full_reply(client, fake, memories):
    r = client.post("/api/chat", headers=OWNER_HEADERS,
                    json={"model": "Dua", "messages": HISTORY, "stream": True, "conversation_id": CONV_ID})
    assert r.status_code == 200
    # The reply the app sees is unchanged.
    assert events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]
    rows = _posted_rows(memories)
    assert rows == [
        {"owner_id": "verified-owner", "conversation_id": CONV_ID, "role": "user", "content": "My name?"},
        {"owner_id": "verified-owner", "conversation_id": CONV_ID, "role": "assistant", "content": "Hello there"},
    ]
    posts = [r for r in memories.requests if r.get_method() == "POST"]
    assert all(p.full_url == "https://example.supabase.co/rest/v1/dua_messages" for p in posts)
    assert all(p.get_header("Authorization") == "Bearer owner-token-xyz" for p in posts)
    assert "service-role-must-not-leak" not in str([p.header_items() for p in posts])


def test_agent_reply_is_saved_with_the_dua_work_agent_id(client, fake, memories, monkeypatch):
    seen = {}

    def agent_producer(messages, attachments, system, owner, cancelled=None):
        seen["trace_context"] = owner["trace_context"]

        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "Fareed"})
            enqueue("done")
        return run

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert r.status_code == 200 and events(r)[-1] == {"type": "done"}
    row = _posted_rows(memories)[-1]
    trace_id = row.pop("trace_id")
    assert row == {"owner_id": "verified-owner", "conversation_id": CONV_ID,
                   "role": "assistant", "content": "Fareed", "agent_id": "dua-ai"}
    # No incoming traceparent: the engine fixed one trace id for the agent's Trace and the saved reply.
    assert re.fullmatch(r"[0-9a-f]{32}", trace_id) and seen["trace_context"] == {"trace_id": trace_id}
    # The user turn never carries a trace id.
    assert all("trace_id" not in r for r in _posted_rows(memories)[:-1])


def test_agent_reply_keeps_the_incoming_trace_id(client, fake, memories, monkeypatch):
    incoming = "4bf92f3577b34da6a3ce929d0e0e4736"

    def agent_producer(messages, attachments, system, owner, cancelled=None):
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "ok"})
            enqueue("done")
        return run

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    headers = {**OWNER_HEADERS, "traceparent": f"00-{incoming}-00f067aa0ba902b7-01"}
    r = client.post("/api/chat", headers=headers, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert events(r)[-1] == {"type": "done"}
    assert _posted_rows(memories)[-1]["trace_id"] == incoming


def test_plain_chat_reply_has_no_trace_id(client, fake, memories):
    client.post("/api/chat", headers=OWNER_HEADERS,
                json={"model": "Dua", "messages": HISTORY, "stream": True, "conversation_id": CONV_ID}).get_data()
    assert all("trace_id" not in row for row in _posted_rows(memories))


class _RefuseTraceId(MemoryOpener):
    """A database before migration 202612220001: an insert naming trace_id is a 400 (unknown column),
    or a 403 when the column exists without its insert grant."""

    def __init__(self, status=400):
        super().__init__()
        self.status = status

    def open(self, request, timeout=None):
        if request.get_method() == "POST" and "trace_id" in json.loads(request.data):
            self.requests.append(request)
            raise _HTTPError(request.full_url, self.status, "refused", _Message(), _io.BytesIO(b""))
        return super().open(request, timeout)


@pytest.mark.parametrize("status", [400, 403])
def test_reply_is_saved_without_trace_id_when_the_column_is_missing(monkeypatch, memories, status):
    opener = _RefuseTraceId(status)
    trace_id = "a" * 32
    assert agent_context.save_conversation_message("o", "t", CONV_ID, "assistant", "hi", trace_id=trace_id,
                                                   opener=opener) is True
    bodies = [json.loads(r.data) for r in opener.requests]
    assert [("trace_id" in b) for b in bodies] == [True, False]
    assert bodies[1] == {"owner_id": "o", "conversation_id": CONV_ID, "role": "assistant", "content": "hi"}


def test_trace_id_is_only_sent_when_valid_and_on_assistant_rows(memories):
    for role, trace_id in [("assistant", "A" * 32), ("assistant", "a" * 31), ("assistant", 7), ("user", "a" * 32)]:
        memories.requests.clear()
        assert agent_context.save_conversation_message("o", "t", CONV_ID, role, "hi", trace_id=trace_id) is True
        assert "trace_id" not in json.loads(memories.requests[-1].data), (role, trace_id)


def test_other_refusals_are_not_retried(memories):
    memories.error = _HTTPError("https://example.supabase.co", 409, "conflict", _Message(), _io.BytesIO(b""))
    assert agent_context.save_conversation_message("o", "t", CONV_ID, "assistant", "hi", trace_id="a" * 32) is False
    assert len(memories.requests) == 1


def test_without_conversation_id_or_owner_token_nothing_is_saved(client, fake, memories):
    client.post("/api/chat", headers=OWNER_HEADERS, json={"model": "Dua", "messages": HISTORY, "stream": True}).get_data()
    client.post("/api/chat", json={"model": "Dua", "messages": HISTORY, "stream": True,
                                   "conversation_id": CONV_ID}).get_data()
    assert _posted_rows(memories) == []


def test_non_stream_reply_is_not_saved(client, fake, memories):
    r = client.post("/api/chat", headers=OWNER_HEADERS,
                    json={"model": "Dua", "messages": HISTORY, "conversation_id": CONV_ID})
    assert r.status_code == 200 and _posted_rows(memories) == []


def test_a_refused_user_turn_skips_the_reply_save_and_chat_still_answers(client, fake, memories):
    memories.error = _HTTPError("https://example.supabase.co", 409, "conflict", _Message(), _io.BytesIO(b""))
    r = client.post("/api/chat", headers=OWNER_HEADERS,
                    json={"model": "Dua", "messages": HISTORY, "stream": True, "conversation_id": CONV_ID})
    assert events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]
    # Every Supabase call failed; the reply save was never attempted after the refused user turn.
    assert len([q for q in memories.requests if q.get_method() == "POST"]) == 1


def test_save_conversation_message_rejects_bad_input_without_a_call(memories):
    for args in [("", "t", CONV_ID, "user", "hi"), ("o", "", CONV_ID, "user", "hi"),
                 ("o", "t", "not-a-uuid", "user", "hi"), ("o", "t", CONV_ID, "system", "hi"),
                 ("o", "t", CONV_ID, "user", "   ")]:
        assert agent_context.save_conversation_message(*args) is False
    assert memories.requests == []


# Artifacts v2: chat auto-save. Same rules as apps/api/test/artifacts-v2.test.mjs.
ARTIFACT_PAGE = ("<!doctype html>\n<html><head><title>Bakery Landing</title></head><body><h1>Fresh bread</h1>"
                 + "<p>Daily loaves.</p>" * 20 + "</body></html>")


def test_detect_chat_artifact_finds_page_svg_image_markdown_and_long_document():
    web = agent_context.detect_chat_artifact("Here:\n```html\n" + ARTIFACT_PAGE + "\n```\nEnjoy.")
    assert web["kind"] == "website" and web["title"] == "Bakery Landing" and web["content"] == ARTIFACT_PAGE
    svg = agent_context.detect_chat_artifact('```svg\n<svg xmlns="http://www.w3.org/2000/svg"><title>Logo</title><circle r="4"/></svg>\n```')
    assert svg["kind"] == "image" and svg["title"] == "Logo"
    img = agent_context.detect_chat_artifact("Done: ![Sunset over Goa](https://cdn.example.com/a.png)")
    assert img["kind"] == "image" and img["url"] == "https://cdn.example.com/a.png" and img["title"] == "Sunset over Goa"
    md = agent_context.detect_chat_artifact("```markdown\n# Trip plan\n" + "Day plan line.\n" * 40 + "```")
    assert md["kind"] == "document" and md["title"] == "Trip plan"
    long = ("# Market report\n" + "Intro text. " * 60 + "\n## Findings\n" + "Point. " * 80
            + "\n## Next steps\n" + "Do it. " * 40)
    doc = agent_context.detect_chat_artifact(long)
    assert doc["kind"] == "document" and doc["title"] == "Market report" and doc["content"] == long


def test_detect_chat_artifact_ignores_plain_replies_and_unsafe_or_ambiguous_content():
    for text in ["Sure, Paris is the capital of France.", "```html\n<b>hi</b>\n```", "```js\nconsole.log(1)\n```",
                 "![x](javascript:alert(1))", "![x](https://u:p@cdn.example.com/a.png)",
                 "![a](https://x.example/a.png) ![b](https://x.example/b.png)", "# One heading\n" + "word " * 500,
                 "", None, "```html\n" + ARTIFACT_PAGE,
                 "```html\n<html><body>" + "x" * 200_001 + "</body></html>\n```"]:
        assert agent_context.detect_chat_artifact(text) is None, text[:40] if text else text


def test_detect_chat_artifact_titles_an_untitled_page_from_the_users_first_line():
    untitled = "<html><body>" + "<p>Menu item</p>" * 30 + "</body></html>"
    found = agent_context.detect_chat_artifact("```html\n" + untitled + "\n```", "Make a cafe menu page\nwith prices")
    assert found["title"] == "Make a cafe menu page"


def test_save_chat_artifact_writes_a_chat_row_and_version_one_with_the_owner_token(memories):
    artifact_id = agent_context.save_chat_artifact("verified-owner", "owner-token-xyz", CONV_ID.upper(),
                                                   "```html\n" + ARTIFACT_PAGE + "\n```", "bakery", agent_id="dua-ai")
    assert artifact_id and artifact_id.startswith("art_") and len(artifact_id) == 24
    posts = [r for r in memories.requests if r.get_method() == "POST"]
    assert [p.full_url for p in posts] == ["https://example.supabase.co/rest/v1/dua_artifacts",
                                           "https://example.supabase.co/rest/v1/dua_artifact_versions"]
    row, version = (json.loads(p.data) for p in posts)
    assert row["source"] == "chat" and row["kind"] == "website" and row["saved"] is False
    assert row["conversation_id"] == CONV_ID and row["agent_id"] == "dua-ai" and row["owner_id"] == "verified-owner"
    assert row["size_bytes"] == len(ARTIFACT_PAGE.encode()) and row["title"] == "Bakery Landing"
    assert row["preview"] and "<" not in row["preview"] and len(row["preview"]) <= agent_context.ARTIFACT_PREVIEW_MAX
    assert version == {"owner_id": "verified-owner", "artifact_id": artifact_id, "version_num": 1,
                       "content": ARTIFACT_PAGE.replace("<!doctype html>", "<!DOCTYPE html>", 1),
                       "prompt_note": "Saved from chat"}
    assert all(p.get_header("Authorization") == "Bearer owner-token-xyz" for p in posts)
    assert "service-role-must-not-leak" not in str([p.header_items() for p in posts])


def test_save_chat_artifact_does_nothing_for_plain_text_switched_off_or_without_owner(memories, monkeypatch):
    page = "```html\n" + ARTIFACT_PAGE + "\n```"
    assert agent_context.save_chat_artifact("o", "t", CONV_ID, "Just text.") is None
    assert agent_context.save_chat_artifact("", "t", CONV_ID, page) is None
    assert agent_context.save_chat_artifact("o", "", CONV_ID, page) is None
    monkeypatch.setenv("DISABLE_ARTIFACT_AUTOSAVE", "1")
    assert agent_context.save_chat_artifact("o", "t", CONV_ID, page) is None
    assert memories.requests == []


def test_save_chat_artifact_drops_bad_ids_and_never_raises(memories):
    agent_context.save_chat_artifact("o", "t", "not-a-uuid", "```html\n" + ARTIFACT_PAGE + "\n```", agent_id="Bad Id")
    row = json.loads(memories.requests[0].data)
    assert row["conversation_id"] is None and row["agent_id"] is None
    memories.error = _HTTPError("https://example.supabase.co", 400, "bad", _Message(), _io.BytesIO(b""))
    memories.requests.clear()
    assert agent_context.save_chat_artifact("o", "t", CONV_ID, "```html\n" + ARTIFACT_PAGE + "\n```") is None
    assert len(memories.requests) == 1  # version 1 is never written when the artifact row is refused


def test_streamed_reply_with_a_page_is_saved_to_the_library_after_the_message(client, fake, memories, monkeypatch):
    def agent_producer(messages, attachments, system, owner, cancelled=None):
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "```html\n" + ARTIFACT_PAGE + "\n```"})
            enqueue("done")
        return run

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert r.status_code == 200 and events(r)[-1] == {"type": "done"}
    urls = [p.full_url.rsplit("/", 1)[-1] for p in memories.requests if p.get_method() == "POST"]
    assert urls == ["dua_messages", "dua_messages", "dua_artifacts", "dua_artifact_versions"]
    artifact = _posted_rows(memories)[2]
    assert artifact["agent_id"] == "dua-ai" and artifact["conversation_id"] == CONV_ID and artifact["source"] == "chat"


def test_artifact_preview_matches_the_node_rules():
    assert agent_context.artifact_preview("<html><style>a{color:red}</style><body><h1>Hi &amp; bye</h1><p>Para</p></body></html>") == "Hi & bye Para"
    assert agent_context.artifact_preview("# Title\n\n- **bold** [link](https://x.test) ![pic](https://y.test/a.png)") == "Title bold link"
    assert agent_context.artifact_preview('<svg><circle r="1"/></svg>') == ""
    assert agent_context.artifact_preview("<p>a &amp;lt;b&amp;gt; c</p>") == "a &lt;b&gt; c"
    long = agent_context.artifact_preview("word " * 200)
    assert len(long) == agent_context.ARTIFACT_PREVIEW_MAX and long.endswith("\u2026")



# --- Chat channels (202701020001): the channel block and the opt-in flags reach the agent ---------------------
def test_a_channel_chat_gets_its_block_and_the_agent_gets_the_channel(client, fake, memories, monkeypatch):
    seen = {}

    def agent_producer(messages, attachments, system, owner, cancelled=None):
        seen["system"], seen["owner"] = system, owner
        def run(enqueue):
            enqueue("done")
        return run

    calls = []

    def load(owner_id, token, conversation_id):
        calls.append((owner_id, token, conversation_id))
        return {"id": conversation_id, "title": "Email", "everything": False, "rules": ["Skip ads"]}

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    monkeypatch.setattr(agent_context, "load_channel_context", load)
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID,
        "channelRules": True, "channelLinks": True})
    assert r.status_code == 200
    assert calls == [("verified-owner", "owner-token-xyz", CONV_ID)]
    assert 'channel "Email"' in seen["system"] and "- Skip ads" in seen["system"] and "save_channel_rule" in seen["system"]
    assert seen["owner"]["channel"] == {"id": CONV_ID, "title": "Email"} and seen["owner"]["channel_rule_events"] is True


def test_plain_chat_in_a_channel_follows_the_rules_without_the_tool(client, fake, memories, monkeypatch):
    monkeypatch.setattr(agent_context, "load_channel_context",
                        lambda *a: {"id": CONV_ID, "title": "Email", "everything": False, "rules": ["Skip ads"]})
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={"model": "Dua", "messages": HISTORY, "conversationId": CONV_ID})
    assert r.status_code == 200
    assert "- Skip ads" in fake.systems[-1] and "save_channel_rule" not in fake.systems[-1]


# --- Partial reply persistence with status metadata (202701070003) ------------------------------------------
def test_disconnect_mid_stream_persists_partial_reply_and_skips_artifact_autosave(client, fake, memories, monkeypatch):
    artifact_calls = []
    monkeypatch.setattr(agent_context, "save_chat_artifact", lambda *a, **k: artifact_calls.append(a))

    def agent_producer(messages, attachments, system, owner, cancelled=None):
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "```html\n" + ARTIFACT_PAGE + "\n```"})
            # Keep producer alive until client disconnects (cancelled becomes True).
            while not (cancelled and cancelled()):
                engine.threading.Event().wait(0.01)
        return run

    monkeypatch.setattr(engine, "agent_producer", agent_producer)
    r = client.post("/api/chat", headers=OWNER_HEADERS, buffered=False, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert r.status_code == 200
    stream_iter = iter(r.response)
    saw_text = False
    for raw_chunk in stream_iter:
        if b'"type": "text"' in raw_chunk:
            saw_text = True
            break
    assert saw_text is True
    # Simulate client disconnect before "done".
    r.close()

    rows = _posted_rows(memories)
    assert [row["role"] for row in rows] == ["user", "assistant"]
    assert rows[1]["status"] == "partial"
    assert "Bakery Landing" in rows[1]["content"]
    assert artifact_calls == [], "partial replies must skip artifact auto-save"


def test_stream_error_after_text_persists_partial_reply_and_before_text_skips_insert(client, fake, memories, monkeypatch):
    def mid_stream_fail(messages, attachments, system, owner, cancelled=None):
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "Halfway answer"})
            enqueue("error")
        return run

    monkeypatch.setattr(engine, "agent_producer", mid_stream_fail)
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert r.status_code == 200
    ev = events(r)
    assert any(e.get("type") == "text" for e in ev) and ev[-1]["type"] == "error"
    rows = _posted_rows(memories)
    assert [row["role"] for row in rows] == ["user", "assistant"]
    assert rows[1]["content"] == "Halfway answer"
    assert rows[1]["status"] == "partial"

    # Error before any text arrives must not insert an empty assistant row.
    memories.requests.clear()

    def early_fail(messages, attachments, system, owner, cancelled=None):
        def run(enqueue):
            enqueue("error")
        return run

    monkeypatch.setattr(engine, "agent_producer", early_fail)
    r2 = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID})
    assert r2.status_code == 200
    assert events(r2)[-1]["type"] == "error"
    assert [row["role"] for row in _posted_rows(memories)] == ["user"]


class _RefuseColumns(MemoryOpener):
    def __init__(self, refused_cols, status=400):
        super().__init__()
        self.refused_cols = set(refused_cols)
        self.status = status

    def open(self, request, timeout=None):
        if request.get_method() == "POST":
            body = json.loads(request.data)
            if any(col in body for col in self.refused_cols):
                self.requests.append(request)
                raise _HTTPError(request.full_url, self.status, "refused", _Message(), _io.BytesIO(b""))
        return super().open(request, timeout)


@pytest.mark.parametrize("status_code", [400, 403])
def test_save_conversation_message_falls_back_without_status_before_migration(memories, status_code):
    opener = _RefuseColumns({"status"}, status=status_code)
    trace_id = "b" * 32
    assert agent_context.save_conversation_message(
        "o", "t", CONV_ID, "assistant", "partial hi", trace_id=trace_id, status="partial", opener=opener
    ) is True
    bodies = [json.loads(r.data) for r in opener.requests]
    assert len(bodies) == 2
    assert bodies[0]["status"] == "partial" and bodies[0]["trace_id"] == trace_id
    assert "status" not in bodies[1] and bodies[1]["trace_id"] == trace_id



# --- The owner's Stop, read from dua_conversations.stopped_run_id ---------------------------------------

RUN_ID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"


def _stoppable_producer(ended):
    def agent_producer(messages, attachments, system, owner, cancelled=lambda: False):
        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "Halfway answer"})
            for _ in range(500):
                if cancelled():
                    ended.append("stopped")
                    return
                engine.threading.Event().wait(0.01)
            ended.append("finished")
            enqueue("done")
        return run
    return agent_producer


def test_owner_stop_ends_a_run_whose_connection_is_still_open(client, fake, memories, monkeypatch):
    from dua_engine.chat import routes
    ended, asked = [], []
    monkeypatch.setattr(routes, "STOP_POLL_SECONDS", 0.05)
    monkeypatch.setattr(agent_context, "run_stopped", lambda *a, **k: asked.append(a) or len(asked) > 2)
    monkeypatch.setattr(engine, "agent_producer", _stoppable_producer(ended))
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "messages": HISTORY, "conversationId": CONV_ID,
        "runId": RUN_ID.upper()})
    assert r.status_code == 200
    ev = events(r)
    assert ended == ["stopped"]
    assert asked[0] == ("verified-owner", "owner-token-xyz", CONV_ID, RUN_ID)
    assert not any(e["type"] in ("done", "error") for e in ev)
    rows = _posted_rows(memories)
    assert [(row["role"], row.get("status")) for row in rows] == [("user", None), ("assistant", "partial")]


def test_a_chat_without_run_id_never_asks_for_stop_and_a_bad_one_is_400(client, fake, memories, monkeypatch):
    from dua_engine.chat import routes
    asked = []
    monkeypatch.setattr(routes, "STOP_POLL_SECONDS", 0.0)
    monkeypatch.setattr(agent_context, "run_stopped", lambda *a, **k: asked.append(a))
    body = {"model": "Dua", "messages": HISTORY, "stream": True, "conversation_id": CONV_ID}
    assert events(client.post("/api/chat", headers=OWNER_HEADERS, json=body))[-1] == {"type": "done"}
    assert asked == []
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={**body, "runId": "not-a-uuid"})
    assert r.status_code == 400 and r.get_json() == {"error": "Invalid runId."}


# --- Plain chat asked by dua-api (DUA_CHAT_ENGINE, apps/api/src/core/chat-engine.mjs) --------------------

def test_reply_usage_puts_the_last_token_counts_and_the_model_on_done_only_when_asked(client, fake, monkeypatch):
    counts = [SimpleNamespace(prompt_token_count=12, candidates_token_count=3, thoughts_token_count=None),
              SimpleNamespace(prompt_token_count=12, candidates_token_count=9, thoughts_token_count=4)]
    counted = []
    monkeypatch.setattr(engine, "add_tokens", lambda *a: counted.append(a))
    monkeypatch.setattr(fake, "model_name", "gemini-test", raising=False)
    monkeypatch.setattr(fake, "generate_content", lambda *a, **k: iter(
        [SimpleNamespace(text="Hi", candidates=[], usage_metadata=item) for item in counts]))
    body = {"model": "Dua", "messages": HISTORY, "stream": True}
    assert events(client.post("/api/chat", json={**body, "replyUsage": True}))[-1] == {
        "type": "done", "usage": {"inputTokens": 12, "outputTokens": 9, "reasoningTokens": 4}, "model": "gemini-test"}
    assert events(client.post("/api/chat", json=body))[-1] == {"type": "done"}
    assert events(client.post("/api/chat", json={**body, "replyUsage": "yes"}))[-1] == {"type": "done"}
    assert counted == []  # dua-api adds these tokens to the shared daily count, never the engine too


def test_reply_usage_without_counts_leaves_done_unchanged(client, fake):
    r = client.post("/api/chat", json={"model": "Dua", "messages": HISTORY, "stream": True, "replyUsage": True})
    assert events(r)[-1] == {"type": "done"}


def test_stop_conversation_id_only_watches_for_stop_and_never_loads_or_saves(client, fake, memories, monkeypatch):
    from dua_engine.chat import routes
    asked, closed = [], []

    def endless(*a, **k):
        try:
            while True:
                engine.threading.Event().wait(0.01)
                yield SimpleNamespace(text="more ", candidates=[])
        finally:
            closed.append(True)

    monkeypatch.setattr(routes, "STOP_POLL_SECONDS", 0.05)
    monkeypatch.setattr(agent_context, "run_stopped", lambda *a, **k: asked.append(a) or len(asked) > 2)
    monkeypatch.setattr(fake, "generate_content", endless)
    body = {"model": "Dua", "messages": HISTORY, "stream": True, "useMemory": False, "runId": RUN_ID}
    ev = events(client.post("/api/chat", headers=OWNER_HEADERS, json={**body, "stopConversationId": CONV_ID}))
    assert not any(e["type"] in ("done", "error") for e in ev)
    assert asked[0] == ("verified-owner", "owner-token-xyz", CONV_ID, RUN_ID)
    assert closed == [True]  # the model stream was closed, so it stops costing tokens
    assert memories.requests == []
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={**body, "stopConversationId": "not-a-uuid"})
    assert r.status_code == 400 and r.get_json() == {"error": "Invalid conversation ID."}


def test_run_stopped_reads_the_owners_row_and_only_a_missing_column_ends_the_watch(memories):
    def ask(opener):
        return agent_context.run_stopped("verified-owner", "owner-token-xyz", CONV_ID, RUN_ID, opener=opener)

    stopped = MemoryOpener([{"stopped_run_id": RUN_ID}])
    assert ask(stopped) is True
    [request] = stopped.requests
    assert f"id=eq.{CONV_ID}" in request.full_url and "owner_id=eq.verified-owner" in request.full_url
    assert request.get_header("Authorization") == "Bearer owner-token-xyz"
    assert ask(MemoryOpener([{"stopped_run_id": CONV_ID}])) is False  # an older run was stopped, not this one
    assert ask(MemoryOpener([{"stopped_run_id": None}])) is False
    assert ask(MemoryOpener([])) is False
    assert ask(MemoryOpener(error=TimeoutError())) is False
    assert ask(MemoryOpener(error=_HTTPError("u", 503, "", _Message(), None))) is False
    assert ask(MemoryOpener(error=_HTTPError("u", 400, "", _Message(), None))) is None
