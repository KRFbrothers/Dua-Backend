"""Regression tests for lease I/O offloading, per-server MCP locks, and resumed session reuse."""
import asyncio
import json
import os
import sys
import threading
import time
from types import ModuleType, SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dua_engine.agent import agent_adk, agent_mcp, agent_store, agent_tools


def _stub_adk_runtime_modules(monkeypatch):
    """Provide lightweight google.adk.apps and telemetry stubs when google-adk is not installed."""
    fake_apps = ModuleType("google.adk.apps")
    fake_apps.App = lambda **kw: SimpleNamespace(**kw)  # type: ignore[attr-defined]
    fake_apps.ResumabilityConfig = lambda **kw: SimpleNamespace(**kw)  # type: ignore[attr-defined]
    fake_tel = ModuleType("google.adk.telemetry.context")
    fake_tel.ContentCapturingMode = SimpleNamespace(NO_CONTENT="NO_CONTENT")  # type: ignore[attr-defined]
    fake_tel.TelemetryConfig = lambda **kw: SimpleNamespace(**kw)  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "google", sys.modules.get("google") or ModuleType("google"))
    monkeypatch.setitem(sys.modules, "google.adk", sys.modules.get("google.adk") or ModuleType("google.adk"))
    monkeypatch.setitem(sys.modules, "google.adk.apps", fake_apps)
    monkeypatch.setitem(
        sys.modules,
        "google.adk.telemetry",
        sys.modules.get("google.adk.telemetry") or ModuleType("google.adk.telemetry"),
    )
    monkeypatch.setitem(sys.modules, "google.adk.telemetry.context", fake_tel)


def _fake_durable_adk(order):
    class FakeDB:
        async def create_session(self, **kw):
            return SimpleNamespace(id=kw.get("session_id", "s1"), events=[])

        async def get_session(self, **kw):
            return SimpleNamespace(
                id=kw.get("session_id", "s1"),
                events=[SimpleNamespace(invocation_id="inv-1")],
            )

        async def close(self):
            order.append("database.close")

    class FakeStream:
        def __init__(self):
            self._yielded = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self._yielded:
                raise StopAsyncIteration
            self._yielded = True
            return SimpleNamespace(
                author="merger",
                content=SimpleNamespace(parts=[SimpleNamespace(text="ok", thought=False)]),
            )

        async def aclose(self):
            order.append("stream.aclose")

    class FakeRunner:
        def __init__(self, app=None, session_service=None):
            self.session_service = session_service

        def run_async(self, **kw):
            return FakeStream()

        async def close(self):
            order.append("runner.close")

    adk = SimpleNamespace(
        Runner=FakeRunner,
        RunConfig=lambda **kw: SimpleNamespace(**kw),
        types=SimpleNamespace(Content=lambda **kw: SimpleNamespace(**kw), Part=lambda **kw: SimpleNamespace(**kw)),
    )
    return adk, FakeDB()


def test_run_agent_offloads_lease_acquire_and_release_to_worker_thread(monkeypatch):
    _stub_adk_runtime_modules(monkeypatch)
    order: list[str] = []
    adk, db = _fake_durable_adk(order)
    threads: dict[str, int] = {}
    lease_args: list[tuple] = []

    def acquire(owner, task_id, seconds=960):
        threads["acquire"] = threading.get_ident()
        lease_args.append(("acquire", owner, task_id, seconds))
        order.append("lease.acquire")
        return "holder-123"

    def release(owner, task_id, holder):
        threads["release"] = threading.get_ident()
        lease_args.append(("release", owner, task_id, holder))
        order.append("lease.release")

    monkeypatch.setattr(agent_store, "service", lambda: db)
    monkeypatch.setattr(agent_store, "acquire", acquire)
    monkeypatch.setattr(agent_store, "release", release)

    loop_thread = threading.get_ident()
    options = {"owner": "owner-1", "id": "task-1", "state": {"dua_schema": 1}, "resume": False}
    events = agent_adk.run_agent(adk, "agent", "hello", 2, session_options=options)

    assert len(events) == 1
    assert threads["acquire"] != loop_thread
    assert threads["release"] != loop_thread
    assert lease_args == [
        ("acquire", "owner-1", "task-1", agent_adk.TOTAL_SECONDS + 600),
        ("release", "owner-1", "task-1", "holder-123"),
    ]
    assert order == ["lease.acquire", "stream.aclose", "runner.close", "database.close", "lease.release"]


