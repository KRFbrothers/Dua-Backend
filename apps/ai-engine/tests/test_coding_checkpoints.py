"""Pure unit tests (fake SQLAlchemy) and SQLite/Postgres integration tests for coding_checkpoints."""
import importlib.util
import os
import secrets
import sys
import time
import uuid
from pathlib import Path
from types import ModuleType, SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.agent import agent_store
from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_checkpoints

REPO = "KRFbrothers/Dua-ai"
BASE_SHA = "a" * 40
CHECKPOINT_ID = "1" * 32
BRANCH = "dua-agent/checkpoint-1"


class _FakeCol:
    def __init__(self, name: str):
        self.name = name

    def __eq__(self, other):
        return ("eq", self.name, other)

    def __le__(self, other):
        return ("le", self.name, other)

    def __gt__(self, other):
        return ("gt", self.name, other)

    def desc(self):
        return ("desc", self.name)


class _FakeStmt:
    def __init__(self, kind: str, target=None):
        self.kind = kind
        self.target = target
        self.clauses: list = []
        self.vals: dict = {}

    def select_from(self, target):
        self.target = target
        return self

    def where(self, *clauses):
        self.clauses.extend(clauses)
        return self

    def values(self, **kwargs):
        self.vals.update(kwargs)
        return self

    def order_by(self, *clauses):
        return self

    def limit(self, n):
        return self


class _FakeResult:
    def __init__(self, *, rowcount: int = 1, scalar=0, rows=None):
        self.rowcount = rowcount
        self._scalar = scalar
        self._rows = list(rows or [])

    def scalar_one(self):
        return self._scalar

    def mappings(self):
        return self

    def first(self):
        return self._rows[0] if self._rows else None

    def all(self):
        return list(self._rows)


class _FakeConnection:
    def __init__(self, dialect_name: str, execute_fn):
        self.dialect = SimpleNamespace(name=dialect_name)
        self._execute_fn = execute_fn
        self.driver_sql: list[str] = []

    def exec_driver_sql(self, sql_text: str):
        self.driver_sql.append(sql_text)

    def execute(self, stmt):
        return self._execute_fn(stmt)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class _FakeEngine:
    def __init__(self, conn: _FakeConnection):
        self.conn = conn
        self.disposed = False

    def begin(self):
        return self.conn

    def connect(self):
        return self.conn

    def dispose(self):
        self.disposed = True


def _install_fake_sqlalchemy(monkeypatch, *, dialect: str = "sqlite", execute_fn=None):
    fake_sa = ModuleType("sqlalchemy")
    fake_sa.delete = lambda target: _FakeStmt("delete", target)  # type: ignore[attr-defined]
    fake_sa.insert = lambda target: _FakeStmt("insert", target)  # type: ignore[attr-defined]
    fake_sa.select = lambda *args: _FakeStmt("select", args)  # type: ignore[attr-defined]
    fake_sa.update = lambda target: _FakeStmt("update", target)  # type: ignore[attr-defined]
    fake_sa.func = SimpleNamespace(count=lambda: "count()")  # type: ignore[attr-defined]

    cols = SimpleNamespace(
        id=_FakeCol("id"),
        owner=_FakeCol("owner"),
        repository=_FakeCol("repository"),
        base_sha=_FakeCol("base_sha"),
        revision=_FakeCol("revision"),
        updated=_FakeCol("updated"),
        expires=_FakeCol("expires"),
        payload=_FakeCol("payload"),
    )
    fake_table = SimpleNamespace(c=cols)
    conn = _FakeConnection(dialect, execute_fn or (lambda stmt: _FakeResult()))
    eng = _FakeEngine(conn)
    locked: list[tuple[str, str]] = []

    monkeypatch.setitem(sys.modules, "sqlalchemy", fake_sa)
    monkeypatch.setattr(coding_checkpoints, "_table", lambda: fake_table)
    monkeypatch.setattr(coding_checkpoints, "_engine", lambda: eng)
    monkeypatch.setattr(agent_store, "lock_owner", lambda c, owner, scope: locked.append((owner, scope)))
    return conn, eng, locked


def _fake_workspace(*, checkpoint_id=None, revision=0, staged=None, pr_target=None):
    ws = SimpleNamespace(
        github=SimpleNamespace(repo=REPO),
        base_sha=BASE_SHA,
        staged=dict(staged if staged is not None else {"src/app.py": "print('hi')\n"}),
        pr_target=pr_target,
        checkpoint_id=checkpoint_id,
        checkpoint_revision=revision,
        saved_fingerprint=None,
        fingerprint=lambda: "fp-123",
    )
    return ws


def _enable_checkpoints(monkeypatch):
    monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "1")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///:memory:")


