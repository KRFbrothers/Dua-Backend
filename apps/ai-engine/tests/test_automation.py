"""Device boundary tests: fake displays/PTYs, no device control, Docker or provider calls."""
import asyncio
import base64
import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import dua_engine.automation.agent_automation as automation
from dua_engine.agent import agent_safety, agent_tools
from dua_engine.automation import automation_terminal
from dua_engine.automation.automation_companion import Companion, create_app
from dua_engine.automation.automation_drivers import Android, Browser, point, public_url
from dua_engine.automation.automation_terminal import MAX_SESSIONS, Session, Terminals, cleanup_orphans

OWNER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
TOKEN = "x" * 40
JPEG = base64.b64encode(b"\xff\xd8pixels\xff\xd9").decode()


@pytest.fixture
def configured(monkeypatch):
    monkeypatch.setenv("DUA_AUTOMATION_URL", "https://companion.example.com")
    monkeypatch.setenv("DUA_AUTOMATION_TOKEN", TOKEN)


class Driver:
    def __init__(self):
        self.version, self.actions = 1, []

    def observe(self):
        return {"screenshot": JPEG, "width": 1280, "height": 720, "text": "page " + str(self.version)}

    def act(self, args, view):
        point(args, view["width"], view["height"])
        self.actions.append(dict(args))

    def close(self):
        pass


@pytest.fixture
def companion():
    now, driver = [0], Driver()
    control = Companion({"owner": OWNER, "targets": {"desktop": {"kind": "desktop"}}},
                        driver_factory=lambda _: driver, clock=lambda: now[0])
    yield control, driver, now
    control.close()


def invoke(control, tool, args=None, owner=OWNER, request_id=None):
    body = {"owner": owner, "tool": tool, "args": args or {}}
    if request_id:
        body["request_id"] = request_id
    return control.handle(body)


def test_tools_hidden_without_config(monkeypatch):
    monkeypatch.delenv("DUA_AUTOMATION_URL", raising=False)
    monkeypatch.delenv("DUA_AUTOMATION_TOKEN", raising=False)
    assert not automation.status()["configured"]
    assert not set(automation.NAMES) & {t["name"] for t in agent_tools.declarations(False)}


def test_configured_tools_and_adk_wrappers(configured):
    assert set(automation.NAMES) <= {t["name"] for t in agent_tools.declarations(False)}
    from dua_engine.agent import agent_adk
    async def call(name, args):
        return {"name": name, "args": args}
    tools = {f.__name__: f for f in agent_adk.make_tools(("current_time",), call)}
    assert set(automation.NAMES) <= tools.keys()
    assert asyncio.run(tools["observe_device"]("desktop"))["args"] == {"target": "desktop"}


@pytest.mark.parametrize("url", ["http://example.com", "https://u:p@example.com", "https://example.com/path", "https://example.com:444", "https://example.com?token=a"])
def test_invalid_origin_hides_tools(configured, monkeypatch, url):
    monkeypatch.setenv("DUA_AUTOMATION_URL", url)
    assert not automation.status()["configured"]


def test_owner_cannot_be_selected_in_tool_args():
    with pytest.raises(ValueError):
        automation.validate("observe_device", {"target": "desktop", "owner": OTHER})
    with pytest.raises(ValueError):
        automation.owner(None)


def test_reads_owner_isolated(companion):
    control, driver, _ = companion
    with pytest.raises(ValueError):
        invoke(control, "observe_device", {"target": "desktop"}, owner=OTHER)
    assert driver.actions == []


def test_action_requires_approval_and_single_use_view(companion):
    control, driver, _ = companion
    view = invoke(control, "observe_device", {"target": "desktop"})
    args = {"target": "desktop", "view_id": view["view_id"], "action": "click", "x": 10, "y": 20}
    with pytest.raises(ValueError):
        invoke(control, "control_device", args)
    assert not driver.actions
    assert invoke(control, "control_device", args, request_id="approval_123456789")["completed"]
    for rid in ("approval_123456789", "new_approval_123456789"):
        with pytest.raises(ValueError):
            invoke(control, "control_device", args, request_id=rid)
    assert len(driver.actions) == 1


@pytest.mark.parametrize("change", ["time", "screen"])
def test_stale_approval_never_clicks(companion, change):
    control, driver, now = companion
    view = invoke(control, "observe_device", {"target": "desktop"})
    if change == "time":
        now[0] += 121
    else:
        driver.version += 1
    with pytest.raises(ValueError):
        invoke(control, "control_device", {"target": "desktop", "view_id": view["view_id"],
                                          "action": "click", "x": 1, "y": 1}, request_id="approval_123456789")
    assert driver.actions == []


