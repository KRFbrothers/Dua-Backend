"""Unit tests for sync engine caching, fork safety, and per-run async session pooling."""
import asyncio
import os
import sys
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.agent import agent_store


@pytest.fixture(autouse=True)
def _clean_engine_cache():
    agent_store.dispose_engines()
    agent_store._PREPARED.clear()
    agent_store._WARM_UP = None
    yield
    agent_store.dispose_engines()
    agent_store._PREPARED.clear()
    agent_store._WARM_UP = None


def test_sync_engine_caches_bounded_queue_pool_for_postgres(monkeypatch):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("psycopg")
    from sqlalchemy import event
    from sqlalchemy.pool import QueuePool

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)

    first = agent_store.engine()
    second = agent_store.engine()

    assert first is second
    assert isinstance(first.pool, QueuePool)
    assert first.pool.size() == 2
    assert first.pool._max_overflow == 3
    assert first.pool._pre_ping is True
    assert first.pool._recycle == 300
    assert first.pool._timeout == 10
    assert event.contains(first, "connect", agent_store._pin_search_path)


def test_sync_engine_invalidates_on_url_change(monkeypatch):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("psycopg")

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db1.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    first = agent_store.engine()

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db2.example.supabase.co:5432/postgres")
    second = agent_store.engine()

    assert first is not second


def test_sync_engine_fork_safety_does_not_dispose_parent_sockets(monkeypatch):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("psycopg")

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)

    parent_pid = os.getpid()
    parent_engine = agent_store.engine()
    disposed = []
    monkeypatch.setattr(parent_engine, "dispose", lambda: disposed.append("parent"))

    # Simulate a forked child PID: new engine created without disposing parent.
    monkeypatch.setattr(os, "getpid", lambda: parent_pid + 1000)
    child_engine = agent_store.engine()

    assert child_engine is not parent_engine
    assert disposed == []

    # dispose_engines() in the child must not dispose parent-PID engines.
    agent_store.dispose_engines()
    assert disposed == []

    # _clear_engines_after_fork() drops cached references without disposing.
    monkeypatch.setattr(os, "getpid", lambda: parent_pid)
    fresh_parent = agent_store.engine()
    fresh_disposed = []
    monkeypatch.setattr(fresh_parent, "dispose", lambda: fresh_disposed.append("fresh"))
    agent_store._clear_engines_after_fork()
    assert fresh_disposed == []
    assert agent_store._ENGINES == {}


def test_null_pool_fallbacks_for_sqlite_env_and_transaction_port(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    from sqlalchemy.pool import NullPool

    # SQLite always uses NullPool.
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "local.sqlite"))
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    sqlite_engine = agent_store.engine()
    assert isinstance(sqlite_engine.pool, NullPool)

    pytest.importorskip("psycopg")
    # Explicit ADK_DB_POOL_MODE=null forces NullPool for PostgreSQL.
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.setenv("ADK_DB_POOL_MODE", "null")
    null_mode_engine = agent_store.engine()
    assert isinstance(null_mode_engine.pool, NullPool)

    # Supabase transaction pooler port 6543 automatically falls back to NullPool.
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:6543/postgres")
    tx_pooler_engine = agent_store.engine()
    assert isinstance(tx_pooler_engine.pool, NullPool)


def test_async_service_configures_bounded_pool_for_postgres_and_null_pool_fallbacks(monkeypatch, tmp_path):
    pytest.importorskip("google.adk")
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("asyncpg")
    from sqlalchemy import event
    from sqlalchemy.pool import AsyncAdaptedQueuePool, NullPool

    async def inspect_service():
        sessions = agent_store.service()
        try:
            pool = sessions.db_engine.pool
            has_listener = event.contains(sessions.db_engine.sync_engine, "connect", agent_store._pin_search_path)
            return pool, has_listener
        finally:
            await sessions.close()

    # Standard Postgres session pooler (port 5432) -> bounded per-run async pool.
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    pg_pool, has_listener = asyncio.run(inspect_service())
    assert isinstance(pg_pool, AsyncAdaptedQueuePool)
    assert pg_pool.size() == 1
    assert pg_pool._max_overflow == 1
    assert pg_pool._pre_ping is True
    assert pg_pool._recycle == 300
    assert has_listener

    # ADK_DB_POOL_MODE=null -> NullPool.
    monkeypatch.setenv("ADK_DB_POOL_MODE", "null")
    null_pool, _ = asyncio.run(inspect_service())
    assert isinstance(null_pool, NullPool)

    # Transaction pooler port 6543 -> NullPool.
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:6543/postgres")
    tx_pool, _ = asyncio.run(inspect_service())
    assert isinstance(tx_pool, NullPool)

    # SQLite -> NullPool.
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "async.sqlite"))
    sqlite_pool, _ = asyncio.run(inspect_service())
    assert isinstance(sqlite_pool, NullPool)


