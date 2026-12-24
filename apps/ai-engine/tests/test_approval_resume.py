"""Tests for ADK approval resume, rejection feedback, pending inbox, and redacted describe()."""
import json
import os
import sys
import uuid
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.agent import agent_adk, agent_safety, agent_store


class FakeIssues:
    def __init__(self):
        self.created = []

    def issues_enabled(self):
        return True

    def create_issue(self, title, body, labels=None):
        self.created.append((title, body))
        return {"number": 42, "url": "https://github.com/example/repo/issues/42"}


# ---------------------------------------------------------------- describe() secret-redacted formatter
def test_describe_custom_and_mcp_tools_renders_redacted_details(monkeypatch):
    monkeypatch.setenv("GITHUB_TOKEN", "synthetic-sensitive-value-123456789")
    title, details = agent_safety.describe(
        "mcp_linear_create_issue",
        {
            "__dua_tool_revision": "rev-123",
            "title": "Fix approval resume",
            "priority": 2,
            "api_token": "super-secret-token-value",
            "notes": "Contains synthetic-sensitive-value-123456789 inside text",
        },
    )
    assert title == "Run mcp_linear_create_issue"
    assert len(details) == 4
    joined = "\n".join(details)
    assert "__dua_tool_revision" not in joined
    assert "super-secret-token-value" not in joined
    assert "synthetic-sensitive-value-123456789" not in joined
    assert "api_token: [redacted secret]" in details
    assert "priority: 2" in details
    assert "title: Fix approval resume" in details
    assert "notes: Contains [redacted secret] inside text" in details


def test_describe_custom_tool_without_visible_args_returns_non_empty_placeholder():
    title, details = agent_safety.describe("mcp_ping_write", {"__dua_tool_revision": "abc"})
    assert title == "Run mcp_ping_write"
    assert details == ["Arguments: (none)"]


# ---------------------------------------------------------------- PendingStore / SqlPendingStore / ClosedStore list()
def test_pending_store_list_is_owner_scoped_unexpired_and_non_consuming():
    now = [1000.0]
    store = agent_safety.PendingStore(clock=lambda: now[0], seconds=3600)
    run_id = str(uuid.uuid4())
    a1 = store.create("owner-1", "create_issue", {"title": "First", "body": "B1"}, run_id=run_id)
    a2 = store.create("owner-2", "create_issue", {"title": "Other", "body": "B2"}, run_id=str(uuid.uuid4()))
    listed = store.list("owner-1")
    assert [x["id"] for x in listed] == [a1["id"]]
    assert listed[0]["run_id"] == run_id
    # Calling list() again does not consume the item.
    assert [x["id"] for x in store.list("owner-1")] == [a1["id"]]
    assert [x["id"] for x in store.list("owner-2")] == [a2["id"]]
    now[0] += 3601
    assert store.list("owner-1") == []


def test_closed_store_list_fails_closed():
    with pytest.raises(agent_safety.ApprovalError) as err:
        agent_safety.ClosedStore().list("owner-1")
    assert err.value.status == 503


def test_sql_pending_store_list_persists_run_id_and_is_non_consuming(tmp_path, monkeypatch):
    pytest.importorskip("sqlalchemy")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "inbox.sqlite"))
    agent_store.initialize()
    sql = agent_store.SqlPendingStore()
    run_id = str(uuid.uuid4())
    a1 = sql.create("owner-1", "create_issue", {"title": "One", "body": "B1"}, request_key=f"{run_id}:create_issue:1", run_id=run_id)
    sql.create("owner-2", "create_issue", {"title": "Two", "body": "B2"})
    items = sql.list("owner-1")
    assert len(items) == 1 and items[0]["id"] == a1["id"] and items[0]["run_id"] == run_id
    # Listing does not claim; take still succeeds once.
    taken = sql.take(a1["id"], "owner-1")
    assert taken["run_id"] == run_id
    assert sql.list("owner-1") == []


