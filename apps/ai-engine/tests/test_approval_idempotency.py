"""Approval idempotency, the expired-entry reaper, the 5-minute default and production fail-closed."""
import importlib
import os
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dua_engine.agent import (
    agent_safety,
    agent_store,
)


def make_store(now):
    return agent_safety.PendingStore(clock=lambda: now[0], seconds=300)


def test_default_approval_window_is_sixty_minutes(monkeypatch):
    monkeypatch.delenv("AGENT_APPROVAL_SECONDS", raising=False)
    try:
        assert importlib.reload(agent_safety).APPROVAL_SECONDS == 3600
        assert "60 minutes" in agent_safety.pending_text([{"title": "Save a note"}])
        monkeypatch.setenv("AGENT_APPROVAL_SECONDS", "600")
        assert importlib.reload(agent_safety).APPROVAL_SECONDS == 600
        assert "10 minutes" in agent_safety.pending_text([{"title": "Save a note"}])
    finally:
        monkeypatch.delenv("AGENT_APPROVAL_SECONDS", raising=False)
        importlib.reload(agent_safety)


def test_idempotency_key_is_canonical_and_owner_bound():
    key = agent_safety.idempotency_key
    assert key("o", "create_issue", {"a": 1, "b": 2}) == key("o", "create_issue", {"b": 2, "a": 1})
    assert key("o", "create_issue", {"a": 1}) != key("other", "create_issue", {"a": 1})
    assert key("o", "create_issue", {"a": 1}) != key("o", "comment_on_issue", {"a": 1})
    assert key("o", "create_issue", {"a": 1}, "run:1") == key("o", "create_issue", {"a": 2}, "run:1")
    assert key("o", "create_issue", {"a": 1}, "run:1") != key("o", "create_issue", {"a": 1})
    assert len(key("o", "create_issue", {"title": "secret text"})) == 64 and "secret" not in key("o", "x", {})


def test_repeated_create_returns_the_same_pending_action():
    store = make_store([1000.0])
    first = store.create("owner-1", "create_issue", {"title": "x", "body": "b"})
    again = store.create("owner-1", "create_issue", {"body": "b", "title": "x"})
    assert again["id"] == first["id"] and len(store) == 1
    other_owner = store.create("owner-2", "create_issue", {"title": "x", "body": "b"})
    assert other_owner["id"] != first["id"] and len(store) == 2


def test_create_after_approval_cannot_queue_a_second_run():
    now = [1000.0]
    store = make_store(now)
    action = store.create("owner-1", "create_issue", {"title": "Bug", "body": "Steps"})
    assert store.take(action["id"], "owner-1")["args"] == {"title": "Bug", "body": "Steps"}
    with pytest.raises(agent_safety.ApprovalError) as replay:
        store.create("owner-1", "create_issue", {"title": "Bug", "body": "Steps"})
    assert replay.value.status == 409
    with pytest.raises(agent_safety.ApprovalError) as again:
        store.take(action["id"], "owner-1")
    assert again.value.status == 404  # approve twice: the second one finds nothing
    now[0] += 301  # after the window the same request is a new decision for the owner
    assert store.create("owner-1", "create_issue", {"title": "Bug", "body": "Steps"})["id"] != action["id"]


def test_caller_supplied_key_dedupes_even_with_changed_args():
    store = make_store([1000.0])
    first = store.create("owner-1", "create_issue", {"title": "x", "body": "1"}, request_key="run-1:issue:abc")
    assert store.create("owner-1", "create_issue", {"title": "y", "body": "2"}, request_key="run-1:issue:abc")["id"] == first["id"]


def test_reaper_drops_expired_actions_and_used_keys():
    now = [1000.0]
    store = make_store(now)
    stale = store.create("owner-1", "create_issue", {"title": "old", "body": "b"})
    used = store.create("owner-1", "create_issue", {"title": "used", "body": "b"})
    store.take(used["id"], "owner-1")
    assert len(store) == 1 and len(store._used) == 1
    now[0] += 301
    store.create("owner-1", "create_issue", {"title": "new", "body": "b"})
    assert stale["id"] not in store._items and len(store) == 1 and store._used == {}


def test_expired_message_uses_the_configured_window():
    now = [1000.0]
    store = make_store(now)
    action = store.create("owner-1", "create_issue", {"title": "x", "body": "b"})
    now[0] += 301
    with pytest.raises(agent_safety.ApprovalError) as expired:
        store.take(action["id"], "owner-1")
    assert expired.value.status == 410 and "15 minutes" not in expired.value.message


# ---------------------------------------------------------------- production fail-closed
@pytest.mark.parametrize("value", ["1", "true", "YES", " on "])
def test_production_without_session_db_fails_closed(monkeypatch, value):
    monkeypatch.setenv("ADK_PRODUCTION", value)
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    store = agent_store.approvals()
    assert isinstance(store, agent_safety.ClosedStore)
    for call in (lambda: store.create("owner-1", "create_issue", {"title": "x", "body": "b"}), lambda: store.take("a" * 24, "owner-1")):
        with pytest.raises(agent_safety.ApprovalError) as error:
            call()
        assert error.value.status == 503 and error.value.message == "Approval store unavailable in production."