def test_sync_callers_reuse_shared_engine_without_disposing(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("pgvector")

    import app
    from dua_engine.agent import agent_documents
    from dua_engine.coding import coding_checkpoints

    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "shared.sqlite"))
    monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "1")
    agent_store.initialize()
    agent_documents.initialize()
    # One-off initialize() helpers should not leave cached engines open.
    assert agent_store._ENGINES == {}

    shared = agent_store.engine()
    disposed = []
    real_dispose = shared.dispose
    monkeypatch.setattr(shared, "dispose", lambda: disposed.append("disposed"))

    try:
        # 1. Status, leases, and approvals
        agent_store.status()
        lease = agent_store.acquire("owner-1", "a91d5d9b-99d1-409b-b38b-86a09b9c5276")
        agent_store.release("owner-1", "a91d5d9b-99d1-409b-b38b-86a09b9c5276", lease)
        action = agent_store.SqlPendingStore().create("owner-1", "create_issue", {"title": "t", "body": "b"})
        agent_store.SqlPendingStore().take(action["id"], "owner-1")

        # 2. Documents
        class StubEmbed:
            space = "offline:test:2"

            def __call__(self, texts, query=False):
                return [[1.0, 0.0] for _ in texts]

        docs = agent_documents.Documents("owner-1", StubEmbed())
        added = docs.add("Doc", "Hello world")
        docs.list()
        docs.search("Hello")
        docs.delete(added["id"])

        # 3. Coding checkpoints
        workspace = SimpleNamespace(
            staged={"README.md": "hello\n"},
            pr_target=None,
            base_sha="a" * 40,
            checkpoint_id=None,
            checkpoint_revision=0,
            github=SimpleNamespace(repo="KRFbrothers/Dua-Backend"),
            fingerprint=lambda: "fp-1",
            saved_fingerprint=None,
        )
        saved = coding_checkpoints.save(workspace, "owner-1")
        coding_checkpoints.load("owner-1", saved["id"], "KRFbrothers/Dua-Backend")
        coding_checkpoints.list_owned("owner-1", "KRFbrothers/Dua-Backend")

        # 4. Token helpers in app.py (uses shared engine; falls back to memory on SQLite without dua_adk schema)
        app.tokens_used_today("owner-1")
        app.add_tokens("owner-1", 42)

        assert disposed == []
        assert agent_store.engine() is shared
    finally:
        monkeypatch.setattr(shared, "dispose", real_dispose)


def test_cleanup_note_vectors_disposes_cached_engine_on_default_factory(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("pgvector")

    import cleanup_note_vectors
    from dua_engine.agent import agent_documents

    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "cleanup.sqlite"))
    agent_documents.initialize()
    result = cleanup_note_vectors.cleanup_note_vectors(dry_run=True)
    assert result == {"skipped": False, "documents": 0, "chunks": 0}
    assert agent_store._ENGINES == {}


def test_sync_engine_disposes_superseded_engine_on_url_change(monkeypatch):
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("psycopg")

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db1.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    first = agent_store.engine()
    disposed = []
    real_dispose = first.dispose
    monkeypatch.setattr(first, "dispose", lambda: (disposed.append("first"), real_dispose()))

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db2.example.supabase.co:5432/postgres")
    second = agent_store.engine()

    assert first is not second
    assert disposed == ["first"]
    assert list(agent_store._ENGINES.values()) == [second]

    agent_store.dispose_engine()
    assert agent_store._ENGINES == {}


