"""Pure unit tests for dua_engine.coding.coding_runner_server."""
import base64
import hashlib
import json
import os
import secrets
import subprocess
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_artifacts, coding_runner_server, coding_snapshot

# Low-entropy synthetic fixtures safe for Gitleaks scanning.
TEST_TOKEN = "runner-test-token-" + "0" * 24
SCOPE_A = "a" * 32
SCOPE_B = "b" * 32
JOB_ID_1 = "1" * 32
JOB_ID_2 = "2" * 32
JOB_ID_3 = "3" * 32
BASE_SHA = "c" * 40
DIGEST_PY = "sha256:" + "d" * 64
DIGEST_JVM = "sha256:" + "e" * 64
IMG_PY = f"ghcr.io/example/dua-python@{DIGEST_PY}"
IMG_JVM = f"ghcr.io/example/dua-jvm@{DIGEST_JVM}"


class _FakePipePopen:
    """Fake subprocess.Popen backed by a real OS pipe for selectors.DefaultSelector."""

    def __init__(self, stdout_bytes: bytes = b"", returncode: object = 0, keep_open: bool = False):
        self.returncode = returncode
        self.killed = False
        self._keep_open = keep_open
        self._lock = threading.Lock()
        r_fd, w_fd = os.pipe()
        self._w_fd: int | None = w_fd
        self.stdout = os.fdopen(r_fd, "rb", buffering=0)
        if stdout_bytes or not keep_open:
            def _write_and_maybe_close():
                try:
                    view = memoryview(stdout_bytes)
                    offset = 0
                    while offset < len(view):
                        written = os.write(w_fd, view[offset : offset + 16384])
                        if written <= 0:
                            break
                        offset += written
                except OSError:
                    pass
                finally:
                    if not keep_open:
                        self._close_write_end()

            threading.Thread(target=_write_and_maybe_close, daemon=True).start()

    def _close_write_end(self):
        with self._lock:
            if self._w_fd is not None:
                try:
                    os.close(self._w_fd)
                except OSError:
                    pass
                self._w_fd = None

    def poll(self):
        return None if self._keep_open and not self.killed else self.returncode

    def wait(self, timeout=None):
        self._close_write_end()
        return self.returncode

    def kill(self):
        self.killed = True
        self._close_write_end()


def _configure_env(monkeypatch, *, runtime: str = "", include_jvm: bool = False):
    monkeypatch.setenv("DUA_CODING_RUNNER_TOKEN", TEST_TOKEN)
    monkeypatch.setenv("DUA_SANDBOX_IMAGE", IMG_PY)
    monkeypatch.setenv("DUA_SANDBOX_RUNTIME", runtime)
    if include_jvm:
        monkeypatch.setenv("DUA_SANDBOX_IMAGES_JSON", json.dumps({"python": IMG_PY, "jvm": IMG_JVM}))
    else:
        monkeypatch.delenv("DUA_SANDBOX_IMAGES_JSON", raising=False)


def _auth_headers(token: str = TEST_TOKEN, scope: str = SCOPE_A) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}", "X-Dua-Run-Scope": scope}


def _valid_run_payload(job_id: str = JOB_ID_1, profile: str = "python", export_paths=None) -> dict:
    archive = coding_snapshot.pack({"src/app.py": (b"print('ok')\n", "100644")})
    return {
        "id": job_id,
        "archive": base64.b64encode(archive).decode("ascii"),
        "snapshot_sha256": hashlib.sha256(archive).hexdigest(),
        "base_sha": BASE_SHA,
        "argv": ["python", "src/app.py"],
        "cwd": "",
        "timeout_seconds": 10,
        "export_paths": export_paths if export_paths is not None else [],
        "profile": profile,
    }


@pytest.fixture(autouse=True)
def _fresh_jobs(monkeypatch):
    monkeypatch.setattr(coding_runner_server, "JOBS", coding_runner_server.Jobs())


# ---------------------------------------------------------------- settings & auth