def test_run_agent_preserves_task_busy_and_skips_release(monkeypatch):
    _stub_adk_runtime_modules(monkeypatch)
    order: list[str] = []
    adk, db = _fake_durable_adk(order)
    released = []

    def busy_acquire(owner, task_id, seconds=960):
        raise agent_store.TaskBusy("already running")

    monkeypatch.setattr(agent_store, "service", lambda: db)
    monkeypatch.setattr(agent_store, "acquire", busy_acquire)
    monkeypatch.setattr(agent_store, "release", lambda *a: released.append(a))

    options = {"owner": "owner-1", "id": "task-busy", "state": {}, "resume": False}
    with pytest.raises(agent_store.TaskBusy, match="already running"):
        agent_adk.run_agent(adk, "agent", "hello", 2, session_options=options)
    assert released == []
    assert order == ["runner.close", "database.close"]


def test_delayed_lease_acquire_does_not_block_cancellation_polling(monkeypatch):
    _stub_adk_runtime_modules(monkeypatch)
    order: list[str] = []
    adk, db = _fake_durable_adk(order)
    release_acquire = threading.Event()
    acquire_started = threading.Event()
    acquire_finished = threading.Event()

    def slow_acquire(owner, task_id, seconds=960):
        acquire_started.set()
        release_acquire.wait(timeout=2.0)
        acquire_finished.set()
        return "late-holder"

    monkeypatch.setattr(agent_store, "service", lambda: db)
    monkeypatch.setattr(agent_store, "acquire", slow_acquire)
    monkeypatch.setattr(agent_store, "release", lambda *a: None)
    monkeypatch.setattr(agent_tools, "CANCEL_POLL_SECONDS", 0.02)

    cancel_flag = threading.Event()

    def trigger_cancel():
        assert acquire_started.wait(timeout=1.0)
        time.sleep(0.02)
        cancel_flag.set()

    async def run_and_measure():
        started = time.monotonic()
        try:
            with pytest.raises(agent_tools.Cancelled):
                await agent_adk.run_agent_async(
                    adk,
                    "agent",
                    "hello",
                    2,
                    cancelled=cancel_flag.is_set,
                    session_options={"owner": "owner-1", "id": "task-slow", "state": {}, "resume": False},
                )
            elapsed = time.monotonic() - started
            still_blocked = not acquire_finished.is_set()
            return elapsed, still_blocked
        finally:
            release_acquire.set()

    worker = threading.Thread(target=trigger_cancel)
    worker.start()
    try:
        elapsed, still_blocked = asyncio.run(run_and_measure())
    finally:
        release_acquire.set()
        worker.join(timeout=2.0)

    # invoke() must cancel promptly (~CANCEL_POLL_SECONDS) while acquire is still blocked on the worker thread.
    assert still_blocked is True
    assert elapsed < 0.3