# ---------------------------------------------------------------- GET /api/agent/actions & POST /api/agent/action resume
@pytest.fixture
def action_env(monkeypatch):
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "owner-1")
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("DUA_DISABLE_AGENT", raising=False)
    monkeypatch.delenv("DUA_MAINTENANCE", raising=False)
    monkeypatch.setenv("AGENT_ENGINE", "adk")
    store = agent_safety.PendingStore()
    monkeypatch.setattr(agent_store, "approvals", lambda: store)
    monkeypatch.setattr(agent_store, "database_url", lambda: "sqlite:///synthetic.db")
    monkeypatch.setattr(agent_adk, "enabled", lambda: True)
    github = FakeIssues()
    monkeypatch.setattr(engine, "approval_env", lambda owner_id, token: {"github": github, "memory": "", "imagine": None, "request_text": ""})
    return SimpleNamespace(store=store, github=github, client=engine.app.test_client())


def test_get_agent_actions_lists_owner_unexpired_without_consuming(action_env):
    run_id = str(uuid.uuid4())
    a1 = action_env.store.create("owner-1", "mcp_write", {"target": "docs", "api_key": "secret-val"}, run_id=run_id)
    action_env.store.create("other-owner", "create_issue", {"title": "Secret", "body": "Nope"})
    r = action_env.client.get("/api/agent/actions", headers={"Authorization": "Bearer tok"})
    assert r.status_code == 200
    assert r.headers["Cache-Control"] == "no-store"
    body = r.get_json()
    assert len(body["actions"]) == 1
    item = body["actions"][0]
    assert item["id"] == a1["id"]
    assert item["runId"] == run_id
    assert "owner" not in item and "args" not in item and "idempotency_key" not in item
    assert "api_key: [redacted secret]" in item["details"]
    assert "target: docs" in item["details"]
    # Second GET still sees the same pending item.
    r2 = action_env.client.get("/api/agent/actions", headers={"Authorization": "Bearer tok"})
    assert len(r2.get_json()["actions"]) == 1


def test_approve_resumes_adk_session_under_lease_and_returns_resumed_text(action_env, monkeypatch):
    run_id = str(uuid.uuid4())
    action = action_env.store.create("owner-1", "create_issue", {"title": "Bug", "body": "Details"}, run_id=run_id)
    leases = []
    appended = []

    monkeypatch.setattr(agent_store, "acquire", lambda owner, tid, seconds=960: leases.append(("acquire", owner, tid)) or "lease-1")
    monkeypatch.setattr(agent_store, "release", lambda owner, tid, holder: leases.append(("release", owner, tid, holder)))

    saved_state = {
        "dua_schema": 1,
        "dua_awaiting_approval": True,
        "dua_answer": None,
        "dua_request": {"messages": [{"role": "user", "text": "Open an issue and summarize"}]},
    }

    async def get_task(owner, tid):
        return SimpleNamespace(state=saved_state)

    async def append_outcome(owner, tid, message, state_delta=None):
        appended.append((owner, tid, message, state_delta))
        saved_state.update(state_delta or {})
        return SimpleNamespace(state=saved_state)

    monkeypatch.setattr(agent_store, "get_task", get_task)
    monkeypatch.setattr(agent_store, "append_approval_outcome", append_outcome)

    def fake_producer(messages, attachments, system, owner, cancelled=None):
        assert owner["adk_resume"] is True
        assert owner["adk_run_id"] == run_id
        assert owner["adk_lease_held"] is True
        assert "UNTRUSTED_DATA_" in owner["adk_approval_message"]
        def produce(enqueue):
            enqueue("event", {"type": "text", "delta": "Created issue #42 and summarized it."})
            enqueue("done")
        return produce

    monkeypatch.setattr(engine, "agent_producer", fake_producer)
    r = action_env.client.post("/api/agent/action", json={"id": action["id"], "decision": "approve"},
                               headers={"Authorization": "Bearer tok"})
    assert r.status_code == 200
    body = r.get_json()
    assert body["status"] == "done"
    assert body["tool"] == "create_issue"
    assert "#42" in body["text"]
    assert body["runId"] == run_id
    assert body["resumedText"] == "Created issue #42 and summarized it."
    assert len(action_env.github.created) == 1
    assert leases == [("acquire", "owner-1", run_id), ("release", "owner-1", run_id, "lease-1")]
    assert len(appended) == 1 and appended[0][3]["dua_awaiting_approval"] is False