def test_settings_validates_token_runtime_and_images(monkeypatch):
    _configure_env(monkeypatch, runtime="runsc", include_jvm=True)
    cfg = coding_runner_server.settings()
    assert cfg["token"] == TEST_TOKEN
    assert cfg["runtime"] == "runsc"
    assert cfg["images"] == {"python": IMG_PY, "jvm": IMG_JVM}

    # Short token
    monkeypatch.setenv("DUA_CODING_RUNNER_TOKEN", "short")
    with pytest.raises(coding.CodingError):
        coding_runner_server.settings()

    # Whitespace in token
    monkeypatch.setenv("DUA_CODING_RUNNER_TOKEN", "a" * 16 + " " + "b" * 16)
    with pytest.raises(coding.CodingError):
        coding_runner_server.settings()

    # Non-ASCII token
    monkeypatch.setenv("DUA_CODING_RUNNER_TOKEN", "é" * 32)
    with pytest.raises(coding.CodingError):
        coding_runner_server.settings()

    # Unsupported runtime
    monkeypatch.setenv("DUA_CODING_RUNNER_TOKEN", TEST_TOKEN)
    monkeypatch.setenv("DUA_SANDBOX_RUNTIME", "runc")
    with pytest.raises(coding.CodingError):
        coding_runner_server.settings()


def test_healthz_bypasses_auth_and_sets_no_store(monkeypatch):
    monkeypatch.delenv("DUA_CODING_RUNNER_TOKEN", raising=False)
    monkeypatch.delenv("DUA_SANDBOX_IMAGE", raising=False)
    client = coding_runner_server.app.test_client()

    resp = client.get("/healthz")
    assert resp.status_code == 200
    assert resp.headers["Cache-Control"] == "no-store"
    assert resp.get_json() == {"service": "dua-coding-runner", "liveVerified": False}


def test_authenticate_returns_503_when_unconfigured_and_401_on_bad_auth(monkeypatch):
    monkeypatch.delenv("DUA_CODING_RUNNER_TOKEN", raising=False)
    monkeypatch.delenv("DUA_SANDBOX_IMAGE", raising=False)
    client = coding_runner_server.app.test_client()

    unconfigured = client.get("/v1/capabilities")
    assert unconfigured.status_code == 503
    assert unconfigured.headers["Cache-Control"] == "no-store"

    _configure_env(monkeypatch)
    compare_calls: list[tuple[str, str]] = []
    real_compare = secrets.compare_digest

    def spy_compare(a, b):
        compare_calls.append((a, b))
        return real_compare(a, b)

    monkeypatch.setattr(coding_runner_server.secrets, "compare_digest", spy_compare)

    # Missing headers, wrong token, non-ASCII Authorization, invalid scope
    assert client.get("/v1/capabilities").status_code == 401
    assert client.get("/v1/capabilities", headers=_auth_headers(token="wrong-" + "0" * 30)).status_code == 401
    assert client.get("/v1/capabilities", headers={"Authorization": "Bearer \u00e9", "X-Dua-Run-Scope": SCOPE_A}).status_code == 401
    assert client.get("/v1/capabilities", headers=_auth_headers(scope="not-hex")).status_code == 401
    assert len(compare_calls) >= 2

    ok = client.get("/v1/capabilities", headers=_auth_headers())
    assert ok.status_code == 200
    body = ok.get_json()
    assert body["version"] == 1
    assert body["liveVerified"] is False
    assert [p["id"] for p in body["profiles"]] == ["python"]


# ---------------------------------------------------------------- Job & Jobs HTTP lifecycle


def test_job_append_bounds_output_and_view_replaces_bad_utf8():
    job = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA)
    job.append(b"\xff" + b"a" * (coding_runner_server.MAX_OUTPUT_BYTES + 100))
    job.finish("succeeded", 0)
    view = job.view()
    assert view["truncated"] is True
    assert view["state"] == "succeeded"
    assert view["exit_code"] == 0
    assert "\ufffd" in view["output"]


