# pyright: reportArgumentType=false
# Fake HTTP headers and file objects (plain dicts, None) for urllib error/redirect paths.
import io
import json
import os
import sys
from types import SimpleNamespace
from typing import ClassVar
from urllib.error import HTTPError, URLError
from urllib.request import Request

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
import owner_auth

OWNER = {"id": "d4b75d74-dc27-44d9-834b-2385731b8f47", "email": "owner@example.com",
         "email_confirmed_at": "2026-10-14T00:00:00Z", "is_anonymous": False}
ROUTES = ["/api/chat"]


class AuthResponse(io.BytesIO):
    status = 200
    headers: ClassVar[dict[str, str]] = {"Content-Type": "application/json; charset=utf-8"}

    def __init__(self, user=OWNER, raw=None):
        super().__init__(raw if raw is not None else json.dumps(user).encode())


@pytest.fixture
def auth(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://project.supabase.co")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "public-anon-key")
    monkeypatch.setenv("DUA_ALLOWED_EMAIL", " OWNER@example.com ")
    monkeypatch.delenv("SUPABASE_PUBLISHABLE_KEY", raising=False)
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("DUA_AI_OWNER_USER_ID", raising=False)
    monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    calls = []

    def verify(request, timeout):
        if request.full_url.startswith("https://project.supabase.co/rest/v1/dua_memories?"):
            # /api/chat also reads scoped dua_memories through the same no-redirect opener (owner token + anon key).
            assert request.get_header("Authorization") == "Bearer owner.token"
            assert request.get_header("Apikey") == "public-anon-key"
            return AuthResponse(raw=b"[]")
        calls.append(request)
        assert request.full_url == "https://project.supabase.co/auth/v1/user"
        assert request.get_header("Authorization") == "Bearer owner.token"
        assert request.get_header("Apikey") == "public-anon-key"
        assert timeout == owner_auth.AUTH_TIMEOUT_SECONDS
        return AuthResponse()

    monkeypatch.setattr(owner_auth.auth_opener, "open", verify)
    provider_calls = []

    def generate(contents, stream=False, generation_config=None):
        provider_calls.append(contents)
        chunk = SimpleNamespace(text="Hello", candidates=[])
        return iter([chunk]) if stream else chunk

    monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: SimpleNamespace(generate_content=generate))
    monkeypatch.setattr(engine, "make_part", lambda text=None, **kwargs: text)
    monkeypatch.setattr(engine, "make_content", lambda role, parts: (role, parts))
    return calls, provider_calls


def post(route, authorization="Bearer owner.token", **fields):
    body = {"messages": [{"role": "user", "text": "Hi"}], "message": "Hi", **fields}
    return engine.app.test_client().post(route, json=body, headers={"Authorization": authorization})


@pytest.mark.parametrize("route", ROUTES)
@pytest.mark.parametrize("stream", [False, True])
def test_verified_owner_can_chat(route, stream, auth):
    response = post(route, stream=stream)
    assert response.status_code == 200
    assert "Hello" in response.get_data(as_text=True)
    assert len(auth[0]) == 1 and len(auth[1]) == 1


@pytest.mark.parametrize("route", ROUTES)
@pytest.mark.parametrize("header", ["", "Basic owner.token", "Bearer", "Bearer x y", "Bearer " + "x" * 10001])
def test_anonymous_or_malformed_token_never_calls_auth_or_vertex(route, header, auth):
    response = post(route, header, stream=True)
    assert response.status_code == 401
    assert response.headers["Cache-Control"] == "no-store"
    assert auth == ([], [])


@pytest.mark.parametrize("route", ROUTES)
@pytest.mark.parametrize("status", [401, 403])
def test_invalid_expired_or_deleted_user_is_denied_before_vertex(route, status, auth, monkeypatch):
    def reject(*args, **kwargs):
        raise HTTPError("https://project.supabase.co/auth/v1/user", status, "private details", {}, io.BytesIO(b"secret"))
    monkeypatch.setattr(owner_auth.auth_opener, "open", reject)
    response = post(route)
    assert response.status_code == 401 and auth[1] == []
    assert "secret" not in response.get_data(as_text=True)


@pytest.mark.parametrize("route", ROUTES)
@pytest.mark.parametrize("user", [
    {**OWNER, "email": "another@example.com", "user_metadata": {"email": "owner@example.com"}},
    {**OWNER, "email_confirmed_at": None},
    {**OWNER, "is_anonymous": True},
])
def test_non_owner_unconfirmed_and_anonymous_accounts_are_denied(route, user, auth, monkeypatch):
    monkeypatch.setattr(owner_auth.auth_opener, "open", lambda *args, **kwargs: AuthResponse(user))
    response = post(route)
    assert response.status_code == 403 and auth[1] == []


