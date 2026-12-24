import json
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine

HISTORY = [{"role": "user", "text": "Hi"}]


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    return engine.app.test_client()


def events(response):
    body = response.get_data(as_text=True)
    return [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]


class RateLimited(Exception):
    code = 429

    def __str__(self):
        return "429 RESOURCE_EXHAUSTED secret quota detail"


class Model:
    """Each call pops the next outcome: an exception, or a list of chunk texts (a stream may raise mid-way)."""

    def __init__(self, outcomes):
        self.outcomes, self.calls = list(outcomes), 0

    def generate_content(self, contents, stream=False, generation_config=None):
        self.calls += 1
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        if not stream:
            return SimpleNamespace(text="".join(outcome))

        def chunks():
            for item in outcome:
                if isinstance(item, Exception):
                    raise item
                yield SimpleNamespace(text=item, candidates=[])
        return chunks()


@pytest.fixture
def setup(monkeypatch):
    sleeps = []
    monkeypatch.setattr(engine.time, "sleep", sleeps.append)
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("DUA_CHAT_429_RETRY_SECONDS", raising=False)

    def use(*outcomes):
        model = Model(outcomes)
        monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: model)
        return model
    use.sleeps = sleeps
    return use


def test_429_then_success_retries_once(client, setup):
    model = setup(RateLimited(), ["Hello"])
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 200 and r.get_json() == {"text": "Hello"}
    assert model.calls == 2 and len(setup.sleeps) == 1 and 3 <= setup.sleeps[0] <= 4


def test_429_twice_gives_rate_limited_error_after_one_retry(client, setup):
    model = setup(RateLimited(), RateLimited(), ["never"])
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 429
    body = r.get_json()
    assert body["code"] == "rate_limited"
    assert body["retryable"] is True
    assert isinstance(body["error"], str) and body["error"]
    assert model.calls == 2 and len(setup.sleeps) == 1
    assert "secret" not in r.get_data(as_text=True)


def test_other_errors_are_not_retried(client, setup):
    model = setup(RuntimeError("boom"), ["never"])
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 502 and model.calls == 1 and setup.sleeps == []
    assert r.get_json() == {"error": engine.GENERIC_ERROR, "code": "upstream_error", "retryable": True}


def test_retry_disabled_with_zero(client, setup, monkeypatch):
    monkeypatch.setenv("DUA_CHAT_429_RETRY_SECONDS", "0")
    model = setup(RateLimited(), ["never"])
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 429
    assert r.get_json()["code"] == "rate_limited"
    assert model.calls == 1 and setup.sleeps == []


@pytest.mark.parametrize("on_call", [True, False])
def test_stream_429_before_first_chunk_is_retried(client, setup, on_call):
    first = RateLimited() if on_call else [RateLimited()]
    model = setup(first, ["Hi", " there"])
    r = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    assert events(r) == [{"type": "text", "delta": "Hi"}, {"type": "text", "delta": " there"},
                         {"type": "done"}]
    assert model.calls == 2 and len(setup.sleeps) == 1


def test_stream_429_twice_gives_rate_limited_error(client, setup):
    model = setup(RateLimited(), RateLimited(), ["never"])
    r = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    got = events(r)
    assert len(got) == 1
    assert got[0]["type"] == "error"
    assert got[0]["status"] == 429
    assert got[0]["code"] == "rate_limited"
    assert got[0]["retryable"] is True
    assert model.calls == 2 and "secret" not in r.get_data(as_text=True)


def test_stream_429_after_first_chunk_is_not_retried(client, setup):
    model = setup(["Partial", RateLimited()], ["never"])
    r = client.post("/api/chat", json={"messages": HISTORY, "stream": True})
    got = events(r)
    assert got[0] == {"type": "text", "delta": "Partial"} and {"type": "done"} not in got
    assert got[1]["type"] == "error" and got[1]["code"] == "rate_limited" and got[1]["retryable"] is True
    assert model.calls == 1 and setup.sleeps == []


class ContextTooLong(Exception):
    code = 400

    def __str__(self):
        return "INVALID_ARGUMENT: input token count exceeds the maximum number of tokens (secret-prompt)"


class RateLimitedWithRetryAfter(RateLimited):
    retry_after = 22


def test_classify_upstream_errors_non_stream_and_stream(client, setup, monkeypatch):
    monkeypatch.setenv("DUA_CHAT_429_RETRY_SECONDS", "0")

    # 429 with Retry-After -> 429, rate_limited, retryAfterSeconds, Retry-After header
    setup(RateLimitedWithRetryAfter())
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 429
    assert r.headers.get("Retry-After") == "22"
    assert r.headers.get("Cache-Control") == "no-store"
    body = r.get_json()
    assert body["code"] == "rate_limited"
    assert body["retryable"] is True
    assert body["retryAfterSeconds"] == 22
    assert "secret" not in r.get_data(as_text=True)

    # Context / token limit -> 400, context_limit, retryable: False
    setup(ContextTooLong())
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 400
    body = r.get_json()
    assert body["code"] == "context_limit"
    assert body["retryable"] is False
    assert "secret-prompt" not in r.get_data(as_text=True)

    # Timeout -> 504, timeout, retryable: True
    setup(TimeoutError("upstream deadline secret"))
    r = client.post("/api/chat", json={"messages": HISTORY})
    assert r.status_code == 504
    body = r.get_json()
    assert body["code"] == "timeout"
    assert body["retryable"] is True
    assert "secret" not in r.get_data(as_text=True)

    # Streaming context limit & timeout emit structured SSE error events
    setup(ContextTooLong())
    s1 = events(client.post("/api/chat", json={"messages": HISTORY, "stream": True}))
    assert s1[0]["type"] == "error" and s1[0]["status"] == 400 and s1[0]["code"] == "context_limit" and s1[0]["retryable"] is False

    setup(TimeoutError("deadline exceeded"))
    s2 = events(client.post("/api/chat", json={"messages": HISTORY, "stream": True}))
    assert s2[0]["type"] == "error" and s2[0]["status"] == 504 and s2[0]["code"] == "timeout" and s2[0]["retryable"] is True

    # Empty stream emits empty_reply
    setup([""])
    s3 = events(client.post("/api/chat", json={"messages": HISTORY, "stream": True}))
    assert s3[0]["type"] == "error" and s3[0]["status"] == 502 and s3[0]["code"] == "empty_reply" and s3[0]["retryable"] is True
