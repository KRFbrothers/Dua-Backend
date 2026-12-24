"""Tests for pooled httpx auth_opener, parallel pre-stream fetches, and async user-turn save."""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import Request

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
import owner_auth
from dua_engine.agent import agent_context

OWNER_ID = "11111111-2222-4333-8444-555555555555"
CONV_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
OWNER_HEADERS = {"Authorization": "Bearer owner-token-xyz"}
HISTORY = [{"role": "user", "text": "Hi"}]


def _sse_events(response):
    parsed = []
    for line in response.get_data(as_text=True).splitlines():
        if line.startswith("data: "):
            parsed.append(json.loads(line[6:]))
    return parsed


@pytest.fixture
def chat_env(monkeypatch):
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
            chunks = [SimpleNamespace(text="Hello", candidates=[]), SimpleNamespace(text=" there", candidates=[])]
            return iter(chunks) if stream else SimpleNamespace(text="Hello there", candidates=[])
        return SimpleNamespace(generate_content=generate)

    monkeypatch.setattr(engine, "get_chat_model", fake_chat_model)
    return engine.app.test_client()


# --- PooledAuthOpener: connection reuse, redirect blocking, HTTPError mapping --------------------------


@pytest.mark.skipif(owner_auth.httpx is None, reason="httpx not installed in minimal mocked-tests venv")
def test_auth_opener_uses_pooled_httpx_client_without_redirects():
    assert isinstance(owner_auth.auth_opener, owner_auth.PooledAuthOpener)
    assert owner_auth.auth_opener._client.follow_redirects is False


@pytest.mark.skipif(owner_auth.httpx is None, reason="httpx not installed in minimal mocked-tests venv")
def test_pooled_auth_opener_reuses_persistent_keepalive_connection():
    class CountingHTTPServer(HTTPServer):
        allow_reuse_address = True

        def __init__(self, server_address, handler_cls):
            super().__init__(server_address, handler_cls)
            self.accepted_connections = 0

        def get_request(self):
            conn, addr = super().get_request()
            self.accepted_connections += 1
            return conn, addr

    class KeepAliveHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            body = json.dumps({"ok": True, "path": self.path}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format, *args):
            return

    server = CountingHTTPServer(("127.0.0.1", 0), KeepAliveHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    opener = owner_auth.PooledAuthOpener()
    try:
        for idx in range(4):
            req = Request(
                f"http://127.0.0.1:{port}/check/{idx}",
                headers={"Authorization": "Bearer owner-token", "apikey": "public-key"},
            )
            with opener.open(req, timeout=5.0) as response:
                assert response.status == 200
                payload = json.loads(response.read(4096))
                assert payload == {"ok": True, "path": f"/check/{idx}"}
            assert response.closed
        assert server.accepted_connections == 1
    finally:
        opener.close()
        server.shutdown()
        server.server_close()


@pytest.mark.skipif(owner_auth.httpx is None, reason="httpx not installed in minimal mocked-tests venv")
@pytest.mark.parametrize("status", [301, 302, 303, 307, 308, 401, 403, 500, 503])
def test_pooled_auth_opener_blocks_redirects_and_maps_http_errors(status):
    httpx = owner_auth.httpx
    assert httpx is not None
    seen = []

    def handler(request):
        seen.append(request)
        headers = {"Location": "https://evil.example/steal"} if 300 <= status < 400 else {}
        return httpx.Response(status, content=b"upstream-secret", headers=headers)

    client = httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=False)
    opener = owner_auth.PooledAuthOpener(client=client)
    try:
        req = Request(
            "https://project.supabase.co/auth/v1/user",
            headers={"Authorization": "Bearer owner-token", "apikey": "public-key"},
        )
        with pytest.raises(HTTPError) as exc_info:
            opener.open(req, timeout=5.0)
        assert exc_info.value.code == status
        assert exc_info.value.read() == b""
        exc_info.value.close()
        assert len(seen) == 1
    finally:
        opener.close()