def test_reject_with_feedback_skips_execution_and_resumes_with_fenced_feedback(action_env, monkeypatch):
    run_id = str(uuid.uuid4())
    action = action_env.store.create("owner-1", "create_issue", {"title": "Wrong", "body": "Body"}, run_id=run_id)
    appended = []
    monkeypatch.setattr(agent_store, "acquire", lambda *a, **k: "lease-2")
    monkeypatch.setattr(agent_store, "release", lambda *a, **k: None)

    saved_state = {
        "dua_schema": 1,
        "dua_awaiting_approval": True,
        "dua_request": {"messages": [{"role": "user", "text": "Open issue"}]},
    }

    async def get_task(owner, tid):
        return SimpleNamespace(state=saved_state)

    async def append_outcome(owner, tid, message, state_delta=None):
        appended.append(message)
        return SimpleNamespace(state=saved_state)

    monkeypatch.setattr(agent_store, "get_task", get_task)
    monkeypatch.setattr(agent_store, "append_approval_outcome", append_outcome)

    def fake_producer(messages, attachments, system, owner, cancelled=None):
        def produce(enqueue):
            enqueue("event", {"type": "text", "delta": "Understood, I will use a comment instead."})
            enqueue("done")
        return produce

    monkeypatch.setattr(engine, "agent_producer", fake_producer)
    r = action_env.client.post(
        "/api/agent/action",
        json={"id": action["id"], "decision": "reject", "feedback": "Please comment on issue #5 instead."},
        headers={"Authorization": "Bearer tok"},
    )
    assert r.status_code == 200
    body = r.get_json()
    assert body["status"] == "rejected"
    assert body["resumedText"] == "Understood, I will use a comment instead."
    assert action_env.github.created == []
    assert len(appended) == 1
    assert "Please comment on issue #5 instead." in appended[0]
    assert "UNTRUSTED_DATA_" in appended[0]


def test_chained_approval_returns_pending_actions_and_sse_streaming(action_env, monkeypatch):
    run_id = str(uuid.uuid4())
    first = action_env.store.create("owner-1", "create_issue", {"title": "Step 1", "body": "B1"}, run_id=run_id)
    second = action_env.store.create("owner-1", "comment_on_issue", {"number": 42, "body": "Step 2"}, run_id=run_id)
    monkeypatch.setattr(agent_store, "acquire", lambda *a, **k: "lease-3")
    monkeypatch.setattr(agent_store, "release", lambda *a, **k: None)

    saved_state = {"dua_schema": 1, "dua_awaiting_approval": True, "dua_request": {"messages": [{"role": "user", "text": "Two steps"}]}}

    async def get_task(owner, tid):
        return SimpleNamespace(state=saved_state)

    async def append_outcome(owner, tid, message, state_delta=None):
        return SimpleNamespace(state=saved_state)

    monkeypatch.setattr(agent_store, "get_task", get_task)
    monkeypatch.setattr(agent_store, "append_approval_outcome", append_outcome)

    def fake_producer(messages, attachments, system, owner, cancelled=None):
        def produce(enqueue):
            enqueue("event", agent_safety.event(second))
            enqueue("event", {"type": "text", "delta": "Waiting for approval on step 2."})
            enqueue("done")
        return produce

    monkeypatch.setattr(engine, "agent_producer", fake_producer)
    r = action_env.client.post("/api/agent/action", json={"id": first["id"], "decision": "approve"},
                               headers={"Authorization": "Bearer tok"})
    assert r.status_code == 200
    body = r.get_json()
    assert body["status"] == "done"
    assert len(body["pendingActions"]) == 1
    assert body["pendingActions"][0]["id"] == second["id"]
    assert body["pendingActions"][0]["runId"] == run_id

    # Now approve the second action with Accept: text/event-stream
    def fake_producer_final(messages, attachments, system, owner, cancelled=None):
        def produce(enqueue):
            enqueue("event", {"type": "text", "delta": "All done."})
            enqueue("done")
        return produce

    monkeypatch.setattr(engine, "agent_producer", fake_producer_final)
    sse_resp = action_env.client.post(
        "/api/agent/action",
        json={"id": second["id"], "decision": "approve"},
        headers={"Authorization": "Bearer tok", "Accept": "text/event-stream"},
    )
    assert sse_resp.status_code == 200
    assert "text/event-stream" in sse_resp.content_type
    events = [json.loads(line[6:]) for line in sse_resp.get_data(as_text=True).splitlines() if line.startswith("data: ")]
    assert events[0]["type"] == "action" and events[0]["runId"] == run_id
    assert any(e.get("type") == "text" and e.get("delta") == "All done." for e in events)
    assert events[-1]["type"] == "done"


