import json
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.agent import reply_suggest


def test_clean_replies_keeps_three_short_distinct_lines():
    raw = ["  Haan,\nshuru karo ", "haan, shuru karo", "", 7, "x" * 41, "Aur detail do", "\"Kal karte hain\"", "Fourth"]
    assert reply_suggest.clean_replies(raw) == ["Haan, shuru karo", "Aur detail do", "Kal karte hain"]
    assert reply_suggest.clean_replies("not a list") == [] and reply_suggest.clean_replies(None) == []


def test_suggest_reads_the_answer_and_returns_only_clean_replies():
    seen = {}

    def generate(prompt, schema):
        seen.update(prompt=prompt, schema=schema)
        return json.dumps({"replies": ["Haan", "Nahi", "Haan"]})
    event = reply_suggest.suggest("Trip plan karo", "Goa ya Manali?", generate)
    assert event == {"type": "reply_suggestions", "replies": ["Haan", "Nahi"]}
    assert "Trip plan karo" in seen["prompt"] and "Goa ya Manali?" in seen["prompt"]
    assert seen["schema"]["properties"]["replies"]["type"] == "ARRAY"
    assert reply_suggest.suggest("hi", "Hello!", lambda p, s: '{"replies": []}') is None
    assert reply_suggest.suggest("hi", "Hello!", lambda p, s: "not json") is None
    # An empty answer never asks the model.
    assert reply_suggest.suggest("hi", "  ", lambda p, s: pytest.fail("no call")) is None


def run(producer):
    out = []
    producer(lambda kind, chunk=None: out.append((kind, chunk)) or True)
    return out


def produce(enqueue):
    enqueue("chunk", SimpleNamespace(text="Goa ya "))
    enqueue("chunk", SimpleNamespace(text="Manali?"))
    enqueue("done")


def test_with_reply_suggestions_sends_them_just_before_done():
    seen = {}

    def generate(prompt, schema):
        seen["prompt"] = prompt
        return '{"replies": ["Goa", "Manali"]}'
    out = run(reply_suggest.with_reply_suggestions(produce, "Trip?", generate, lambda c: c.text))
    assert [k for k, _ in out] == ["chunk", "chunk", "event", "done"]
    assert out[2][1] == {"type": "reply_suggestions", "replies": ["Goa", "Manali"]}
    # The whole answer, joined from its chunks, is what the model read.
    assert "Goa ya Manali?" in seen["prompt"]


def test_with_reply_suggestions_fails_open():
    def boom(prompt, schema):
        raise RuntimeError("model down")
    assert [k for k, _ in run(reply_suggest.with_reply_suggestions(produce, "Trip?", boom, lambda c: c.text))] == \
        ["chunk", "chunk", "done"]

    def empty(enqueue):
        enqueue("done")
    out = run(reply_suggest.with_reply_suggestions(empty, "Trip?", lambda p, s: pytest.fail("no call"), lambda c: c.text))
    assert [k for k, _ in out] == ["done"]


class ReplyModel:
    def __init__(self):
        self.calls = []

    def generate_content(self, contents, stream=False, generation_config=None, tools=None):
        self.calls.append(generation_config or {})
        if (generation_config or {}).get("response_mime_type") == "application/json":
            return SimpleNamespace(text=json.dumps({"replies": ["Haan, likho", "Chhota rakho"]}), candidates=[])
        if stream:
            return iter([SimpleNamespace(text="Kya main likh doon?", candidates=[])])
        return SimpleNamespace(text="Kya main likh doon?", candidates=[])


@pytest.fixture
def model(monkeypatch):
    m = ReplyModel()
    monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: m)
    monkeypatch.setattr(engine, "get_agent_model", lambda system: m)
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("DUA_DISABLE_REPLY_SUGGESTIONS", raising=False)
    return m


def events(response):
    return [json.loads(line[6:]) for line in response.get_data(as_text=True).splitlines() if line.startswith("data: ")]


BODY = {"model": "Dua", "messages": [{"role": "user", "text": "Ek blog post likho"}], "stream": True, "mode": "agent",
        "agentMode": "instant"}


def json_calls(model):
    return [c for c in model.calls if c.get("response_mime_type") == "application/json"]


