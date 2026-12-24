"""Tests for structured grounding citations/queries and dua_messages.sources persistence."""
import io
import json
import sys
from pathlib import Path
from types import SimpleNamespace as NS
from urllib.error import HTTPError

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as engine
from dua_engine.agent import agent_context


def _grounding_response(text="Perplexity cites inline.", chunks=(), queries=(), supports=()):
    return NS(
        text=text,
        candidates=[
            NS(
                content=NS(parts=[NS(text=text)] if text else []),
                finish_reason="STOP",
                grounding_metadata=NS(
                    grounding_chunks=[
                        NS(web=NS(uri=url, title=title, domain=domain))
                        for url, title, domain in chunks
                    ],
                    web_search_queries=list(queries),
                    grounding_supports=[
                        NS(
                            segment=NS(start_index=start, end_index=end, text=seg_text),
                            grounding_chunk_indices=list(indices),
                        )
                        for start, end, seg_text, indices in supports
                    ],
                ),
            )
        ],
    )


def _sse_events(raw: bytes):
    events = []
    for block in raw.decode("utf-8").split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    return events


def test_grounding_metadata_and_merge_chat_grounding():
    resp1 = _grounding_response(
        "Answer part 1.",
        chunks=[
            ("http://insecure.test/bad", "Bad", ""),
            ("https://docs.example/a", "Docs A", "docs.example"),
        ],
        queries=["dua citations", "dua citations"],
        supports=[(0, 14, "Answer part 1.", [0, 1])],
    )
    meta1 = engine.grounding_metadata(resp1)
    assert meta1["sources"] == [
        {"id": 1, "title": "Docs A", "url": "https://docs.example/a", "domain": "docs.example"}
    ]
    assert meta1["queries"] == ["dua citations"]
    assert meta1["citations"] == [{"start": 0, "end": 14, "sourceIds": [1], "text": "Answer part 1."}]

    resp2 = _grounding_response(
        "Answer part 2.",
        chunks=[
            ("https://docs.example/a", "Docs A", "docs.example"),
            ("https://news.example/b", "News B", "news.example"),
        ],
        queries=["dua citations", "second query"],
        supports=[(15, 29, "Answer part 2.", [0, 1])],
    )
    state = {"sources": [], "queries": [], "citations": []}
    engine.merge_chat_grounding(state, resp1)
    engine.merge_chat_grounding(state, resp2)
    assert [s["id"] for s in state["sources"]] == [1, 2]
    assert state["queries"] == ["dua citations", "second query"]
    assert state["citations"] == [
        {"start": 0, "end": 14, "sourceIds": [1], "text": "Answer part 1."},
        {"start": 15, "end": 29, "sourceIds": [1, 2], "text": "Answer part 2."},
    ]


def test_routes_emit_queries_and_citations_and_save_sources(monkeypatch):
    monkeypatch.setattr(engine, "owner_access_error", lambda: None)
    monkeypatch.setattr(engine, "CHAT_WEB_SEARCH", "1")
    monkeypatch.setattr(engine, "CHAT_CODE_EXECUTION", "0")
    monkeypatch.setattr(engine, "google_search_tool", lambda: "SEARCH_TOOL")
    monkeypatch.setattr(engine, "make_part", lambda **kw: kw)
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})

    chunk1 = _grounding_response(
        "Grounded answer.",
        chunks=[("https://docs.example/p", "Docs Page", "docs.example")],
        queries=["grounded query"],
        supports=[(0, 16, "Grounded answer.", [0])],
    )

    class FakeModel:
        def generate_content(self, _contents, stream=False, **_kwargs):
            return iter([chunk1]) if stream else chunk1

    monkeypatch.setattr(engine, "get_chat_model", lambda *_a, **_kw: FakeModel())

    client = engine.app.test_client()

    # Non-streaming JSON includes sources, queries, citations, and plain-text footer.
    res_json = client.post("/api/chat", json={"messages": [{"role": "user", "text": "Hi"}], "stream": False})
    assert res_json.status_code == 200
    body = res_json.get_json()
    assert body["sources"] == [{"id": 1, "title": "Docs Page", "url": "https://docs.example/p", "domain": "docs.example"}]
    assert body["queries"] == ["grounded query"]
    assert body["citations"] == [{"start": 0, "end": 16, "sourceIds": [1], "text": "Grounded answer."}]
    assert "\n\nSources:\n[1] Docs Page\nhttps://docs.example/p" in body["text"]

    # Streaming SSE emits the exact same schema.
    res_sse = client.post("/api/chat", json={"messages": [{"role": "user", "text": "Hi"}], "stream": True})
    assert res_sse.status_code == 200
    events = _sse_events(res_sse.data)
    sources_event = next(e for e in events if e["type"] == "sources")
    assert sources_event == {
        "type": "sources",
        "sources": [{"id": 1, "title": "Docs Page", "url": "https://docs.example/p", "domain": "docs.example"}],
        "queries": ["grounded query"],
        "citations": [{"start": 0, "end": 16, "sourceIds": [1], "text": "Grounded answer."}],
    }