def test_runs_endpoint_validates_payload_enforces_429_cap_and_scope_isolation(monkeypatch):
    _configure_env(monkeypatch)
    gate = threading.Event()
    started = threading.Event()

    def fake_execute(job, files, argv, cwd, seconds, config, exports):
        started.set()
        gate.wait(timeout=5)
        job.finish("succeeded", 0)

    monkeypatch.setattr(coding_runner_server, "execute", fake_execute)
    client = coding_runner_server.app.test_client()

    # Invalid payloads -> 400
    assert client.post("/v1/runs", json={"id": "bad"}, headers=_auth_headers()).status_code == 400
    bad_digest = _valid_run_payload(JOB_ID_1)
    bad_digest["snapshot_sha256"] = "0" * 64
    assert client.post("/v1/runs", json=bad_digest, headers=_auth_headers()).status_code == 400
    bad_profile = _valid_run_payload(JOB_ID_1, profile="jvm")
    assert client.post("/v1/runs", json=bad_profile, headers=_auth_headers()).status_code == 400
    bad_b64 = _valid_run_payload(JOB_ID_1)
    bad_b64["archive"] = "!!!not-base64!!!"
    assert client.post("/v1/runs", json=bad_b64, headers=_auth_headers()).status_code == 400

    # Submit 2 concurrent jobs -> 202, 3rd -> 429
    r1 = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_1), headers=_auth_headers(scope=SCOPE_A))
    r2 = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_2), headers=_auth_headers(scope=SCOPE_A))
    assert r1.status_code == 202 and r2.status_code == 202
    r3 = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_3), headers=_auth_headers(scope=SCOPE_A))
    assert r3.status_code == 429

    # Scope isolation on GET / DELETE and invalid job_id -> 404
    assert client.get("/v1/runs/not-a-job-id", headers=_auth_headers()).status_code == 404
    assert client.get(f"/v1/runs/{JOB_ID_1}", headers=_auth_headers(scope=SCOPE_A)).status_code == 200
    assert client.get(f"/v1/runs/{JOB_ID_1}", headers=_auth_headers(scope=SCOPE_B)).status_code == 404

    # Wrong scope DELETE must not cancel SCOPE_A's job
    del_wrong = client.delete(f"/v1/runs/{JOB_ID_1}", headers=_auth_headers(scope=SCOPE_B))
    assert del_wrong.status_code == 202
    assert del_wrong.get_json() == {"id": JOB_ID_1, "state": "cancel_requested"}
    job1 = coding_runner_server.JOBS.get(JOB_ID_1, SCOPE_A)
    assert job1 is not None and not job1.cancel.is_set()

    # Right scope DELETE cancels the job
    del_right = client.delete(f"/v1/runs/{JOB_ID_1}", headers=_auth_headers(scope=SCOPE_A))
    assert del_right.status_code == 202
    assert job1.cancel.is_set()

    gate.set()


def test_pre_submit_cancellation_race_and_duplicate_job_id_rejection(monkeypatch):
    _configure_env(monkeypatch)
    seen_cancelled: list[bool] = []
    done = threading.Event()

    def fake_execute(job, files, argv, cwd, seconds, config, exports):
        seen_cancelled.append(job.cancel.is_set())
        job.finish("cancelled" if job.cancel.is_set() else "succeeded", None if job.cancel.is_set() else 0)
        done.set()

    monkeypatch.setattr(coding_runner_server, "execute", fake_execute)
    client = coding_runner_server.app.test_client()

    # Cancel arrives before POST /v1/runs
    pre_cancel = client.delete(f"/v1/runs/{JOB_ID_1}", headers=_auth_headers(scope=SCOPE_A))
    assert pre_cancel.status_code == 202
    assert pre_cancel.get_json() == {"id": JOB_ID_1, "state": "cancel_requested"}

    # Different scope submit does NOT inherit SCOPE_A's pre-cancellation
    resp_b = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_1), headers=_auth_headers(scope=SCOPE_B))
    assert resp_b.status_code == 202
    assert done.wait(timeout=3)
    assert seen_cancelled == [False]

    # Duplicate job ID is rejected with 400 and releases slot
    dup = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_1), headers=_auth_headers(scope=SCOPE_B))
    assert dup.status_code == 400

    # Matching scope pre-cancel DOES set job.cancel on submit
    done.clear()
    seen_cancelled.clear()
    client.delete(f"/v1/runs/{JOB_ID_2}", headers=_auth_headers(scope=SCOPE_A))
    resp_a = client.post("/v1/runs", json=_valid_run_payload(JOB_ID_2), headers=_auth_headers(scope=SCOPE_A))
    assert resp_a.status_code == 202
    assert done.wait(timeout=3)
    assert seen_cancelled == [True]


# ---------------------------------------------------------------- execute() & Docker isolation flags