def test_k_service_without_session_db_fails_closed(monkeypatch):
    monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    monkeypatch.setenv("K_SERVICE", "dua-ai-engine")
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    assert isinstance(agent_store.approvals(), agent_safety.ClosedStore)


def test_outside_production_the_in_memory_store_is_kept(monkeypatch):
    monkeypatch.delenv("ADK_PRODUCTION", raising=False)
    monkeypatch.delenv("K_SERVICE", raising=False)
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    assert agent_store.approvals() is agent_safety.STORE


def test_agent_loop_turns_a_closed_store_into_a_model_message():
    from dua_engine.agent import agent_tools

    run = agent_tools.AgentRun({"approvals": agent_safety.ClosedStore(), "owner_id": "owner-1",
                                "github": SimpleNamespace(issues_enabled=lambda: True),
                                "enqueue": lambda *a: True})
    result = run.request_approval("create_issue", {"title": "x", "body": "b"})
    assert result == {"error": "Approval store unavailable in production."} and run.pending == []


# ---------------------------------------------------------------- SQL store (SQLite; runs where sqlalchemy is installed)
@pytest.fixture
def sql(tmp_path, monkeypatch):
    pytest.importorskip("sqlalchemy")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "approvals.sqlite"))
    agent_store.initialize()
    return agent_store.SqlPendingStore()


def test_sql_store_dedupes_by_args_and_refuses_a_replay_after_claim(sql):
    first = sql.create("owner-a", "create_issue", {"title": "Bug", "body": "Steps"})
    assert sql.create("owner-a", "create_issue", {"body": "Steps", "title": "Bug"})["id"] == first["id"]
    assert sql.take(first["id"], "owner-a")["args"] == {"title": "Bug", "body": "Steps"}
    with pytest.raises(agent_safety.ApprovalError) as replay:
        sql.create("owner-a", "create_issue", {"title": "Bug", "body": "Steps"})
    assert replay.value.status == 409
    with pytest.raises(agent_safety.ApprovalError) as again:
        sql.take(first["id"], "owner-a")
    assert again.value.status == 404


def test_sql_store_reaps_expired_rows_on_create(sql, monkeypatch):
    from sqlalchemy import func, select

    old = sql.create("owner-a", "create_issue", {"title": "old", "body": "b"})
    real = agent_store.time.time
    monkeypatch.setattr(agent_store.time, "time", lambda: real() + agent_safety.APPROVAL_SECONDS + 5)
    fresh = sql.create("owner-a", "create_issue", {"title": "old", "body": "b"})
    assert fresh["id"] != old["id"]  # the expired row was reaped, so the same call is a new decision
    _, table = agent_store.tables()
    db = agent_store.engine()
    try:
        with db.connect() as con:
            assert con.execute(select(func.count()).select_from(table)).scalar_one() == 1
    finally:
        db.dispose()


def test_production_with_session_db_uses_the_sql_store(sql, monkeypatch):
    monkeypatch.setenv("ADK_PRODUCTION", "1")
    assert isinstance(agent_store.approvals(), agent_store.SqlPendingStore)


def test_sql_store_retry_reissue_preserves_claimed_row_and_uuid_run_id(sql):
    import uuid

    from sqlalchemy import select

    original = sql.create("owner-a", "create_issue", {"title": "Bug", "body": "Steps"})
    claimed = sql.take(original["id"], "owner-a")
    with pytest.raises(agent_safety.ApprovalError) as again:
        sql.take(original["id"], "owner-a")
    assert again.value.status == 404

    current = claimed
    retry_ids = []
    for attempt in range(1, agent_safety.MAX_RETRY_ATTEMPTS + 1):
        reissued = agent_safety.reissue_retry(sql, current, "owner-a")
        assert reissued is not None and reissued["id"] != current["id"] and reissued["retry_count"] == attempt
        retry_ids.append(reissued["id"])
        current = sql.take(reissued["id"], "owner-a")
        with pytest.raises(agent_safety.ApprovalError) as dup:
            sql.take(reissued["id"], "owner-a")
        assert dup.value.status == 404

    assert agent_safety.reissue_retry(sql, current, "owner-a") is None

    _, table = agent_store.tables()
    db = agent_store.engine()
    try:
        with db.connect() as con:
            rows = {row["id"]: row for row in con.execute(select(table)).mappings().all()}
        assert rows[original["id"]]["state"] == "claimed"
        for rid in retry_ids:
            assert rows[rid]["state"] == "claimed"
            run_id = rows[rid]["run_id"]
            assert isinstance(run_id, str) and len(run_id) == 36
            uuid.UUID(run_id)
    finally:
        db.dispose()