def test_companion_http_auth_no_private_errors(companion):
    control, _, _ = companion
    app = create_app({}, TOKEN, companion=control)
    client = app.test_client()
    body = {"owner": OWNER, "tool": "automation_targets", "args": {}}
    assert client.post("/v1/tool", json=body).status_code == 401
    response = client.post("/v1/tool", json=body, headers={"Authorization": "Bearer " + TOKEN})
    assert response.status_code == 200 and response.json is not None and response.json["targets"][0]["id"] == "desktop"
    assert response.headers["Cache-Control"] == "no-store"
    body["owner"] = OTHER
    response = client.post("/v1/tool", json=body, headers={"Authorization": "Bearer " + TOKEN})
    assert response.json is not None and "error" in response.json and OTHER not in response.get_data(as_text=True)


def test_pending_action_does_not_control_device(configured, monkeypatch):
    call = Mock(return_value={"completed": True})
    monkeypatch.setattr(automation, "call", call)
    store = agent_safety.PendingStore()
    run = agent_tools.AgentRun({"owner_id": OWNER, "approvals": store, "enqueue": lambda *a: True})
    result = run.request_approval("control_device", {"target": "desktop", "view_id": "fresh_view_123", "action": "click", "x": 1, "y": 2})
    assert result["status"] == "waiting_for_user_approval" and not call.called
    assert "error" in run.run_tool("control_device", {}) and not call.called
    with pytest.raises(agent_safety.ApprovalError):
        store.take(run.pending[0]["id"], OTHER)
    action = store.take(run.pending[0]["id"], OWNER)
    assert agent_safety.execute(action, {})[0]
    assert call.call_args.args[2] == OWNER
    with pytest.raises(agent_safety.ApprovalError):
        store.take(action["id"], OWNER)


def test_configuration_change_invalidates_approval(configured, monkeypatch):
    args = agent_safety.prepare("open_terminal", {"profile": "python"})
    monkeypatch.setenv("DUA_AUTOMATION_URL", "https://other.example.com")
    call = Mock()
    monkeypatch.setattr(automation, "call", call)
    ok, message = agent_safety.execute({"tool": "open_terminal", "args": args, "owner": OWNER, "id": "approval_123456789"}, {})
    assert not ok and "changed" in message and not call.called


def test_approval_preview_preserves_newlines_and_complete_input(configured):
    text = "print('hello')\n" + "a" * 2000
    args = agent_safety.prepare("write_terminal", {"session_id": "session123", "text": text})
    _title, details = agent_safety.describe("write_terminal", args)
    assert len(details) <= 12
    shown = "".join(line.split(": ", 1)[1] for line in details if line.startswith("text"))
    import json
    assert json.loads(shown) == text
    assert "\\n" in shown


def test_screenshot_not_in_tool_text_or_evidence(monkeypatch):
    monkeypatch.setattr(automation, "call", lambda *a, **k: {"screenshot": JPEG, "view_id": "v123", "width": 1280, "height": 720})
    run = agent_tools.AgentRun({"owner_id": OWNER})
    result = run.run_tool("observe_device", {"target": "desktop"})
    assert "screenshot" not in result and run.device_images
    assert JPEG not in str(result)


def test_observe_budget(monkeypatch):
    calls = Mock(return_value={"text": "screen unavailable"})
    monkeypatch.setattr(automation, "call", calls)
    run = agent_tools.AgentRun({"owner_id": OWNER})
    for _ in range(7):
        result = run.run_tool("observe_device", {"target": "desktop"})
    assert calls.call_count == 6 and "error" in result


def test_browser_rejects_local_and_nonallowed_destinations(monkeypatch):
    import socket
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("127.0.0.1", 443))])
    for url in ("file:///etc/passwd", "http://example.com", "https://other.com", "https://example.com"):
        with pytest.raises(ValueError):
            public_url(url, {"example.com"})


@pytest.mark.parametrize("address", [
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "10.0.0.5",
    "169.254.169.254",
    "224.0.0.1",
    "240.0.0.1",
    "fe80::1",
])
def test_browser_public_url_rejects_non_public_and_ipv4_mapped_addresses(monkeypatch, address):
    import socket
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(family, 1, 6, "", (address, 443))])
    with pytest.raises(ValueError):
        public_url("https://example.com/page", {"example.com"})