def test_execute_enforces_docker_isolation_flags_runtime_and_cleanup(monkeypatch):
    docker_calls: list[list[str]] = []
    popen_calls: list[list[str]] = []

    def fake_run(argv, **kwargs):
        docker_calls.append(list(argv))
        if "inspect" in argv:
            meta = {"volumes": None, "labels": {"dev.dua.coding.profile": "jvm"}}
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps(meta).encode("utf-8"))
        return subprocess.CompletedProcess(argv, 0, stdout=b"")

    def fake_popen(argv, **kwargs):
        popen_calls.append(list(argv))
        return _FakePipePopen(b"build ok\n", returncode=0)

    monkeypatch.setattr(coding_runner_server.subprocess, "run", fake_run)
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", fake_popen)

    job = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA, profile="jvm", image_digest=DIGEST_JVM)
    config = {"token": TEST_TOKEN, "images": {"python": IMG_PY, "jvm": IMG_JVM}, "runtime": "runsc"}
    files = {"src/Main.java": (b"class Main {}\n", "100644"), "gradlew": (b"#!/bin/sh\n", "100755")}

    coding_runner_server.execute(job, files, ["gradle", "test"], "app", 30, config, [])

    assert job.state == "succeeded"
    assert job.exit_code == 0
    assert job.view()["output"] == "build ok\n"

    create_cmd = next(c for c in docker_calls if "create" in c)
    for flag in (
        "--host=unix:///var/run/docker.sock",
        "--pull=never",
        "--network=none",
        "--ipc=none",
        "--read-only",
        "--user=10001:10001",
        "--init",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--cgroupns=private",
        "--ulimit=nofile=1024:1024",
        "--ulimit=core=0:0",
        "--log-driver=none",
        "--no-healthcheck",
        "--stop-timeout=2",
        "--hostname=dua-sandbox",
        "--workdir=/workspace",
        "--entrypoint=/usr/bin/timeout",
    ):
        assert flag in create_cmd
    assert "--runtime" in create_cmd and "runsc" in create_cmd
    assert any(arg.startswith("/cache:rw,exec,nosuid,nodev,size=") for arg in create_cmd)
    assert any(arg == "JAVA_HOME=/opt/java/openjdk" for arg in create_cmd)

    # Verify exec workdir and timeout wrapper
    assert popen_calls[0][4:9] == ["exec", "--workdir", "/workspace/app", "dua-sandbox-" + JOB_ID_1, "/usr/bin/timeout"]
    # Verify container cleanup always ran
    assert any(c[-3:] == ["rm", "--force", "dua-sandbox-" + JOB_ID_1] for c in docker_calls)


@pytest.mark.parametrize(
    "inspect_rc,inspect_meta,profile,expected_msg",
    [
        (1, {}, "python", "unavailable or declares unsupported persistent volumes"),
        (0, {"volumes": {"/data": {}}, "labels": {}}, "python", "unsupported persistent volumes"),
        (0, {"volumes": None, "labels": {"dev.dua.coding.profile": "python"}}, "jvm", "does not declare the selected toolchain profile"),
    ],
)
def test_execute_rejects_bad_image_metadata_and_volumes(monkeypatch, inspect_rc, inspect_meta, profile, expected_msg):
    def fake_run(argv, **kwargs):
        return subprocess.CompletedProcess(argv, inspect_rc, stdout=json.dumps(inspect_meta).encode("utf-8"))

    monkeypatch.setattr(coding_runner_server.subprocess, "run", fake_run)
    job = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA, profile=profile)
    config = {"token": TEST_TOKEN, "images": {"python": IMG_PY, "jvm": IMG_JVM}, "runtime": ""}

    coding_runner_server.execute(job, {"a.py": (b"x=1\n", "100644")}, ["python"], "", 10, config, [])
    assert job.state == "error"
    assert expected_msg in job.view()["output"]