@pytest.mark.parametrize("name,value", [
    ("SUPABASE_URL", ""), ("SUPABASE_ANON_KEY", ""), ("DUA_ALLOWED_EMAIL", ""),
    ("SUPABASE_URL", "http://project.supabase.co"), ("SUPABASE_URL", "https://[invalid"),
    ("SUPABASE_URL", "https://user:password@project.supabase.co"),
    ("SUPABASE_URL", "https://project.supabase.co/path"),
    ("SUPABASE_ANON_KEY", "invalid\nkey"), ("DUA_ALLOWED_EMAIL", "invalid"),
])
def test_missing_or_invalid_configuration_fails_closed(name, value, auth, monkeypatch):
    monkeypatch.setenv(name, value)
    monkeypatch.setenv("DUA_REQUIRE_LOGIN", "0")  # Cannot disable this engine's owner lock.
    response = post("/api/chat")
    assert response.status_code == 503 and auth == ([], [])


@pytest.mark.parametrize("status", [302, 429, 500, 503])
def test_upstream_errors_fail_closed_without_exposing_details(status, auth, monkeypatch):
    def fail(*args, **kwargs):
        raise HTTPError("https://project.supabase.co/auth/v1/user", status, "secret owner.token", {}, io.BytesIO(b"secret"))
    monkeypatch.setattr(owner_auth.auth_opener, "open", fail)
    response = post("/api/chat")
    assert response.status_code == 503 and auth[1] == []
    assert "secret" not in response.get_data(as_text=True)


@pytest.mark.parametrize("failure", [TimeoutError("owner.token"), URLError("owner.token")])
def test_network_verification_failure_never_calls_vertex(failure, auth, monkeypatch):
    def fail(*args, **kwargs):
        raise failure
    monkeypatch.setattr(owner_auth.auth_opener, "open", fail)
    response = post("/api/chat")
    assert response.status_code == 503 and auth[1] == []
    assert "owner.token" not in response.get_data(as_text=True)


@pytest.mark.parametrize("raw", [b"not json", b"[]", b"{}", b"x" * (owner_auth.MAX_USER_RESPONSE_BYTES + 1),
                                  json.dumps({**OWNER, "id": "not-a-uuid"}).encode()])
def test_malformed_or_oversized_auth_responses_fail_closed(raw, auth, monkeypatch):
    response_body = AuthResponse(raw=raw)
    monkeypatch.setattr(owner_auth.auth_opener, "open", lambda *args, **kwargs: response_body)
    response = post("/api/chat")
    assert response.status_code == 503 and auth[1] == []
    assert response_body.closed


def test_auth_redirects_are_not_followed():
    handler = owner_auth.NoAuthRedirects()
    request = Request("https://project.supabase.co/auth/v1/user", headers={"Authorization": "Bearer owner.token"})
    for status in (301, 302, 303, 307, 308):
        assert handler.redirect_request(request, None, status, "redirect", {}, "https://other.example/") is None


def test_shared_apk_token_alone_cannot_authenticate_owner(auth, monkeypatch):
    monkeypatch.setenv("DUA_APP_TOKEN", "apk-token")
    client = engine.app.test_client()
    for route in ROUTES:
        response = client.post(route, json={"messages": [{"role": "user", "text": "Hi"}]}, headers={"X-Dua-App-Token": "apk-token"})
        assert response.status_code == 401
    assert auth == ([], [])
    response = client.post("/api/chat", json={"messages": [{"role": "user", "text": "Hi"}]},
                           headers={"Authorization": "Bearer owner.token", "X-Dua-App-Token": "apk-token"})
    assert response.status_code == 200 and len(auth[1]) == 1


def test_publishable_key_is_supported(auth, monkeypatch):
    monkeypatch.delenv("SUPABASE_ANON_KEY")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "public-anon-key")
    assert post("/api/chat").status_code == 200


def test_health_does_not_require_owner_setup(auth, monkeypatch):
    monkeypatch.delenv("SUPABASE_URL")
    assert engine.app.test_client().get("/").status_code == 200
    assert auth == ([], [])


# --- Dua AI is 100% owner-only: friends, invited members and gateway headers get 403 on every route -------