def test_browser_init_fails_before_launch_on_non_public_domain(monkeypatch):
    import socket
    monkeypatch.setattr(socket, "getaddrinfo", lambda *a, **k: [(socket.AF_INET6, 1, 6, "", ("::ffff:127.0.0.1", 443))])
    launched = False

    def fake_sync_playwright():
        nonlocal launched
        launched = True
        raise AssertionError("Playwright must not start when domain pinning fails")

    fake_sync_api = SimpleNamespace(sync_playwright=fake_sync_playwright)
    monkeypatch.setitem(sys.modules, "playwright", SimpleNamespace(sync_api=fake_sync_api))
    monkeypatch.setitem(sys.modules, "playwright.sync_api", fake_sync_api)

    with pytest.raises(ValueError, match="public addresses"):
        Browser({"domains": ["example.com"]})
    assert not launched


def test_browser_init_pins_domains_with_host_resolver_rules_and_keeps_route_guard(monkeypatch):
    import socket

    dns_map = {
        "alpha.example": [(socket.AF_INET, 1, 6, "", ("93.184.216.34", 443))],
        "ipv6.example": [(socket.AF_INET6, 1, 6, "", ("2606:2800:220:1:248:1893:25c8:1946", 443))],
    }
    monkeypatch.setattr(socket, "getaddrinfo", lambda host, *a, **k: dns_map[host])

    page = SimpleNamespace(set_default_timeout=Mock(), on=Mock())
    context = SimpleNamespace(route=Mock(), route_web_socket=Mock(), new_page=Mock(return_value=page), on=Mock())
    browser = SimpleNamespace(new_context=Mock(return_value=context), close=Mock())
    chromium = SimpleNamespace(launch=Mock(return_value=browser))
    pw = SimpleNamespace(chromium=chromium, stop=Mock())
    fake_sync_api = SimpleNamespace(sync_playwright=lambda: SimpleNamespace(start=lambda: pw))
    monkeypatch.setitem(sys.modules, "playwright", SimpleNamespace(sync_api=fake_sync_api))
    monkeypatch.setitem(sys.modules, "playwright.sync_api", fake_sync_api)

    driver = Browser({"domains": ["Alpha.Example.", "ipv6.example"]})
    assert driver.domains == {"alpha.example", "ipv6.example"}
    assert driver.pinned_ips == {
        "alpha.example": "93.184.216.34",
        "ipv6.example": "2606:2800:220:1:248:1893:25c8:1946",
    }
    launch_kwargs = chromium.launch.call_args.kwargs
    assert launch_kwargs["chromium_sandbox"] is True
    assert launch_kwargs["args"] == [
        "--host-resolver-rules=MAP alpha.example 93.184.216.34, MAP ipv6.example [2606:2800:220:1:248:1893:25c8:1946], MAP * ~NOTFOUND"
    ]
    context.route.assert_called_once_with("**/*", driver.route)


def test_android_does_not_accept_shell_injection():
    android = Android.__new__(Android)
    android.device = Mock()
    for value in ("hello; id", "$(id)", "hello\nwhoami", "a' b"):
        with pytest.raises(ValueError):
            android.act({"action": "type", "value": value}, {"width": 100, "height": 100})
    assert not android.device.shell.called


def test_terminal_owner_and_expiry():
    session = SimpleNamespace(id="s1", owner=OWNER, expired=lambda: False, closed=False)
    terminals = Terminals({"python": "unused"}, factory=lambda *a: session)
    opened = terminals.open(OWNER, "python")
    assert terminals.get(OWNER, opened["session_id"]) is session
    with pytest.raises(ValueError):
        terminals.get(OTHER, "s1")
    session.expired = lambda: True
    session.close = Mock()
    with pytest.raises(ValueError):
        terminals.get(OWNER, "s1")
    assert session.close.called


@pytest.fixture
def terminal_registry():
    counter = 0

    def factory(owner, profile, image):
        nonlocal counter
        counter += 1
        session = SimpleNamespace(id=f"session-{counter}", owner=owner, profile=profile,
                                  closed=False, expired=lambda: False)
        session.close = lambda: setattr(session, "closed", True)
        return session

    return Terminals({"python": "unused"}, factory=factory)