def test_execute_handles_timeout_nonzero_exit_and_export_collection(monkeypatch):
    def fake_run(argv, **kwargs):
        if "inspect" in argv:
            return subprocess.CompletedProcess(argv, 0, stdout=json.dumps({"volumes": None, "labels": None}).encode())
        return subprocess.CompletedProcess(argv, 0, stdout=b"")

    raw_export = b"updated = True\n"
    export_payload = {
        "files": [
            {
                "path": "src/a.py",
                "content_b64": base64.b64encode(raw_export).decode("ascii"),
                "sha256": hashlib.sha256(raw_export).hexdigest(),
                "mode": "100644",
            }
        ]
    }
    monkeypatch.setattr(coding_runner_server.subprocess, "run", fake_run)

    # 1) Exit 0 with export_paths -> collects artifacts
    popen_seq = iter([
        _FakePipePopen(b"ok", returncode=0),
        _FakePipePopen(json.dumps(export_payload).encode("utf-8"), returncode=0),
    ])
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: next(popen_seq))
    job_ok = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA)
    cfg = {"token": TEST_TOKEN, "images": {"python": IMG_PY}, "runtime": ""}
    coding_runner_server.execute(job_ok, {"src/a.py": (b"old\n", "100644")}, ["python"], "", 10, cfg, ["src/a.py"])
    assert job_ok.state == "succeeded"
    assert len(job_ok.artifacts) == 1
    assert job_ok.artifact_error is None

    # 2) Non-zero exit with export_paths -> refuses export without calling collector
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: _FakePipePopen(b"fail", returncode=2))
    job_fail = coding_runner_server.Job(JOB_ID_2, SCOPE_A, "d" * 64, BASE_SHA)
    coding_runner_server.execute(job_fail, {"src/a.py": (b"old\n", "100644")}, ["python"], "", 10, cfg, ["src/a.py"])
    assert job_fail.state == "failed"
    assert job_fail.exit_code == 2
    assert job_fail.artifact_error == "Files are exported only after a successful command."

    # 3) Exit 137 after >= seconds - 0.5 -> timed_out
    times = iter([100.0, 100.0, 100.0, 111.0, 111.0])
    monkeypatch.setattr(coding_runner_server.time, "monotonic", lambda: next(times, 111.0))
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: _FakePipePopen(b"killed", returncode=137))
    job_to = coding_runner_server.Job(JOB_ID_3, SCOPE_A, "d" * 64, BASE_SHA)
    coding_runner_server.execute(job_to, {"src/a.py": (b"old\n", "100644")}, ["python"], "", 10, cfg, [])
    assert job_to.state == "timed_out"
    assert job_to.exit_code == 137


def test_execute_sanitizes_unexpected_exceptions(monkeypatch):
    monkeypatch.setattr(
        coding_runner_server.subprocess,
        "run",
        lambda argv, **kw: (_ for _ in ()).throw(RuntimeError("internal secret path /var/run/secret")),
    )
    job = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA)
    cfg = {"token": TEST_TOKEN, "images": {"python": IMG_PY}, "runtime": ""}
    coding_runner_server.execute(job, {"src/a.py": (b"x\n", "100644")}, ["python"], "", 10, cfg, [])
    assert job.state == "error"
    assert "secret" not in job.view()["output"]
    assert "Sandbox infrastructure failed" in job.view()["output"]


# ---------------------------------------------------------------- collect_exports()


def test_collect_exports_bounds_output_handles_cancel_timeout_and_errors(monkeypatch, tmp_path):
    job = coding_runner_server.Job(JOB_ID_1, SCOPE_A, "d" * 64, BASE_SHA)
    files = {"src/a.py": (b"old\n", "100644")}

    # Oversized output (> MAX_ARTIFACT_OUTPUT)
    huge_proc = _FakePipePopen(b"x" * (coding_artifacts.MAX_ARTIFACT_OUTPUT + 10), returncode=0)
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: huge_proc)
    with pytest.raises(coding.CodingError, match="response limit"):
        coding_runner_server.collect_exports(tmp_path, "dua-sandbox-1", ["src/a.py"], files, job)

    # Non-zero exit code
    err_proc = _FakePipePopen(b'{"error":"bad"}', returncode=1)
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: err_proc)
    with pytest.raises(coding.CodingError, match="existing bounded UTF-8 regular files"):
        coding_runner_server.collect_exports(tmp_path, "dua-sandbox-1", ["src/a.py"], files, job)

    # Cancelled during collection
    job.cancel.set()
    cancel_proc = _FakePipePopen(b"", returncode=0, keep_open=True)
    monkeypatch.setattr(coding_runner_server.subprocess, "Popen", lambda argv, **kw: cancel_proc)
    with pytest.raises(coding.CodingError, match="stopped or timed out"):
        coding_runner_server.collect_exports(tmp_path, "dua-sandbox-1", ["src/a.py"], files, job)
    assert cancel_proc.killed is True