FRIEND = {**OWNER, "id": "7c1f2a33-5b6e-4c8d-9e0f-1a2b3c4d5e6f", "email": "friend@example.com"}
STRAY_GATEWAY = "g" * 40  # the removed X-Dua-Gateway-Token header; it must change nothing
FRIEND_ROUTES = [
    ("POST", "/api/chat", {"messages": [{"role": "user", "text": "Hi"}]}),
    ("POST", "/api/chat", {"messages": [{"role": "user", "text": "Hi"}], "mode": "agent", "stream": True,
                           "allowedTools": ["google_search"]}),
    ("POST", "/api/title", {"messages": [{"role": "user", "text": "Hi"}]}),
    ("GET", "/api/agent/capabilities", None),
    ("GET", "/api/agent/connectors", None),
    ("GET", "/api/agent/workspaces", None),
    ("GET", "/api/agent/documents", None),
    ("POST", "/api/agent/action", {"id": "x", "decision": "approve"}),
    ("POST", "/api/tasks/plan", {"goal": "x"}),
    ("POST", "/api/tasks/step", {"goal": "x"}),
    ("POST", "/api/page", {"topic": "A small cafe page"}),
]


@pytest.fixture
def friend(auth, monkeypatch):
    def verify(request, timeout):
        if request.full_url.startswith("https://project.supabase.co/rest/v1/dua_memories?"):
            return AuthResponse(raw=b"[]")
        auth[0].append(request)
        assert request.full_url == "https://project.supabase.co/auth/v1/user"
        return AuthResponse(FRIEND)

    monkeypatch.setattr(owner_auth.auth_opener, "open", verify)
    return auth


def call(method, route, body, gateway=None):
    headers = {"Authorization": "Bearer owner.token"}
    if gateway is not None:
        headers["X-Dua-Gateway-Token"] = gateway
    client = engine.app.test_client()
    return client.get(route, headers=headers) if method == "GET" else client.post(route, json=body, headers=headers)


def test_gateway_helpers_are_gone():
    assert not hasattr(owner_auth, "gateway_token_matches")
    assert not hasattr(owner_auth, "verify_account")
    assert not hasattr(engine, "FRIEND_AGENT_TOOLS")
    assert not hasattr(engine, "is_friend_request")


@pytest.mark.parametrize("method,route,body", FRIEND_ROUTES)
@pytest.mark.parametrize("gateway", [None, STRAY_GATEWAY])
def test_friend_gets_403_on_every_ai_route(method, route, body, gateway, friend, monkeypatch):
    monkeypatch.setenv("DUA_GATEWAY_TOKEN", STRAY_GATEWAY)  # a leftover secret on the service admits nobody
    seen = []
    monkeypatch.setattr(engine, "agent_producer", lambda *a, **k: seen.append(a) or (lambda enqueue: enqueue("done")))
    response = call(method, route, body, gateway)
    response.get_data()
    assert response.status_code == 403
    assert response.headers["Cache-Control"] == "no-store"
    assert friend[1] == [] and seen == []


def test_unconfirmed_friend_is_still_403(friend, monkeypatch):
    monkeypatch.setattr(owner_auth.auth_opener, "open", lambda *a, **k: AuthResponse({**FRIEND, "email_confirmed_at": None}))
    assert call(*FRIEND_ROUTES[0], gateway=STRAY_GATEWAY).status_code == 403 and friend[1] == []


def test_owner_with_a_stray_gateway_header_is_still_the_owner(auth):
    assert call(*FRIEND_ROUTES[0], gateway=STRAY_GATEWAY).status_code == 200


def test_owner_agent_run_has_no_friend_flag_or_tool_limit(auth, monkeypatch):
    seen = {}

    def producer(messages, attachments, system, owner, cancelled=None):
        seen.update(owner)
        return lambda enqueue: enqueue("done")

    monkeypatch.setattr(engine, "agent_producer", producer)
    response = post("/api/chat", mode="agent", stream=True)
    response.get_data()
    assert response.status_code == 200
    assert "friend" not in seen and seen["allowed_tools"] is None


def test_owner_lists_connector_names_without_secrets(auth, monkeypatch):
    import dua_engine.agent.agent_mcp  # noqa: F401 - imported first: its module-level discovery must not see the fake server
    monkeypatch.setenv("ADK_MCP_SERVERS", '{"docs":{"url":"https://mcp.example.com/mcp","headers":{"Authorization":"Bearer secret"},"allow":["search"],"kind":"research"}}')
    response = engine.app.test_client().get("/api/agent/connectors", headers={"Authorization": "Bearer owner.token"})
    assert response.status_code == 200
    assert response.get_json() == {"connectors": [{"name": "docs", "kind": "research", "write": False}]}
    assert "secret" not in response.get_data(as_text=True) and "example.com" not in response.get_data(as_text=True)