def test_closed_terminals_release_capacity_with_bounded_output_history(terminal_registry):
    terminals = terminal_registry
    first_id = None
    for _ in range(MAX_SESSIONS * 3):
        result = terminals.open(OWNER, "python")
        first_id = first_id or result["session_id"]
        session = terminals.get(OWNER, result["session_id"])
        session.close()
        assert terminals.get(OWNER, session.id) is session, "closed output remains readable until eviction"
        assert len(terminals.sessions) <= MAX_SESSIONS
    with pytest.raises(ValueError, match="not found"):
        terminals.get(OWNER, first_id)


def test_owner_terminal_limit_still_counts_two_active_sessions(terminal_registry):
    terminals = terminal_registry
    first = terminals.open(OWNER, "python")
    terminals.open(OWNER, "python")
    with pytest.raises(ValueError, match="limit reached"):
        terminals.open(OWNER, "python")
    terminals.get(OWNER, first["session_id"]).close()
    assert terminals.open(OWNER, "python")["opened"]


def test_global_limit_does_not_evict_active_terminals(terminal_registry):
    terminals = terminal_registry
    opened = [terminals.open(f"owner-{i}", "python") for i in range(MAX_SESSIONS)]
    with pytest.raises(ValueError, match="limit reached"):
        terminals.open("another-owner", "python")
    for i, result in enumerate(opened):
        assert not terminals.get(f"owner-{i}", result["session_id"]).closed
    terminals.get("owner-0", opened[0]["session_id"]).close()
    assert terminals.open("another-owner", "python")["opened"]


def test_terminal_profile_requires_digest():
    with pytest.raises(ValueError):
        Session(OWNER, "python", "python:latest", spawn=Mock())


def _flag_values(args, flag):
    """Return values for a CLI flag whether passed as `--flag=val` or `--flag val`."""
    values = []
    prefix = flag + "="
    index = 0
    while index < len(args):
        item = args[index]
        if item == flag and index + 1 < len(args):
            values.append(args[index + 1])
            index += 2
            continue
        if item.startswith(prefix):
            values.append(item[len(prefix):])
        index += 1
    return values


def test_terminal_container_isolated(monkeypatch):
    monkeypatch.delenv("DUA_SANDBOX_RUNTIME", raising=False)
    monkeypatch.setenv("HOST_SECRET_SHOULD_NOT_LEAK", "top-secret")
    monkeypatch.setattr(Session, "pump", lambda s: None)
    rm_calls = []

    def fake_run(argv, **kwargs):
        rm_calls.append((list(argv), kwargs))
        return subprocess.CompletedProcess(argv, 0)

    monkeypatch.setattr(automation_terminal.subprocess, "run", fake_run)
    spawn = Mock(return_value=Mock())
    session = Session(OWNER, "python", "python@sha256:" + "a" * 64, spawn=spawn)
    args = spawn.call_args.args[1]
    spawn_env = spawn.call_args.kwargs["env"]

    assert _flag_values(args, "--host") == ["unix:///var/run/docker.sock"]
    config_dirs = _flag_values(args, "--config")
    assert len(config_dirs) == 1
    config_dir = Path(config_dirs[0])
    assert config_dir.is_dir()
    assert config_dir.stat().st_mode & 0o077 == 0
    assert json.loads((config_dir / "config.json").read_text(encoding="utf-8")) == {"auths": {}, "proxies": {}}

    assert spawn_env == {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}
    assert "HOST_SECRET_SHOULD_NOT_LEAK" not in spawn_env

    assert _flag_values(args, "--pull") == ["never"]
    assert _flag_values(args, "--network") == ["none"]
    assert _flag_values(args, "--ipc") == ["none"]
    assert _flag_values(args, "--user") == ["10001:10001"]
    assert _flag_values(args, "--cap-drop") == ["ALL"]
    assert _flag_values(args, "--security-opt") == ["no-new-privileges:true"]
    assert _flag_values(args, "--cgroupns") == ["private"]
    assert _flag_values(args, "--cpus") == ["1"]
    assert _flag_values(args, "--memory") == ["512m"]
    assert _flag_values(args, "--memory-swap") == _flag_values(args, "--memory")
    assert _flag_values(args, "--pids-limit") == ["128"]
    ulimits = set(_flag_values(args, "--ulimit"))
    assert "nofile=1024:1024" in ulimits
    assert f"fsize={128 * 1048576}:{128 * 1048576}" in ulimits
    assert "core=0:0" in ulimits
    assert _flag_values(args, "--log-driver") == ["none"]
    assert "--no-healthcheck" in args
    assert "--read-only" in args and "--init" in args
    assert _flag_values(args, "--workdir") == ["/workspace"]
    assert _flag_values(args, "--entrypoint") == ["/bin/sh"]
    assert _flag_values(args, "--runtime") == []
    assert "-v" not in args and "--mount" not in args

    tmpfs_mounts = {spec.split(":", 1)[0]: set(spec.split(":", 1)[1].split(",")) for spec in _flag_values(args, "--tmpfs")}
    assert {"rw", "noexec", "nosuid", "nodev", "uid=10001", "gid=10001"} <= tmpfs_mounts["/tmp"]
    assert {"rw", "nosuid", "nodev", "uid=10001", "gid=10001"} <= tmpfs_mounts["/workspace"]
    assert session.name.startswith("dua-auto-")

    session.close()
    assert not config_dir.exists()
    assert len(rm_calls) == 1
    rm_argv, rm_kwargs = rm_calls[0]
    assert rm_argv == ["docker", "--host=unix:///var/run/docker.sock", "--config", str(config_dir), "rm", "-f", session.name]
    assert rm_kwargs["env"] == {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}