@pytest.mark.skipif(owner_auth.httpx is None, reason="httpx not installed in minimal mocked-tests venv")
def test_pooled_auth_opener_supports_post_and_bounded_read():
    httpx = owner_auth.httpx
    assert httpx is not None
    captured = {}

    def handler(request):
        captured["method"] = request.method
        captured["body"] = request.content
        captured["auth"] = request.headers.get("authorization")
        return httpx.Response(201, content=b"0123456789abcdef", headers={"Content-Type": "application/json"})

    client = httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=False)
    opener = owner_auth.PooledAuthOpener(client=client)
    try:
        req = Request(
            "https://project.supabase.co/rest/v1/dua_messages",
            data=b'{"role":"user"}',
            method="POST",
            headers={"Authorization": "Bearer owner-token", "Content-Type": "application/json"},
        )
        with opener.open(req, timeout=3.5) as response:
            assert response.status == 201
            assert response.read(5) == b"01234"
        assert response.closed
        assert captured == {"method": "POST", "body": b'{"role":"user"}', "auth": "Bearer owner-token"}
    finally:
        opener.close()


# --- Parallel pre-stream fetch in api_chat -------------------------------------------------------------


def test_api_chat_runs_skills_memories_and_channel_context_in_parallel(chat_env, monkeypatch):
    barrier = threading.Barrier(3, timeout=3.0)
    seen = {}

    def fake_skills(data, token):
        barrier.wait()
        return {"custom-a": {"title": "Custom A", "summary": "Helps", "body": "Do custom A."}}

    def fake_memories(owner_id, owner_token, conversation_id, query=""):
        barrier.wait()
        return "- [global] Name: Fareed"

    def fake_channel(owner_id, owner_token, conversation_id):
        barrier.wait()
        return {"id": conversation_id, "title": "Work", "everything": False, "rules": ["Keep concise"]}

    def fake_producer(messages, attachments, system, owner, cancelled=None):
        seen["system"] = system
        seen["owner"] = owner

        def run(enqueue):
            enqueue("event", {"type": "text", "delta": "Done"})
            enqueue("done")

        return run

    monkeypatch.setattr(engine, "custom_skills_for", fake_skills)
    monkeypatch.setattr(agent_context, "load_scoped_memories", fake_memories)
    monkeypatch.setattr(agent_context, "load_channel_context", fake_channel)
    monkeypatch.setattr(agent_context, "save_conversation_message", lambda *a, **k: True)
    monkeypatch.setattr(engine, "agent_producer", fake_producer)

    r = chat_env.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "skills": ["custom-a"],
        "messages": HISTORY, "conversation_id": CONV_ID,
    })
    assert r.status_code == 200
    assert _sse_events(r)[-1] == {"type": "done"}
    assert "Do custom A." in seen["system"]
    assert "- [global] Name: Fareed" in seen["system"]
    assert "- Keep concise" in seen["system"]


@pytest.mark.parametrize("status,message", [
    (400, "Invalid skills."),
    (503, "Skills are unavailable. Retry."),
])
def test_api_chat_propagates_custom_skills_errors(chat_env, monkeypatch, status, message):
    def fail_skills(data, token):
        raise engine.BadRequest(message, status)

    monkeypatch.setattr(engine, "custom_skills_for", fail_skills)
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **k: "")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **k: None)

    r = chat_env.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "mode": "agent", "stream": True, "skills": ["bad"],
        "messages": HISTORY, "conversation_id": CONV_ID,
    })
    assert r.status_code == status
    assert r.get_json() == {"error": message}


def test_api_chat_fails_open_when_memories_or_channel_raise(chat_env, monkeypatch):
    def boom_memories(*a, **k):
        raise RuntimeError("memories down")

    def boom_channel(*a, **k):
        raise TimeoutError("channel timed out")

    monkeypatch.setattr(agent_context, "load_scoped_memories", boom_memories)
    monkeypatch.setattr(agent_context, "load_channel_context", boom_channel)
    monkeypatch.setattr(agent_context, "save_conversation_message", lambda *a, **k: True)

    r = chat_env.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "stream": True, "messages": HISTORY, "conversation_id": CONV_ID,
    })
    assert r.status_code == 200
    assert _sse_events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]


