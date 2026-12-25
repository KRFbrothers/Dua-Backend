"""Chat summary (DUA_ENABLE_CHAT_SUMMARY, migration 202701110001): a running summary of the older turns of a saved
chat. Offline only: a fake PostgREST and a fake summariser, no model call, no network."""
import json
import re
import sys
import threading
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from urllib.error import HTTPError
from urllib.parse import unquote

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app as engine
from dua_engine.agent import agent_context, chat_summary

ROOT = Path(__file__).resolve().parents[3]
OWNER = "11111111-2222-4333-8444-555555555555"
CONV = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
TOKEN = "owner-token-xyz"
OWNER_HEADERS = {"Authorization": "Bearer " + TOKEN}


class Reply:
    def __init__(self, body=b"", status=200):
        self.body, self.status = body, status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, *args):
        return self.body


def message_id(n):
    return f"00000000-0000-4000-8000-{n:012d}"


class Db:
    """A fake PostgREST over dua_messages and dua_conversation_summaries; records every call."""

    def __init__(self, turns=0, summary=None, table=True, edited=None):
        self.messages = [{"id": message_id(i), "role": "user" if i % 2 == 0 else "assistant",
                          "content": f"turn {i}", "created_at": f"2026-12-25T10:{i // 60:02d}:{i % 60:02d}+00:00",
                          "edited_at": (edited or {}).get(i)} for i in range(turns)]
        self.summary: Any = summary  # None until a row is saved
        self.table = table
        self.calls = []

    def open(self, request, timeout=None):
        url = unquote(request.full_url)
        method = request.get_method()
        body = json.loads(request.data) if request.data else None
        self.calls.append({"url": url, "method": method, "body": body, "auth": request.get_header("Authorization")})
        if "/dua_conversation_summaries" in url:
            if not self.table:
                raise HTTPError(url, 404, "missing", Message(), None)
            if method == "GET":
                return Reply(json.dumps([self.summary] if self.summary else []).encode())
            if method == "POST":
                assert body is not None
                self.summary = {k: v for k, v in body.items() if k not in ("conversation_id", "owner_id")}
                return Reply(b"", 201)
            if method == "PATCH":
                assert body is not None
                self.summary = {**(self.summary or {}), **body}
                return Reply(b"", 204)
            if method == "DELETE":
                self.summary = None
                return Reply(b"", 204)
        if "/dua_messages?" in url and method == "GET":
            if "id=in.(" in url:
                ids = url.split("id=in.(")[1].split(")")[0].split(",")
                rows = [{"id": m["id"], "role": m["role"], "content": m["content"]} for m in self.messages if m["id"] in ids]
            else:
                fields = url.split("select=")[1].split("&")[0].split(",")
                rows = [{k: m[k] for k in fields} for m in self.messages]
            return Reply(json.dumps(rows).encode())
        raise AssertionError("unexpected call " + method + " " + url)


class Summariser:
    def __init__(self, text="Summary text", fail=False):
        self.prompts, self.text, self.fail = [], text, fail

    def __call__(self, prompt):
        self.prompts.append(prompt)
        if self.fail:
            raise RuntimeError("model down")
        return self.text, "gemini-test-fast"


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")
    monkeypatch.setenv("DUA_ENABLE_CHAT_SUMMARY", "1")


def refresh(db, window=21, generate=None):
    return chat_summary.refresh(OWNER, TOKEN, CONV, window, generate=generate, opener=db)


# --- switch and storage -------------------------------------------------------------------------------------