# ---------------------------------------------------------------- Pure unit tests (run in both CI passes)


def test_enabled_and_require_owner_checks(monkeypatch):
    monkeypatch.delenv("DUA_CODING_CHECKPOINTS", raising=False)
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    assert coding_checkpoints.enabled() is False

    monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "1")
    assert coding_checkpoints.enabled() is False

    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///:memory:")
    assert coding_checkpoints.enabled() is True

    coding_checkpoints.require_owner("owner-1")

    for bad_owner in ["", None, 123, "x" * 129]:
        with pytest.raises(coding.CodingError, match="Authenticated owner required"):
            coding_checkpoints.require_owner(bad_owner)

    monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "0")
    with pytest.raises(coding.CodingError, match="not enabled"):
        coding_checkpoints.require_owner("owner-1")


def test_engine_error_and_bound_query_dialect(monkeypatch):
    monkeypatch.setattr(agent_store, "engine", lambda: (_ for _ in ()).throw(RuntimeError("bad url")))
    with pytest.raises(coding.CodingError, match="database configuration is unavailable"):
        coding_checkpoints._engine()

    pg_conn = _FakeConnection("postgresql", lambda stmt: _FakeResult())
    coding_checkpoints._bound_query(pg_conn)
    assert pg_conn.driver_sql == ["SET LOCAL statement_timeout = '5000ms'"]

    sq_conn = _FakeConnection("sqlite", lambda stmt: _FakeResult())
    coding_checkpoints._bound_query(sq_conn)
    assert sq_conn.driver_sql == []


def test_save_new_update_quota_revision_conflict_and_disposal(monkeypatch):
    _enable_checkpoints(monkeypatch)
    seen: list[_FakeStmt] = []

    def exec_insert(stmt: _FakeStmt):
        seen.append(stmt)
        if stmt.kind == "select":
            return _FakeResult(scalar=0)
        return _FakeResult(rowcount=1)

    conn, eng, locked = _install_fake_sqlalchemy(monkeypatch, dialect="postgresql", execute_fn=exec_insert)
    ws = _fake_workspace(pr_target={"number": 5, "branch": BRANCH, "head_sha": BASE_SHA})
    result = coding_checkpoints.save(ws, "owner-a")

    assert result["saved"] is True
    assert result["revision"] == 1
    assert coding_checkpoints.ID.fullmatch(result["id"])
    assert ws.checkpoint_id == result["id"]
    assert ws.checkpoint_revision == 1
    assert ws.saved_fingerprint == "fp-123"
    assert conn.driver_sql == ["SET LOCAL statement_timeout = '5000ms'"]
    assert locked == [("owner-a", "coding-workspaces")]
    assert [s.kind for s in seen] == ["delete", "select", "insert"]
    assert eng.disposed is False

    # Quota reached (20)
    _, eng_quota, _ = _install_fake_sqlalchemy(
        monkeypatch,
        execute_fn=lambda stmt: _FakeResult(scalar=coding_checkpoints.MAX_WORKSPACES) if stmt.kind == "select" else _FakeResult(),
    )
    with pytest.raises(coding.CodingError, match="quota reached"):
        coding_checkpoints.save(_fake_workspace(), "owner-a")
    assert eng_quota.disposed is False

    # Optimistic revision conflict on update (rowcount == 0)
    _, eng_conflict, _ = _install_fake_sqlalchemy(
        monkeypatch,
        execute_fn=lambda stmt: _FakeResult(rowcount=0) if stmt.kind == "update" else _FakeResult(),
    )
    with pytest.raises(coding.CodingError, match="changed elsewhere or expired"):
        coding_checkpoints.save(_fake_workspace(checkpoint_id=CHECKPOINT_ID, revision=2), "owner-a")
    assert eng_conflict.disposed is False

    # Unexpected storage exception becomes CodingError; the shared cached engine stays open
    _, eng_err, _ = _install_fake_sqlalchemy(
        monkeypatch,
        execute_fn=lambda stmt: (_ for _ in ()).throw(RuntimeError("db down")),
    )
    with pytest.raises(coding.CodingError, match="storage is unavailable"):
        coding_checkpoints.save(_fake_workspace(), "owner-a")
    assert eng_err.disposed is False


def test_save_rejects_oversized_serialized_payload(monkeypatch):
    _enable_checkpoints(monkeypatch)
    _install_fake_sqlalchemy(monkeypatch)
    # Use small patched MAX_TOTAL_CHANGE_BYTES so the test stays fast and tiny.
    monkeypatch.setattr(coding, "MAX_TOTAL_CHANGE_BYTES", 10)
    ws = _fake_workspace(staged={"src/a.py": "a" * 20_000})
    monkeypatch.setattr(coding, "validate_changes", lambda items: items)
    with pytest.raises(coding.CodingError, match="too large"):
        coding_checkpoints.save(ws, "owner-a")