@pytest.mark.parametrize("status_code", [400, 403])
def test_save_conversation_message_persists_sources_and_falls_back(monkeypatch, status_code):
    monkeypatch.setenv("SUPABASE_URL", "https://proj.supabase.co")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon-key")
    conv_id = "11111111-1111-4111-8111-111111111111"
    trace_id = "a" * 32
    sources_payload = {
        "sources": [{"id": 1, "title": "Docs", "url": "https://docs.example/a", "domain": "docs.example"}],
        "queries": ["q1"],
        "citations": [{"start": 0, "end": 4, "sourceIds": [1]}],
    }

    sent_bodies = []

    class OkResp:
        status = 201
        def __enter__(self): return self
        def __exit__(self, *_a): return False

    class Opener:
        def __init__(self, fail_keys):
            self.fail_keys = set(fail_keys)

        def open(self, req, timeout=5.0):
            payload = json.loads(req.data.decode("utf-8"))
            sent_bodies.append(payload)
            if any(k in payload for k in self.fail_keys):
                from email.message import Message
                raise HTTPError(req.full_url, status_code, "rejected", Message(), io.BytesIO(b"{}"))
            return OkResp()

    # Case 1: migrated DB stores both sources and trace_id.
    sent_bodies.clear()
    ok = agent_context.save_conversation_message(
        "owner-1", "tok", conv_id, "assistant", "Hello", agent_id="dua-ai",
        opener=Opener(set()), trace_id=trace_id, sources=sources_payload,
    )
    assert ok is True
    assert len(sent_bodies) == 1
    assert sent_bodies[0]["sources"] == sources_payload
    assert sent_bodies[0]["trace_id"] == trace_id

    # Case 2: only `sources` is unmigrated -> retries without `sources` while preserving `trace_id`.
    sent_bodies.clear()
    ok = agent_context.save_conversation_message(
        "owner-1", "tok", conv_id, "assistant", "Hello", agent_id="dua-ai",
        opener=Opener({"sources"}), trace_id=trace_id, sources=sources_payload,
    )
    assert ok is True
    assert len(sent_bodies) == 2
    assert "sources" in sent_bodies[0] and "trace_id" in sent_bodies[0]
    assert "sources" not in sent_bodies[1] and sent_bodies[1]["trace_id"] == trace_id

    # Case 3: both `sources` and `trace_id` are unmigrated -> retries without both.
    sent_bodies.clear()
    ok = agent_context.save_conversation_message(
        "owner-1", "tok", conv_id, "assistant", "Hello", agent_id="dua-ai",
        opener=Opener({"sources", "trace_id"}), trace_id=trace_id, sources=sources_payload,
    )
    assert ok is True
    assert len(sent_bodies) == 3
    assert "sources" not in sent_bodies[2] and "trace_id" not in sent_bodies[2]