# --- Owner identity: DUA_AI_OWNER_USER_ID (exact UUID) and/or DUA_ALLOWED_EMAIL (case-insensitive) -------

def test_owner_user_id_alone_admits_the_owner(auth, monkeypatch):
    monkeypatch.delenv("DUA_ALLOWED_EMAIL")
    monkeypatch.setenv("DUA_AI_OWNER_USER_ID", "  " + OWNER["id"].upper() + "  ")
    assert post("/api/chat").status_code == 200


def test_owner_user_id_alone_refuses_a_friend(friend, monkeypatch):
    monkeypatch.delenv("DUA_ALLOWED_EMAIL")
    monkeypatch.setenv("DUA_AI_OWNER_USER_ID", OWNER["id"])
    assert post("/api/chat").status_code == 403 and friend[1] == []


@pytest.mark.parametrize("user", [
    {**OWNER, "id": FRIEND["id"]},  # owner's email, wrong id
    {**OWNER, "email": "friend@example.com"},  # owner's id, wrong email
])
def test_with_both_set_every_identifier_must_match(user, auth, monkeypatch):
    monkeypatch.setenv("DUA_AI_OWNER_USER_ID", OWNER["id"])
    monkeypatch.setattr(owner_auth.auth_opener, "open", lambda *a, **k: AuthResponse(user))
    assert post("/api/chat").status_code == 403 and auth[1] == []


def test_with_both_set_the_owner_is_admitted(auth, monkeypatch):
    monkeypatch.setenv("DUA_AI_OWNER_USER_ID", OWNER["id"])
    assert post("/api/chat").status_code == 200


@pytest.mark.parametrize("value", ["not-a-uuid", OWNER["id"] + "x", OWNER["id"].replace("-", "")])
def test_malformed_owner_user_id_fails_closed(value, auth, monkeypatch):
    monkeypatch.setenv("DUA_AI_OWNER_USER_ID", value)
    assert post("/api/chat").status_code == 503 and auth == ([], [])


def test_no_owner_configured_fails_closed(auth, monkeypatch):
    monkeypatch.delenv("DUA_ALLOWED_EMAIL")
    monkeypatch.delenv("DUA_AI_OWNER_USER_ID", raising=False)
    assert post("/api/chat").status_code == 503 and auth == ([], [])


# --- DUA_APP_TOKEN: optional outside production, required (fail closed) with ADK_PRODUCTION on ----------

@pytest.mark.parametrize("flag", ["1", "true", " YES ", "on"])
def test_app_token_fails_closed_in_production_when_unset(flag, monkeypatch):
    monkeypatch.setenv("ADK_PRODUCTION", flag)
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    with engine.app.test_request_context("/api/chat", headers={"X-Dua-App-Token": "anything"}):
        assert engine.app_token_matches() is False
    with engine.app.test_request_context("/api/chat"):
        assert engine.app_token_matches() is False


def test_app_token_fails_closed_when_k_service_set_and_token_unset(monkeypatch):
    monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    monkeypatch.setenv("K_SERVICE", "dua-ai-engine")
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    with engine.app.test_request_context("/api/chat", headers={"X-Dua-App-Token": "anything"}):
        assert engine.app_token_matches() is False
    with engine.app.test_request_context("/api/chat"):
        assert engine.app_token_matches() is False


def test_production_without_app_token_refuses_even_the_owner(auth, monkeypatch):
    monkeypatch.setenv("ADK_PRODUCTION", "1")
    response = post("/api/chat")
    assert response.status_code == 401 and auth == ([], [])


@pytest.mark.parametrize("flag", [None, "", "0", "false", "off"])
def test_app_token_is_optional_outside_production(flag, monkeypatch):
    monkeypatch.delenv("K_SERVICE", raising=False)
    if flag is None:
        monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    else:
        monkeypatch.setenv("ADK_PRODUCTION", flag)
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    with engine.app.test_request_context("/api/chat"):
        assert engine.app_token_matches() is True


def test_app_token_in_production_needs_the_exact_value(monkeypatch):
    monkeypatch.setenv("ADK_PRODUCTION", "1")
    monkeypatch.setenv("DUA_APP_TOKEN", "app-token-value")
    with engine.app.test_request_context("/api/chat", headers={"X-Dua-App-Token": "app-token-value"}):
        assert engine.app_token_matches() is True
    for sent in ("", "app-token-valu", "APP-TOKEN-VALUE"):
        with engine.app.test_request_context("/api/chat", headers={"X-Dua-App-Token": sent}):
            assert engine.app_token_matches() is False