def test_mcp_pool_stalled_close_on_server_a_does_not_block_server_b(monkeypatch):
    fake_mcp_mod = ModuleType("google.adk.tools.mcp_tool")
    close_started = threading.Event()
    unblock_close = threading.Event()
    created: list[str | None] = []

    class FakeToolset:
        def __init__(self, connection_params=None, tool_filter=None, errlog=None):
            self.server = connection_params
            created.append(connection_params)

        async def close(self):
            if self.server == "server-a":
                close_started.set()
                await asyncio.to_thread(unblock_close.wait, 2.0)

    fake_mcp_mod.McpToolset = FakeToolset  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "google", sys.modules.get("google") or ModuleType("google"))
    monkeypatch.setitem(sys.modules, "google.adk", sys.modules.get("google.adk") or ModuleType("google.adk"))
    monkeypatch.setitem(
        sys.modules,
        "google.adk.tools",
        sys.modules.get("google.adk.tools") or ModuleType("google.adk.tools"),
    )
    monkeypatch.setitem(sys.modules, "google.adk.tools.mcp_tool", fake_mcp_mod)
    monkeypatch.setattr(agent_mcp, "connection_params", lambda cfg, timeout: cfg["name"])

    now = [0.0]
    pool = agent_mcp.McpPool(idle=10, max_age=20, clock=lambda: now[0], close_timeout=2.0)
    cfg_a = {"name": "server-a", "allow": ["echo"]}
    cfg_b = {"name": "server-b", "allow": ["ping"]}
    try:
        loop = pool._ensure_loop()
        key_a = agent_mcp._config_key(cfg_a)
        key_b = agent_mcp._config_key(cfg_b)

        async def scenario():
            s_a1 = await pool._acquire(key_a, cfg_a, 5)
            s_a1.busy -= 1
            now[0] = 15.0  # expire server-a

            # Evicts s_a1 in background and immediately returns fresh s_a2
            s_a2 = await pool._acquire(key_a, cfg_a, 5)
            s_a2.busy -= 1
            await asyncio.sleep(0.01)  # let background close task start

            t0 = time.monotonic()
            s_b = await pool._acquire(key_b, cfg_b, 5)
            elapsed_b = time.monotonic() - t0
            s_b.busy -= 1
            return s_a1, s_a2, s_b, elapsed_b

        s_a1, s_a2, s_b, elapsed_b = asyncio.run_coroutine_threadsafe(scenario(), loop).result(timeout=5)
        assert close_started.wait(timeout=1.0)
        assert s_a1 is not s_a2
        assert s_b.toolset.server == "server-b"
        assert elapsed_b < 0.2
        assert created == ["server-a", "server-a", "server-b"]
    finally:
        unblock_close.set()
        pool.close_all()


def test_mcp_pool_bounds_hanging_background_close_and_logs_only_type(monkeypatch, capsys):
    fake_mcp_mod = ModuleType("google.adk.tools.mcp_tool")

    class HangingToolset:
        def __init__(self, connection_params=None, tool_filter=None, errlog=None):
            self.secret = "super-secret-token-never-logged"

        async def close(self):
            await asyncio.sleep(10.0)

    fake_mcp_mod.McpToolset = HangingToolset  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "google", sys.modules.get("google") or ModuleType("google"))
    monkeypatch.setitem(sys.modules, "google.adk", sys.modules.get("google.adk") or ModuleType("google.adk"))
    monkeypatch.setitem(
        sys.modules,
        "google.adk.tools",
        sys.modules.get("google.adk.tools") or ModuleType("google.adk.tools"),
    )
    monkeypatch.setitem(sys.modules, "google.adk.tools.mcp_tool", fake_mcp_mod)
    monkeypatch.setattr(agent_mcp, "connection_params", lambda cfg, timeout: cfg["name"])

    now = [0.0]
    pool = agent_mcp.McpPool(idle=5, max_age=10, clock=lambda: now[0], close_timeout=0.05)
    cfg_a = {"name": "server-a", "allow": ["echo"]}
    try:
        loop = pool._ensure_loop()
        key_a = agent_mcp._config_key(cfg_a)

        async def expire_once():
            s1 = await pool._acquire(key_a, cfg_a, 5)
            s1.busy -= 1
            now[0] = 6.0
            s2 = await pool._acquire(key_a, cfg_a, 5)
            s2.busy -= 1
            await asyncio.sleep(0.15)  # allow bounded close task to time out

        asyncio.run_coroutine_threadsafe(expire_once(), loop).result(timeout=5)
    finally:
        pool.close_all()

    err = capsys.readouterr().err
    assert "[dua-agent] mcp session close failed (TimeoutError)" in err
    assert "super-secret-token-never-logged" not in err