# --- Parallel titles & rules inside load_channel_context -----------------------------------------------


def test_load_channel_context_fetches_titles_and_rules_in_parallel(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")
    monkeypatch.delenv("DUA_DISABLE_CHANNEL_RULES", raising=False)

    barrier = threading.Barrier(2, timeout=3.0)

    class _Reply:
        def __init__(self, payload):
            self._body = json.dumps(payload).encode()
            self.status = 200

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def read(self, *args):
            return self._body

    class ParallelChannelOpener:
        def open(self, request, timeout=None):
            url = request.full_url
            if "/dua_chat_channels?" in url:
                return _Reply([{"conversation_id": CONV_ID, "is_everything": False, "group_name": None, "subtitle": None}])
            if "/dua_conversations?" in url:
                barrier.wait()
                return _Reply([{"id": CONV_ID, "title": "Email"}])
            if "/dua_chat_channel_rules?" in url:
                barrier.wait()
                return _Reply([{"conversation_id": CONV_ID, "rule": "Skip ads"}])
            return _Reply([])

    context = agent_context.load_channel_context(OWNER_ID, "owner-jwt", CONV_ID, opener=ParallelChannelOpener())
    assert context == {"id": CONV_ID, "title": "Email", "everything": False, "rules": ["Skip ads"]}


# --- Async user-turn save + user-before-assistant ordering ---------------------------------------------


def test_async_user_turn_save_does_not_block_first_sse_byte_and_orders_before_assistant(chat_env, monkeypatch):
    user_save_started = threading.Event()
    allow_user_save_finish = threading.Event()
    saved_order = []
    lock = threading.Lock()

    def fake_save(owner_id, owner_token, conversation_id, role, content, agent_id=None, trace_id=None):
        if role == "user":
            user_save_started.set()
            assert allow_user_save_finish.wait(timeout=5.0), "test timed out waiting to release user save"
        with lock:
            saved_order.append((role, content))
        return True

    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **k: "")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **k: None)
    monkeypatch.setattr(agent_context, "save_conversation_message", fake_save)

    r = chat_env.post("/api/chat", headers=OWNER_HEADERS, buffered=False, json={
        "model": "Dua", "stream": True, "messages": HISTORY, "conversation_id": CONV_ID,
    })
    assert r.status_code == 200
    assert user_save_started.wait(timeout=2.0)

    # First SSE bytes (heartbeat + streamed text) arrive while user-turn save is still blocked.
    stream_iter = iter(r.response)
    first_chunk = next(stream_iter)
    assert b": heartbeat" in first_chunk
    saw_text = False
    for raw_chunk in stream_iter:
        if b'"type": "text"' in raw_chunk:
            saw_text = True
            break
    assert saw_text is True
    assert not allow_user_save_finish.is_set()
    with lock:
        assert saved_order == []

    # Now release user-turn save and consume the rest of the stream so finally runs save_reply.
    allow_user_save_finish.set()
    rest = list(stream_iter)
    r.close()
    assert any(b'"type": "done"' in chunk for chunk in rest)
    assert saved_order == [("user", "Hi"), ("assistant", "Hello there")]


@pytest.mark.parametrize("user_result", [False, RuntimeError("db down")])
def test_async_user_turn_save_failure_skips_assistant_save(chat_env, monkeypatch, user_result):
    calls = []

    def fake_save(owner_id, owner_token, conversation_id, role, content, agent_id=None, trace_id=None):
        calls.append(role)
        if role == "user":
            if isinstance(user_result, Exception):
                raise user_result
            return user_result
        return True

    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **k: "")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **k: None)
    monkeypatch.setattr(agent_context, "save_conversation_message", fake_save)

    r = chat_env.post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "stream": True, "messages": HISTORY, "conversation_id": CONV_ID,
    })
    assert r.status_code == 200
    assert _sse_events(r) == [{"type": "text", "delta": "Hello"}, {"type": "text", "delta": " there"}, {"type": "done"}]
    assert calls == ["user"]