def test_load_validates_id_version_base_revision_and_storage_errors(monkeypatch):
    _enable_checkpoints(monkeypatch)

    with pytest.raises(coding.CodingError, match="Invalid workspace checkpoint ID"):
        coding_checkpoints.load("owner-a", "not-32-hex", REPO)

    # Not found
    _, eng_none, _ = _install_fake_sqlalchemy(monkeypatch, execute_fn=lambda stmt: _FakeResult(rows=[]))
    with pytest.raises(coding.CodingError, match="not found or expired"):
        coding_checkpoints.load("owner-a", CHECKPOINT_ID, REPO)
    assert eng_none.disposed is False

    valid_files = [{"path": "src/a.py", "content": "x = 1\n"}]
    base_row = {
        "id": CHECKPOINT_ID,
        "revision": 3,
        "base_sha": BASE_SHA,
        "payload": {"version": 2, "files": valid_files, "pr_target": None},
    }

    # Happy path v2 and v1
    _install_fake_sqlalchemy(monkeypatch, execute_fn=lambda stmt: _FakeResult(rows=[base_row]))
    loaded = coding_checkpoints.load("owner-a", CHECKPOINT_ID, REPO)
    assert loaded == {"id": CHECKPOINT_ID, "revision": 3, "base_sha": BASE_SHA, "files": valid_files, "pr_target": None}

    v1_row = {**base_row, "payload": {"version": 1, "files": valid_files}}
    _install_fake_sqlalchemy(monkeypatch, execute_fn=lambda stmt: _FakeResult(rows=[v1_row]))
    assert coding_checkpoints.load("owner-a", CHECKPOINT_ID, REPO)["pr_target"] is None

    # Invalid versions, base_sha, revision
    bad_rows = [
        {**base_row, "payload": {"version": 3, "files": valid_files, "pr_target": None}},
        {**base_row, "payload": {"version": True, "files": valid_files}},
        {**base_row, "payload": {"version": 2, "files": valid_files}},  # missing pr_target
        {**base_row, "payload": {"version": 1, "files": valid_files, "pr_target": {"number": 1}}},
        {**base_row, "base_sha": "bad-sha"},
        {**base_row, "revision": True},
        {**base_row, "revision": 0},
    ]
    for bad in bad_rows:
        _install_fake_sqlalchemy(monkeypatch, execute_fn=lambda stmt, r=bad: _FakeResult(rows=[r]))
        with pytest.raises(coding.CodingError):
            coding_checkpoints.load("owner-a", CHECKPOINT_ID, REPO)

    # Storage exception
    _, eng_err, _ = _install_fake_sqlalchemy(
        monkeypatch, execute_fn=lambda stmt: (_ for _ in ()).throw(RuntimeError("io error"))
    )
    with pytest.raises(coding.CodingError, match="storage is unavailable"):
        coding_checkpoints.load("owner-a", CHECKPOINT_ID, REPO)
    assert eng_err.disposed is False


def test_list_owned_returns_rows_and_handles_storage_error(monkeypatch):
    _enable_checkpoints(monkeypatch)
    row = {"id": CHECKPOINT_ID, "revision": 1, "base_sha": BASE_SHA, "updated": 100.0, "expires": 200.0}
    _, eng, _ = _install_fake_sqlalchemy(monkeypatch, execute_fn=lambda stmt: _FakeResult(rows=[row]))
    assert coding_checkpoints.list_owned("owner-a", REPO) == {"checkpoints": [row]}
    assert eng.disposed is False

    _, eng_err, _ = _install_fake_sqlalchemy(
        monkeypatch, execute_fn=lambda stmt: (_ for _ in ()).throw(RuntimeError("down"))
    )
    with pytest.raises(coding.CodingError, match="storage is unavailable"):
        coding_checkpoints.list_owned("owner-a", REPO)
    assert eng_err.disposed is False


# ---------------------------------------------------------------- Real SQLite integration (when SQLAlchemy is installed)