def test_switch_off_reads_writes_and_calls_nothing(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")
    monkeypatch.delenv("DUA_ENABLE_CHAT_SUMMARY", raising=False)
    db, model = Db(turns=60), Summariser()
    assert refresh(db, generate=model) == "off"
    assert chat_summary.load_summary(OWNER, TOKEN, CONV, opener=db) is None
    assert chat_summary.refresh_later(OWNER, TOKEN, CONV, 21) is None
    assert db.calls == [] and model.prompts == []


def test_short_chat_makes_no_model_call(on):
    db, model = Db(turns=21), Summariser()
    assert refresh(db, generate=model) == "unchanged"
    assert model.prompts == []
    assert all(call["method"] == "GET" for call in db.calls)


def test_fewer_than_ten_older_turns_wait(on):
    db, model = Db(turns=21 + chat_summary.MIN_NEW_TURNS - 1), Summariser()
    assert refresh(db, generate=model) == "unchanged"
    assert model.prompts == []


def test_ten_older_turns_make_one_call_and_save_the_row(on):
    db, model = Db(turns=31), Summariser()
    assert refresh(db, generate=model) == "saved"
    assert len(model.prompts) == 1
    prompt = model.prompts[0]
    assert prompt.startswith("Existing summary: (none)")
    assert "User: turn 0" in prompt and "Assistant: turn 9" in prompt and "turn 10" not in prompt
    assert db.summary["summary"] == "Summary text"
    assert db.summary["covered_count"] == 10
    assert db.summary["covered_until_id"] == message_id(9)
    assert db.summary["model"] == "gemini-test-fast"
    insert = next(c for c in db.calls if c["method"] == "POST")
    assert insert["body"]["owner_id"] == OWNER and insert["body"]["conversation_id"] == CONV
    assert all(c["auth"] == "Bearer " + TOKEN for c in db.calls)


def test_next_refresh_merges_only_new_turns_and_patches_granted_columns(on):
    db, model = Db(turns=31), Summariser()
    assert refresh(db, generate=model) == "saved"
    db.summary["updated_at"] = "2026-12-25T11:00:00+00:00"
    db.messages += Db(turns=40).messages[31:]
    assert refresh(db, generate=Summariser("Second")) == "unchanged"  # only 9 older turns are new
    db.messages += Db(turns=50).messages[40:]
    second = Summariser("Second")
    assert refresh(db, generate=second) == "saved"
    assert second.prompts[0].startswith("Existing summary:\nSummary text")
    assert "turn 9" not in second.prompts[0] and "User: turn 10" in second.prompts[0]
    assert db.summary["covered_count"] == 29
    assert db.summary["covered_until_id"] == message_id(28)
    patch = [c for c in db.calls if c["method"] == "PATCH"][-1]
    assert set(patch["body"]) == {"summary", "covered_count", "covered_until_id", "covered_until_at", "model",
                                  "updated_at"}


def test_deleted_older_turn_rebuilds_from_the_start(on):
    db = Db(turns=31)
    assert refresh(db, generate=Summariser()) == "saved"
    db.summary["updated_at"] = "2026-12-25T11:00:00+00:00"
    del db.messages[3]
    model = Summariser("Rebuilt")
    assert refresh(db, generate=model) == "saved"
    assert model.prompts[0].startswith("Existing summary: (none)")
    assert "turn 3" not in model.prompts[0]
    assert db.summary["summary"] == "Rebuilt"


def test_edited_older_turn_rebuilds_from_the_start(on):
    db = Db(turns=31)
    assert refresh(db, generate=Summariser()) == "saved"
    db.summary["updated_at"] = "2026-12-25T11:00:00+00:00"
    db.messages[2]["edited_at"] = "2026-12-25T12:00:00+00:00"
    model = Summariser("Rebuilt")
    assert refresh(db, generate=model) == "saved"
    assert model.prompts[0].startswith("Existing summary: (none)")


def test_no_older_turn_left_deletes_the_row(on):
    db = Db(turns=31)
    assert refresh(db, generate=Summariser()) == "saved"
    db.messages = db.messages[:5]
    model = Summariser()
    assert refresh(db, generate=model) == "deleted"
    assert db.summary is None and model.prompts == []


def test_missing_table_never_pays_for_a_summary(on):
    db, model = Db(turns=60, table=False), Summariser()
    assert refresh(db, generate=model) == "no_storage"
    assert model.prompts == []
    assert chat_summary.load_summary(OWNER, TOKEN, CONV, opener=db) is None


def test_summariser_failure_never_raises(on):
    db = Db(turns=60)
    assert refresh(db, generate=Summariser(fail=True)) == "failed"
    assert refresh(db, generate=Summariser(text="  ")) == "failed"
    assert db.summary is None


def test_bad_ids_or_token_do_nothing(on):
    db = Db(turns=60)
    assert chat_summary.refresh(OWNER, "", CONV, 21, generate=Summariser(), opener=db) == "skip"
    assert chat_summary.refresh(OWNER, TOKEN, "not-a-uuid", 21, generate=Summariser(), opener=db) == "skip"
    assert db.calls == []


def test_one_refresh_at_a_time_per_chat(on):
    db, started, release = Db(turns=31), threading.Event(), threading.Event()

    def slow(prompt):
        started.set()
        assert release.wait(timeout=5)
        return "Summary", "m"

    worker = threading.Thread(target=refresh, args=(db, 21, slow))
    worker.start()
    assert started.wait(timeout=5)
    assert refresh(Db(turns=31), generate=Summariser()) == "busy"
    release.set()
    worker.join(timeout=5)


def test_long_backlog_is_capped_at_three_calls(on):
    db = Db(turns=21)
    big = "x" * 7000
    db.messages = Db(turns=200).messages
    for row in db.messages:
        row["content"] = big
    model = Summariser()
    assert refresh(db, generate=model) == "saved"
    assert len(model.prompts) == chat_summary.MAX_CHUNKS_PER_REFRESH
    assert all(len(p) < chat_summary.MAX_INPUT_CHARS + 20_000 for p in model.prompts)
    assert 0 < db.summary["covered_count"] < 200 - 21


def test_prompt_matches_the_node_summariser():
    node = (ROOT / "apps/api/src/core/context.mjs").read_text()
    instructions = re.search(r"SUMMARY_INSTRUCTIONS = '([^']+)'", node)
    header = re.search(r"summaryContext = summary => '([^']+)\\n'", node)
    assert instructions is not None and header is not None
    assert chat_summary.INSTRUCTIONS == instructions.group(1)
    assert chat_summary.HEADER == header.group(1) + "\n"
    assert chat_summary.summary_block({"summary": " Facts "}) == "\n\n" + chat_summary.HEADER + "Facts"
    assert chat_summary.summary_block(None) == "" and chat_summary.summary_block({"summary": ""}) == ""


def test_migration_and_rollback_shape():
    sql = (ROOT / "supabase/migrations/202701110001_dua_conversation_summaries.sql").read_text()
    assert "create table public.dua_conversation_summaries" in sql
    assert "enable row level security" in sql
    assert re.search(r"references public\.dua_conversations \(id, owner_id\)\s+on delete cascade", sql)
    for action in ("select", "insert", "update", "delete"):
        assert f"for {action} to authenticated" in sql
    assert "revoke all on public.dua_conversation_summaries from public, anon, authenticated" in sql
    rollback = (ROOT / "supabase/rollbacks/202701110001_dua_conversation_summaries.rollback.sql").read_text()
    assert "drop table if exists public.dua_conversation_summaries;" in rollback


# --- /api/chat wiring ----------------------------------------------------------------------------------------


@pytest.fixture
def chat_env(monkeypatch):
    from flask import g

    def allow():
        g.owner_id = OWNER
        g.owner_token = TOKEN

    monkeypatch.setattr(engine, "owner_access_error", allow)
    monkeypatch.setattr(engine, "make_part", lambda text=None, **kwargs: text)
    monkeypatch.setattr(engine, "make_content", lambda role, parts: (role, parts))
    monkeypatch.setattr(engine, "HEARTBEAT_SECONDS", 5)
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **k: "")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **k: None)
    monkeypatch.setattr(agent_context, "save_conversation_message", lambda *a, **k: True)
    seen = {}

    def fake_chat_model(system, data):
        seen["system"] = system

        def generate(contents, stream=False, **kwargs):
            chunks = [SimpleNamespace(text="Hello", candidates=[])]
            return iter(chunks) if stream else SimpleNamespace(text="Hello", candidates=[])
        return SimpleNamespace(generate_content=generate)

    monkeypatch.setattr(engine, "get_chat_model", fake_chat_model)
    return engine.app.test_client(), seen