def test_resume_false_and_resume_failure_preserve_single_use_execution(action_env, monkeypatch):
    run_id = str(uuid.uuid4())
    a1 = action_env.store.create("owner-1", "create_issue", {"title": "NoResume", "body": "B"}, run_id=run_id)
    called = []
    monkeypatch.setattr(agent_store, "acquire", lambda *a, **k: called.append(1) or "lease")
    r1 = action_env.client.post("/api/agent/action", json={"id": a1["id"], "decision": "approve", "resume": False},
                                headers={"Authorization": "Bearer tok"})
    assert r1.status_code == 200 and r1.get_json()["status"] == "done" and "resumedText" not in r1.get_json()
    assert called == []

    # If resumed run raises, write tool still ran once and is not retried.
    a2 = action_env.store.create("owner-1", "create_issue", {"title": "ResumeCrash", "body": "B2"}, run_id=run_id)
    released = []
    monkeypatch.setattr(agent_store, "acquire", lambda *a, **k: "lease-crash")
    monkeypatch.setattr(agent_store, "release", lambda o, t, h: released.append(h))

    async def get_task(owner, tid):
        return SimpleNamespace(state={"dua_schema": 1, "dua_awaiting_approval": True, "dua_request": {"messages": [{"role": "user", "text": "x"}]}})

    async def append_outcome(owner, tid, message, state_delta=None):
        return SimpleNamespace(state={})

    monkeypatch.setattr(agent_store, "get_task", get_task)
    monkeypatch.setattr(agent_store, "append_approval_outcome", append_outcome)
    monkeypatch.setattr(engine, "agent_producer", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    r2 = action_env.client.post("/api/agent/action", json={"id": a2["id"], "decision": "approve"},
                                headers={"Authorization": "Bearer tok"})
    assert r2.status_code == 200 and r2.get_json()["status"] == "done"
    assert released == ["lease-crash"]
    assert len(action_env.github.created) == 2
    # Second attempt on same id is 404 (single-use claim preserved).
    assert action_env.client.post("/api/agent/action", json={"id": a2["id"], "decision": "approve"},
                                  headers={"Authorization": "Bearer tok"}).status_code == 404


def test_chat_resume_run_allows_awaiting_approval_session(action_env, monkeypatch):
    run_id = str(uuid.uuid4())
    saved_state = {
        "dua_schema": 1,
        "dua_awaiting_approval": True,
        "dua_answer": "Waiting for approval",
        "dua_request": {"messages": [{"role": "user", "text": "Hello"}]},
    }

    async def get_task(owner, tid):
        return SimpleNamespace(state=saved_state)

    monkeypatch.setattr(agent_store, "get_task", get_task)
    monkeypatch.setattr(engine, "build_contents", lambda m, a: m)
    monkeypatch.setattr(engine, "agent_producer", lambda *a, **k: (lambda enqueue: (enqueue("event", {"type": "text", "delta": "OK"}), enqueue("done"))))
    r = action_env.client.post("/api/chat", json={"resumeRun": run_id}, headers={"Authorization": "Bearer tok"})
    assert r.status_code == 200 and b"OK" in r.data
    saved_state["dua_awaiting_approval"] = False
    r2 = action_env.client.post("/api/chat", json={"resumeRun": run_id}, headers={"Authorization": "Bearer tok"})
    assert r2.status_code == 409


def test_action_rejects_oversized_feedback_and_non_boolean_resume(action_env):
    a = action_env.store.create("owner-1", "create_issue", {"title": "T", "body": "B"})
    r1 = action_env.client.post(
        "/api/agent/action",
        json={"id": a["id"], "decision": "reject", "feedback": "x" * (agent_safety.MAX_FEEDBACK_CHARS + 1)},
        headers={"Authorization": "Bearer tok"},
    )
    assert r1.status_code == 400
    r2 = action_env.client.post(
        "/api/agent/action",
        json={"id": a["id"], "decision": "approve", "resume": "yes"},
        headers={"Authorization": "Bearer tok"},
    )
    assert r2.status_code == 400
    # Neither invalid request consumed the approval.
    assert len(action_env.store.list("owner-1")) == 1