def test_pooled_postgres_engine_pins_search_path_once_across_n_operations(monkeypatch):
    pytest.importorskip("sqlalchemy")
    psycopg = pytest.importorskip("psycopg")
    from sqlalchemy import text

    search_path_calls = []
    connect_calls = []

    class FakeCursor:
        rowcount = -1

        def __init__(self):
            self._rows = []
            self.description = None

        def execute(self, statement, _params=None):
            stmt = str(statement)
            if stmt == agent_store.SEARCH_PATH_SQL:
                search_path_calls.append(stmt)
                self._rows = []
                self.description = None
            elif "pg_catalog.version" in stmt:
                self._rows = [("PostgreSQL 17.0",)]
                self.description = [("version", None, None, None, None, None, None)]
            elif "current_schema" in stmt:
                self._rows = [("dua_adk",)]
                self.description = [("current_schema", None, None, None, None, None, None)]
            elif "standard_conforming_strings" in stmt:
                self._rows = [("on",)]
                self.description = [("standard_conforming_strings", None, None, None, None, None, None)]
            elif "transaction isolation level" in stmt.lower():
                self._rows = [("read committed",)]
                self.description = [("transaction_isolation", None, None, None, None, None, None)]
            else:
                self._rows = [(1,)]
                self.description = [("col", None, None, None, None, None, None)]

        def fetchone(self):
            return self._rows.pop(0) if self._rows else None

        def fetchall(self):
            rows, self._rows = self._rows, []
            return rows

        def close(self):
            pass

    class FakeConnection:
        def __init__(self):
            self.autocommit = False
            self.closed = False
            self.info = SimpleNamespace(
                transaction_status=0,
                encoding="utf-8",
                server_version=170000,
                parameter_status=lambda _k: "on",
            )
            self.adapters = SimpleNamespace()

        def add_notice_handler(self, _handler):
            pass

        def cursor(self):
            return FakeCursor()

        def rollback(self):
            pass

        def commit(self):
            pass

        def close(self):
            self.closed = True

    def fake_connect(*_args, **_kwargs):
        connect_calls.append(1)
        return FakeConnection()

    monkeypatch.setattr(psycopg, "connect", fake_connect)
    monkeypatch.setattr(psycopg.types.TypeInfo, "fetch", classmethod(lambda cls, conn, name: None))
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)

    # Pooled QueuePool engine: N consecutive operations trigger only 1 physical connect and 1 _pin_search_path.
    n_ops = 5
    for _ in range(n_ops):
        with agent_store.engine().connect() as con:
            assert con.execute(text("SELECT 1")).scalar_one() == 1

    assert len(connect_calls) == 1
    assert len(search_path_calls) == 1

    # Contrast with NullPool (ADK_DB_POOL_MODE=null): N consecutive operations trigger N connects and N pins.
    connect_calls.clear()
    search_path_calls.clear()
    monkeypatch.setenv("ADK_DB_POOL_MODE", "null")
    for _ in range(n_ops):
        with agent_store.engine().connect() as con:
            assert con.execute(text("SELECT 1")).scalar_one() == 1

    assert len(connect_calls) == n_ops
    assert len(search_path_calls) == n_ops


def _count_table_checks(monkeypatch, check=None):
    """Replace the SDK's slow schema check with one that only records that it ran."""
    pytest.importorskip("google.adk")
    pytest.importorskip("asyncpg")
    from google.adk.sessions import DatabaseSessionService

    checks = []

    async def fake_check(self):
        checks.append(self)
        if check is not None:
            check()
        self._db_schema_version = "1"
        self._tables_created = True

    monkeypatch.setattr(DatabaseSessionService, "prepare_tables", fake_check)
    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db.example.supabase.co:5432/postgres")
    monkeypatch.delenv("ADK_DB_POOL_MODE", raising=False)
    return checks


async def _prepared_service():
    sessions = agent_store.service()
    try:
        await sessions.prepare_tables()
        return sessions._tables_created, sessions._db_schema_version
    finally:
        await sessions.close()


def test_session_tables_are_checked_once_per_process_and_database(monkeypatch):
    checks = _count_table_checks(monkeypatch)

    # Every reply runs on its own event loop with its own service.
    assert [asyncio.run(_prepared_service()) for _ in range(3)] == [(True, "1")] * 3
    assert len(checks) == 1

    monkeypatch.setenv("ADK_SESSION_DB_URL", "postgresql://user:pass@db2.example.supabase.co:5432/postgres")
    asyncio.run(_prepared_service())
    assert len(checks) == 2


def test_a_failed_table_check_is_not_remembered(monkeypatch):
    failures = [OSError("database unreachable")]

    def check():
        if failures:
            raise failures.pop()

    checks = _count_table_checks(monkeypatch, check)
    with pytest.raises(OSError):
        asyncio.run(_prepared_service())
    assert agent_store._PREPARED == {}

    assert asyncio.run(_prepared_service()) == (True, "1")
    assert len(checks) == 2


def test_a_reply_waits_for_the_warm_up_instead_of_checking_again(monkeypatch):
    started, finish = threading.Event(), threading.Event()

    def check():
        started.set()
        assert finish.wait(10)

    checks = _count_table_checks(monkeypatch, check)
    worker = agent_store.warm_up()
    assert worker is not None
    assert started.wait(10)

    async def reply():
        task = asyncio.create_task(_prepared_service())
        await asyncio.sleep(0.2)
        assert not task.done()
        finish.set()
        return await task

    assert asyncio.run(reply()) == (True, "1")
    worker.join(10)
    assert len(checks) == 1


def test_a_reply_checks_the_tables_itself_when_the_warm_up_failed(monkeypatch, capsys):
    failures = [OSError("postgresql://user:pass@db.example.supabase.co")]

    def check():
        if failures:
            raise failures.pop()

    checks = _count_table_checks(monkeypatch, check)
    worker = agent_store.warm_up()
    assert worker is not None
    worker.join(10)
    printed = capsys.readouterr().out
    assert "warm-up failed: OSError" in printed
    assert "pass" not in printed

    assert asyncio.run(_prepared_service()) == (True, "1")
    assert len(checks) == 2


def test_warm_up_does_nothing_without_a_postgres_database(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    assert agent_store.warm_up() is None
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "local.sqlite"))
    assert agent_store.warm_up() is None