def post(client, **extra):
    body = {"model": "Dua", "stream": True, "messages": [{"role": "user", "text": "Hi"}], "conversation_id": CONV}
    r = client.post("/api/chat", headers=OWNER_HEADERS, json={**body, **extra})
    assert r.status_code == 200
    r.get_data()
    return r


def test_chat_with_switch_off_never_touches_the_summary(chat_env, monkeypatch):
    client, seen = chat_env
    monkeypatch.delenv("DUA_ENABLE_CHAT_SUMMARY", raising=False)
    called = []
    monkeypatch.setattr(chat_summary, "load_summary", lambda *a, **k: called.append("load"))
    monkeypatch.setattr(chat_summary, "refresh", lambda *a, **k: called.append("refresh"))
    post(client)
    assert called == []
    assert chat_summary.HEADER not in seen["system"]


def test_chat_with_switch_on_adds_the_summary_and_refreshes_after_the_reply(chat_env, monkeypatch):
    client, seen = chat_env
    monkeypatch.setenv("DUA_ENABLE_CHAT_SUMMARY", "1")
    monkeypatch.setattr(chat_summary, "load_summary", lambda *a, **k: {"summary": "Fareed likes short answers."})
    refreshed = threading.Event()
    args = {}

    def fake_refresh(owner_id, owner_token, conversation_id, window_turns, **kwargs):
        args.update(owner=owner_id, conv=conversation_id, window=window_turns)
        refreshed.set()

    monkeypatch.setattr(chat_summary, "refresh", fake_refresh)
    post(client)
    assert chat_summary.HEADER + "Fareed likes short answers." in seen["system"]
    assert refreshed.wait(timeout=5)
    assert args == {"owner": OWNER, "conv": CONV, "window": 2}


def test_temporary_chat_gets_no_summary(chat_env, monkeypatch):
    monkeypatch.setenv("DUA_ENABLE_CHAT_SUMMARY", "1")
    called = []
    monkeypatch.setattr(chat_summary, "load_summary", lambda *a, **k: called.append("load"))
    monkeypatch.setattr(chat_summary, "refresh", lambda *a, **k: called.append("refresh"))
    r = engine.app.test_client().post("/api/chat", headers=OWNER_HEADERS, json={
        "model": "Dua", "stream": True, "messages": [{"role": "user", "text": "Hi"}], "temporary": True})
    assert r.status_code == 200
    r.get_data()
    assert called == []


def test_summary_load_failure_fails_open(chat_env, monkeypatch):
    client, seen = chat_env
    monkeypatch.setenv("DUA_ENABLE_CHAT_SUMMARY", "1")

    def boom(*a, **k):
        raise RuntimeError("down")

    monkeypatch.setattr(chat_summary, "load_summary", boom)
    monkeypatch.setattr(chat_summary, "refresh", lambda *a, **k: None)
    post(client)
    assert chat_summary.HEADER not in seen["system"]