def test_a_client_that_asks_gets_reply_suggestions_before_done(model):
    r = engine.app.test_client().post("/api/chat", json={**BODY, "replySuggestions": True})
    evs = events(r)
    assert [e["type"] for e in evs][-2:] == ["reply_suggestions", "done"]
    assert evs[-2] == {"type": "reply_suggestions", "replies": ["Haan, likho", "Chhota rakho"]}


def test_no_opt_in_means_no_reply_suggestion_call(model):
    r = engine.app.test_client().post("/api/chat", json=BODY)
    assert all(e["type"] != "reply_suggestions" for e in events(r))
    assert json_calls(model) == []
    r = engine.app.test_client().post("/api/chat", json={**BODY, "replySuggestions": "yes"})
    assert all(e["type"] != "reply_suggestions" for e in events(r))


def test_the_kill_switch_stops_the_call(model, monkeypatch):
    monkeypatch.setenv("DUA_DISABLE_REPLY_SUGGESTIONS", "1")
    r = engine.app.test_client().post("/api/chat", json={**BODY, "replySuggestions": True})
    assert all(e["type"] != "reply_suggestions" for e in events(r))
    assert json_calls(model) == []


def test_outside_agent_mode_the_opt_in_is_ignored(model):
    body = {"model": "Dua", "messages": [{"role": "user", "text": "Ek blog post likho"}], "stream": True,
            "replySuggestions": True}
    r = engine.app.test_client().post("/api/chat", json=body)
    assert r.status_code == 200
    assert all(e["type"] != "reply_suggestions" for e in events(r))


def test_overlapped_reply_suggestions_starts_before_done_for_streamed_events():
    import threading
    import time

    started = threading.Event()
    done_seen_before_start = []

    def generate(prompt, schema):
        started.set()
        return '{"replies": ["Tell me more", "Show example"]}'

    def streaming_produce(enqueue):
        # Emit streamed ADK-style text events exceeding PREFETCH_MIN_CHARS before done.
        enqueue("event", {"type": "text", "delta": "A" * (reply_suggest.PREFETCH_MIN_CHARS + 10)})
        # Worker should already start in parallel before the tail finishes.
        assert started.wait(timeout=1.0), "reply suggestions should start before done once enough text arrives"
        enqueue("event", {"type": "text", "delta": " tail."})
        done_seen_before_start.append(True)
        enqueue("done")

    t0 = time.monotonic()
    out = run(reply_suggest.with_reply_suggestions(streaming_produce, "Explain", generate, lambda c: c.text))
    elapsed = time.monotonic() - t0
    assert done_seen_before_start == [True]
    assert [k for k, _ in out] == ["event", "event", "event", "done"]
    assert out[-2][1] == {"type": "reply_suggestions", "replies": ["Tell me more", "Show example"]}
    assert elapsed < 1.0


def test_with_reply_suggestions_timeout_fails_open_within_wait_cap():
    import threading
    import time

    release = threading.Event()

    def slow_generate(prompt, schema):
        release.wait(timeout=2.0)
        return '{"replies": ["Too late"]}'

    try:
        t0 = time.monotonic()
        out = run(reply_suggest.with_reply_suggestions(
            produce, "Trip?", slow_generate, lambda c: c.text, wait_seconds=0.1))
        elapsed = time.monotonic() - t0
        assert [k for k, _ in out] == ["chunk", "chunk", "done"]
        assert elapsed < 0.6
    finally:
        release.set()


def test_wait_seconds_default_reads_and_clamps_env(monkeypatch):
    monkeypatch.delenv("REPLY_SUGGEST_WAIT_SECONDS", raising=False)
    assert reply_suggest.wait_seconds_default() == reply_suggest.WAIT_SECONDS
    monkeypatch.setenv("REPLY_SUGGEST_WAIT_SECONDS", "1.25")
    assert reply_suggest.wait_seconds_default() == 1.25
    monkeypatch.setenv("REPLY_SUGGEST_WAIT_SECONDS", "0.001")
    assert reply_suggest.wait_seconds_default() == reply_suggest.WAIT_MIN_SECONDS
    monkeypatch.setenv("REPLY_SUGGEST_WAIT_SECONDS", "99")
    assert reply_suggest.wait_seconds_default() == reply_suggest.WAIT_MAX_SECONDS
    monkeypatch.setenv("REPLY_SUGGEST_WAIT_SECONDS", "not-a-number")
    assert reply_suggest.wait_seconds_default() == reply_suggest.WAIT_SECONDS