def test_terminal_runtime_runsc_and_invalid_rejected(monkeypatch):
    monkeypatch.setattr(Session, "pump", lambda s: None)
    monkeypatch.setattr(automation_terminal.subprocess, "run", Mock())
    monkeypatch.setenv("DUA_SANDBOX_RUNTIME", "runsc")
    spawn = Mock(return_value=Mock())
    session = Session(OWNER, "python", "python@sha256:" + "a" * 64, spawn=spawn)
    try:
        args = spawn.call_args.args[1]
        assert _flag_values(args, "--runtime") == ["runsc"]
    finally:
        session.close()

    monkeypatch.setenv("DUA_SANDBOX_RUNTIME", "runc")
    spawn_invalid = Mock()
    with pytest.raises(ValueError, match="DUA_SANDBOX_RUNTIME"):
        Session(OWNER, "python", "python@sha256:" + "a" * 64, spawn=spawn_invalid)
    assert not spawn_invalid.called


def test_terminal_cleans_temp_config_on_startup_failure(monkeypatch):
    monkeypatch.delenv("DUA_SANDBOX_RUNTIME", raising=False)
    monkeypatch.setattr(automation_terminal.subprocess, "run", Mock())

    # 1) expect_exact fails -> Session.close removes temp config dir
    proc = Mock()
    proc.expect_exact.side_effect = RuntimeError("prompt timeout")
    spawn = Mock(return_value=proc)
    with pytest.raises(ValueError, match="Terminal could not start"):
        Session(OWNER, "python", "python@sha256:" + "a" * 64, spawn=spawn)
    config_dir = Path(_flag_values(spawn.call_args.args[1], "--config")[0])
    assert not config_dir.exists()

    # 2) spawn itself raises -> temp config dir is still cleaned up
    seen_dirs = []

    def failing_spawn(_cmd, args, **_kwargs):
        seen_dirs.append(Path(_flag_values(args, "--config")[0]))
        raise OSError("docker missing")

    with pytest.raises(OSError, match="docker missing"):
        Session(OWNER, "python", "python@sha256:" + "a" * 64, spawn=failing_spawn)
    assert len(seen_dirs) == 1 and not seen_dirs[0].exists()


def test_cleanup_orphans_uses_isolated_cli_and_cleans_config_dir(monkeypatch):
    calls = []

    def fake_run(argv, **kwargs):
        calls.append((list(argv), kwargs, Path(_flag_values(argv, "--config")[0]).is_dir()))
        if "ps" in argv:
            return subprocess.CompletedProcess(argv, 0, stdout=b"a1b2c3d4e5f6\n")
        return subprocess.CompletedProcess(argv, 0, stdout=b"")

    monkeypatch.setattr(automation_terminal.subprocess, "run", fake_run)
    cleanup_orphans()
    assert len(calls) == 2
    for argv, kwargs, existed_during_call in calls:
        assert existed_during_call
        assert _flag_values(argv, "--host") == ["unix:///var/run/docker.sock"]
        assert kwargs["env"] == {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}
        assert not Path(_flag_values(argv, "--config")[0]).exists()
    assert calls[0][0][4:] == ["ps", "-aq", "--filter", "label=" + automation_terminal.LABEL]
    assert calls[1][0][4:] == ["rm", "-f", "a1b2c3d4e5f6"]
