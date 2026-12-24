"""Unexpected errors at three cleanup boundaries: runner job, PR repair publication and terminal start-up."""
import sys
from http.client import IncompleteRead
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from dua_engine.automation import automation_terminal
from dua_engine.coding import coding_agent, coding_pr, coding_runner_server, coding_workspace

SHA = "a" * 40
COMMIT = "b" * 40
REPO = "KRFbrothers/Dua-ai"


class UnlistedError(Exception):
    """Like pexpect.ExceptionPexpect: a direct Exception subclass, so no narrow tuple lists it."""


def test_runner_job_never_stays_stuck_on_an_unexpected_error(monkeypatch):
    monkeypatch.delenv("DUA_RUNNER_DATA_DIR", raising=False)
    monkeypatch.setattr(coding_runner_server, "docker", Mock(side_effect=UnlistedError("private detail")))
    job = coding_runner_server.Job("c" * 32, "scope", "d" * 64, SHA)
    config = {"images": {"python": "python@sha256:" + "e" * 64}, "runtime": ""}
    coding_runner_server.execute(job, {"main.py": (b"x = 1\n", "100644")}, ["python", "main.py"], "", 5, config, [])
    assert coding_runner_server.docker.called  # pyright: ignore[reportFunctionMemberAccess] - replaced by a Mock above
    assert job.state == "error" and job.state in coding_runner_server.FINAL_STATES
    assert "Sandbox infrastructure failed" in job.view()["output"] and "private detail" not in job.view()["output"]


def test_truncated_publish_response_warns_against_a_blind_repeat(monkeypatch):
    target = {"number": 7, "branch": "dua-agent/fix-1", "head_sha": SHA}

    class GitHub:
        repo = REPO

        def request(self, method, path, body=None, query=None):
            if method == "PATCH":
                raise IncompleteRead(b"{")
            return {"sha": COMMIT}

    workspace = SimpleNamespace(tree_sha=SHA, entries={}, start=lambda sha: None, check_path=lambda path, write=False: None)
    monkeypatch.setattr(coding_pr, "current_target", lambda *a, **k: target)
    monkeypatch.setattr(coding_workspace, "Workspace", lambda github: workspace)
    args = {"repository": REPO, "pr_target": target, "base_sha": SHA, "title": "Fix",
            "files": [{"path": "docs/x.md", "content": "x\n"}]}
    with pytest.raises(coding_agent.CodingError, match="Do not repeat it blindly") as caught:
        coding_pr.apply_fix(GitHub(), args)
    assert COMMIT in str(caught.value)


def test_terminal_with_custom_spawn_is_closed_on_an_unexpected_start_error(monkeypatch):
    removed = Mock()
    monkeypatch.setattr(automation_terminal.subprocess, "run", removed)
    process = Mock()
    process.expect_exact.side_effect = UnlistedError("no prompt")
    with pytest.raises(ValueError, match="Terminal could not start"):
        automation_terminal.Session("owner", "python", "python@sha256:" + "a" * 64, spawn=Mock(return_value=process))
    cmd = removed.call_args.args[0]
    assert cmd[:3] == ["docker", "--host=unix:///var/run/docker.sock", "--config"]
    assert cmd[4:6] == ["rm", "-f"] and cmd[6].startswith("dua-auto-")
    assert not Path(cmd[3]).exists()
    process.close.assert_called_once_with(force=True)