def test_resume_run_calls_get_task_once_and_limits_event_loops(monkeypatch):
    from test_agent_adk import PLAN, cfg, fake_adk

    import app as engine

    monkeypatch.setenv("AGENT_ENGINE", "adk")
    monkeypatch.delenv("ADK_EMBEDDING_MODEL", raising=False)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)
    monkeypatch.setattr(engine, "verify_owner", lambda _: "verified-owner")
    monkeypatch.setattr(engine, "get_model", lambda *a: object())
    monkeypatch.setattr(engine, "get_agent_model", lambda *a: object())
    monkeypatch.setattr(engine, "make_part", lambda **kw: SimpleNamespace(**kw))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: SimpleNamespace(role=role, parts=parts))
    monkeypatch.setattr(engine, "adk_config", lambda name, tokens, json_out=False, **kw: cfg(name, tokens, json_out))
    monkeypatch.setattr(agent_store, "database_url", lambda: "configured-server-storage")
    monkeypatch.setattr(agent_store, "approvals", lambda: None)

    saved_session = SimpleNamespace(
        state={
            "dua_schema": 1,
            "dua_plan": [
                {"kind": "research", "title": "Research", "task": "Find facts"},
            ],
            "dua_request": {"messages": [{"role": "user", "text": "Resume my research"}]},
        },
        events=[],
    )
    get_task_calls = []

    async def get_task(owner, task_id):
        get_task_calls.append((owner, task_id))
        return saved_session

    monkeypatch.setattr(agent_store, "get_task", get_task)

    adk, _ = fake_adk(json.dumps(PLAN), {"research": ["found"], "code": ["c"]})
    monkeypatch.setattr(agent_adk, "load_adk", lambda: adk)

    # Intercept run_agent_async so we don't need real SQLAlchemy/ADK Runner while still running the full pipeline.
    from dua_engine.agent import adk_runtime

    async def fake_run_agent_async(adk_arg, agent, message, max_calls, **kwargs):
        assert kwargs["session_options"]["resume"] is True
        return [SimpleNamespace(author="merger", content=SimpleNamespace(parts=[SimpleNamespace(text="Resumed OK")]))]

    monkeypatch.setattr(adk_runtime, "run_agent_async", fake_run_agent_async)

    loop_runs = 0
    real_asyncio_run = asyncio.run

    def counting_run(coro, *args, **kwargs):
        nonlocal loop_runs
        loop_runs += 1
        return real_asyncio_run(coro, *args, **kwargs)

    monkeypatch.setattr(asyncio, "run", counting_run)

    run_id = "a91d5d9b-99d1-409b-b38b-86a09b9c5276"
    response = engine.app.test_client().post(
        "/api/chat",
        json={"resumeRun": run_id},
        headers={"Authorization": "Bearer synthetic"},
    )
    assert response.status_code == 200
    assert b"Resumed OK" in response.data
    assert get_task_calls == [("verified-owner", run_id)]
    assert loop_runs <= 2


def test_restore_resumed_task_falls_back_to_get_task_when_not_preloaded(monkeypatch):
    from dua_engine.agent import adk_runtime

    calls = []

    async def get_task(owner, run_id):
        calls.append((owner, run_id))
        return SimpleNamespace(state={"dua_schema": 1, "dua_plan": [], "dua_answer": "Done earlier"}, events=[])

    monkeypatch.setattr(agent_store, "get_task", get_task)
    shared = agent_tools.AgentRun({})
    saved, answer = asyncio.run(
        adk_runtime._restore_resumed_task({"owner_id": "owner-1", "adk_run_id": "run-1"}, shared)
    )
    assert answer == "Done earlier"
    assert saved is not None
    assert calls == [("owner-1", "run-1")]


def test_pipeline_runs_planner_and_workflow_on_single_event_loop(monkeypatch):
    from test_agent_adk import PLAN, cfg, fake_adk, make_env

    from dua_engine.agent import adk_runtime

    adk, _ = fake_adk(json.dumps(PLAN), {"research": ["r"], "code": ["c"]})
    seen_loops: list[int] = []
    real_async = adk_runtime.run_agent_async

    async def recording_run_agent_async(*args, **kwargs):
        seen_loops.append(id(asyncio.get_running_loop()))
        return await real_async(*args, **kwargs)

    monkeypatch.setattr(adk_runtime, "run_agent_async", recording_run_agent_async)
    monkeypatch.delenv("ADK_SESSION_DB_URL", raising=False)

    env = make_env([])
    env["github"] = SimpleNamespace(issues_enabled=lambda: False)
    result = agent_adk.run(env, "Compare docs and repo code in detail", "flash", "agent", cfg, adk=adk, log=lambda m: None)
    assert result is not None
    assert len(seen_loops) == 2  # planner + workflow
    assert len(set(seen_loops)) == 1  # both ran on the exact same event loop