def test_sqlite_checkpoint_roundtrip_owner_isolation_quota_and_optimistic_lock(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    db_path = tmp_path / "checkpoints.db"
    monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "1")
    monkeypatch.setenv("ADK_SESSION_DB_URL", f"sqlite:///{db_path}")
    agent_store.initialize()

    pr_target = {"number": 12, "branch": BRANCH, "head_sha": BASE_SHA}
    ws = _fake_workspace(staged={"src/a.py": "v1\n"}, pr_target=pr_target)
    saved = coding_checkpoints.save(ws, "owner-a")
    assert saved["revision"] == 1

    # Load succeeds for owner-a + matching repo, fails for other owner or repo
    loaded = coding_checkpoints.load("owner-a", saved["id"], REPO)
    assert loaded["files"] == [{"path": "src/a.py", "content": "v1\n"}]
    assert loaded["pr_target"] == pr_target

    with pytest.raises(coding.CodingError, match="not found or expired"):
        coding_checkpoints.load("owner-b", saved["id"], REPO)
    with pytest.raises(coding.CodingError, match="not found or expired"):
        coding_checkpoints.load("owner-a", saved["id"], "KRFbrothers/Other")

    # Update increments revision; stale revision fails optimistic lock
    ws.staged["src/a.py"] = "v2\n"
    updated = coding_checkpoints.save(ws, "owner-a")
    assert updated["revision"] == 2

    stale_ws = _fake_workspace(checkpoint_id=saved["id"], revision=1, staged={"src/a.py": "stale\n"})
    with pytest.raises(coding.CodingError, match="changed elsewhere or expired"):
        coding_checkpoints.save(stale_ws, "owner-a")

    # list_owned returns only owner-a's checkpoints for this repo
    listed = coding_checkpoints.list_owned("owner-a", REPO)["checkpoints"]
    assert len(listed) == 1 and listed[0]["id"] == saved["id"] and listed[0]["revision"] == 2
    assert coding_checkpoints.list_owned("owner-b", REPO)["checkpoints"] == []

    # Quota: fill up to MAX_WORKSPACES (20), then 21st fails
    for i in range(coding_checkpoints.MAX_WORKSPACES - 1):
        coding_checkpoints.save(_fake_workspace(staged={f"src/f{i}.py": f"x={i}\n"}), "owner-a")
    with pytest.raises(coding.CodingError, match="quota reached"):
        coding_checkpoints.save(_fake_workspace(staged={"src/extra.py": "x=99\n"}), "owner-a")

    # Advancing time past TTL reaps expired rows and frees quota
    future = time.time() + coding_checkpoints.TTL_SECONDS + 10
    monkeypatch.setattr(coding_checkpoints.time, "time", lambda: future)
    reaped_save = coding_checkpoints.save(_fake_workspace(staged={"src/fresh.py": "ok\n"}), "owner-a")
    assert reaped_save["revision"] == 1


def test_disposable_postgres_checkpoint_roundtrip(monkeypatch):
    source = os.environ.get("ADK_TEST_POSTGRES_URL")
    if not source or importlib.util.find_spec("psycopg") is None or importlib.util.find_spec("sqlalchemy") is None:
        pytest.skip("Disposable local PostgreSQL or drivers not configured")
    import psycopg
    from psycopg import sql
    from sqlalchemy.engine import make_url

    admin = make_url(source)
    assert admin.host in ("localhost", "127.0.0.1", "::1")
    name = "dua_ckpt_" + uuid.uuid4().hex[:12]
    role = "dua_ckpt_role_" + uuid.uuid4().hex[:12]
    password = secrets.token_hex(24)
    admin_url = admin.set(drivername="postgresql").render_as_string(hide_password=False)
    with psycopg.connect(admin_url, autocommit=True) as con:
        con.execute(sql.SQL("CREATE ROLE {} LOGIN PASSWORD {}").format(sql.Identifier(role), sql.Literal(password)))
        con.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    try:
        target = admin.set(drivername="postgresql", database=name).render_as_string(hide_password=False)
        with psycopg.connect(target, autocommit=True) as con:
            con.execute(sql.SQL("CREATE SCHEMA dua_adk AUTHORIZATION {}").format(sql.Identifier(role)))
            con.execute("REVOKE ALL ON SCHEMA dua_adk FROM PUBLIC")
        runtime = admin.set(drivername="postgresql", database=name, username=role, password=password)
        monkeypatch.setenv("ADK_SESSION_DB_URL", runtime.render_as_string(hide_password=False))
        monkeypatch.setenv("ADK_DB_LOCAL", "1")
        monkeypatch.setenv("DUA_CODING_CHECKPOINTS", "1")
        agent_store.initialize()

        ws = _fake_workspace(staged={"src/pg.py": "ok = True\n"})
        saved = coding_checkpoints.save(ws, "pg-owner")
        loaded = coding_checkpoints.load("pg-owner", saved["id"], REPO)
        assert loaded["files"] == [{"path": "src/pg.py", "content": "ok = True\n"}]
    finally:
        with psycopg.connect(admin_url, autocommit=True) as con:
            con.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))
            con.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
