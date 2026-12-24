"""Pure unit tests for dua_engine.coding.coding_ci."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_ci

REPO = "KRFbrothers/Dua-ai"
BRANCH = "dua-agent/ci-check-1"
SHA_1 = "a" * 40
SHA_2 = "b" * 40


class FakeClock:
    def __init__(self, start: float = 100.0, step: float = 0.0):
        self.now = start
        self.step = step

    def __call__(self) -> float:
        value = self.now
        self.now += self.step
        return value


class FakeGitHub:
    def __init__(self, repo: str = REPO, handler=None):
        self.repo = repo
        self.handler = handler
        self.calls: list[tuple[str, str, object]] = []

    def request(self, method: str, path: str, body=None, query=None):
        self.calls.append((method, path, query))
        if self.handler is not None:
            return self.handler(method, path, query)
        raise AssertionError(f"Unhandled request: {method} {path}")


def _pr(number: int = 7, sha: str = SHA_1, branch: str = BRANCH, repo: str = REPO) -> dict:
    return {
        "number": number,
        "head": {"sha": sha, "ref": branch, "repo": {"full_name": repo}},
    }


def _check_run(
    check_id: int = 101,
    name: str = "pytest",
    status: str = "completed",
    conclusion: str = "success",
    head_sha: str = SHA_1,
    summary: str = "All tests passed",
) -> dict:
    return {
        "id": check_id,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "head_sha": head_sha,
        "output": {"summary": summary},
    }


def _workflow_run(
    run_id: int = 201,
    workflow_id: int = 10,
    run_number: int = 1,
    run_attempt: int = 1,
    name: str = "Project checks",
    status: str = "completed",
    conclusion: str = "success",
    head_sha: str = SHA_1,
    head_branch: str = BRANCH,
    event: str = "pull_request",
) -> dict:
    return {
        "id": run_id,
        "workflow_id": workflow_id,
        "run_number": run_number,
        "run_attempt": run_attempt,
        "name": name,
        "status": status,
        "conclusion": conclusion,
        "head_sha": head_sha,
        "head_branch": head_branch,
        "event": event,
    }


@pytest.mark.parametrize(
    "value,expected",
    [
        (1, True),
        (42, True),
        (True, False),
        (False, False),
        (0, False),
        (-1, False),
        ("1", False),
        (1.5, False),
        (100, False),
    ],
)
def test_integer_validator(value, expected):
    assert coding_ci.integer(value, maximum=50) is expected


@pytest.mark.parametrize(
    "rows,complete,expected",
    [
        ([{"status": "completed", "conclusion": "failure"}], True, "failure"),
        ([{"status": "completed", "conclusion": "timed_out"}], False, "failure"),
        ([{"status": "completed", "conclusion": "cancelled"}], True, "failure"),
        ([{"status": "completed", "conclusion": "success"}], False, "unknown"),
        ([], True, "none"),
        ([{"status": "in_progress", "conclusion": None}], True, "pending"),
        ([{"status": "queued", "conclusion": None}], True, "pending"),
        ([{"status": "completed", "conclusion": "mystery"}], True, "unknown"),
        ([{"status": "weird", "conclusion": "success"}], True, "unknown"),
        ([{"status": "completed", "conclusion": "success"}], True, "success"),
        (
            [
                {"status": "completed", "conclusion": "success"},
                {"status": "completed", "conclusion": "skipped"},
            ],
            True,
            "not_run",
        ),
    ],
)
def test_summarize_states(rows, complete, expected):
    assert coding_ci.summarize(rows, complete=complete) == expected


def test_inspect_rejects_invalid_pr_number_and_head_payloads():
    gh = FakeGitHub()
    with pytest.raises(coding.CodingError):
        coding_ci.inspect(gh, 0)
    with pytest.raises(coding.CodingError):
        coding_ci.inspect(gh, True)

    for bad_pr in [
        None,
        {"number": 99, "head": {}},
        _pr(repo="other/fork"),
        _pr(sha="not-a-sha"),
        _pr(branch=""),
        _pr(branch="x" * 301),
    ]:
        bad_gh = FakeGitHub(handler=lambda m, p, q, resp=bad_pr: resp)
        with pytest.raises(coding.CodingError):
            coding_ci.inspect(bad_gh, 7)


def test_inspect_happy_path_filters_heads_deduplicates_workflows_and_verifies_head():
    def handler(method, path, query):
        if path == f"/repos/{REPO}/pulls/7":
            return _pr()
        if path == f"/repos/{REPO}/commits/{SHA_1}/check-runs":
            return {
                "total_count": 2,
                "check_runs": [
                    _check_run(check_id=101, name="lint"),
                    _check_run(check_id=102, name="unit"),
                ],
            }
        if path == f"/repos/{REPO}/actions/runs":
            return {
                "total_count": 2,
                "workflow_runs": [
                    _workflow_run(run_id=201, run_number=1, conclusion="failure"),
                    _workflow_run(run_id=202, run_number=2, conclusion="success"),
                ],
            }
        raise AssertionError(path)

    gh = FakeGitHub(handler=handler)
    result = coding_ci.inspect(gh, 7)

    assert result["state"] == "success"
    assert result["observed_state"] == "success"
    assert result["complete"] is True
    assert result["head_current"] is True
    assert result["truncated"] is False
    assert result["warnings"] == []
    assert len(result["checks"]) == 2
    assert len(result["workflows"]) == 1
    assert result["workflows"][0]["url"].endswith("/actions/runs/202")


def test_inspect_excludes_mismatched_head_sha_and_marks_incomplete():
    def handler(method, path, query):
        if path == f"/repos/{REPO}/pulls/7":
            return _pr()
        if path == f"/repos/{REPO}/commits/{SHA_1}/check-runs":
            return {
                "total_count": 2,
                "check_runs": [
                    _check_run(check_id=101, head_sha=SHA_1),
                    _check_run(check_id=102, head_sha=SHA_2),
                ],
            }
        if path == f"/repos/{REPO}/actions/runs":
            return {
                "total_count": 2,
                "workflow_runs": [
                    _workflow_run(run_id=201, head_sha=SHA_1, head_branch=BRANCH),
                    _workflow_run(run_id=202, head_sha=SHA_1, head_branch="other-branch"),
                ],
            }
        raise AssertionError(path)

    gh = FakeGitHub(handler=handler)
    result = coding_ci.inspect(gh, 7)

    assert result["complete"] is False
    assert result["state"] == "unknown"
    assert len(result["checks"]) == 1
    assert len(result["workflows"]) == 1
    assert any("did not match the observed PR head" in w for w in result["warnings"])
    assert any("workflow did not match" in w for w in result["warnings"])


def test_inspect_collects_bounded_annotations_and_failed_jobs_with_truncation():
    def handler(method, path, query):
        if path == f"/repos/{REPO}/pulls/7":
            return _pr()
        if path == f"/repos/{REPO}/commits/{SHA_1}/check-runs":
            return {
                "total_count": 4,
                "check_runs": [_check_run(check_id=100 + i, name=f"c{i}", conclusion="failure") for i in range(4)],
            }
        if path == f"/repos/{REPO}/actions/runs":
            return {
                "total_count": 3,
                "workflow_runs": [
                    _workflow_run(run_id=200 + i, workflow_id=10 + i, conclusion="failure") for i in range(3)
                ],
            }
        if path == f"/repos/{REPO}/check-runs/100/annotations":
            # 20 annotations triggers truncation; mix valid, notice (ignored), and bad path
            items = [
                {"annotation_level": "failure", "path": f"src/f{i}.py", "start_line": i + 1, "message": f"err {i}"}
                for i in range(18)
            ]
            items.append({"annotation_level": "notice", "path": "src/n.py", "start_line": 1, "message": "info"})
            items.append({"annotation_level": "warning", "path": "../escape.py", "start_line": 1, "message": "bad"})
            return items
        if path == f"/repos/{REPO}/check-runs/101/annotations":
            return [
                {"annotation_level": "failure", "path": f"src/g{i}.py", "start_line": 1, "message": "more"}
                for i in range(5)
            ]
        if path == f"/repos/{REPO}/check-runs/102/annotations":
            return "not-a-list"
        if path == f"/repos/{REPO}/actions/runs/200/attempts/1/jobs":
            return {
                "total_count": 2,
                "jobs": [
                    {
                        "id": 300,
                        "run_id": 200,
                        "run_attempt": 1,
                        "name": "test-job",
                        "conclusion": "failure",
                        "steps": [{"name": f"step-{i}", "conclusion": "failure"} for i in range(12)],
                    },
                    {
                        "id": 301,
                        "run_id": 999,  # mismatched run_id
                        "run_attempt": 1,
                        "name": "wrong-job",
                        "conclusion": "failure",
                        "steps": [],
                    },
                ],
            }
        if path == f"/repos/{REPO}/actions/runs/201/attempts/1/jobs":
            return {"total_count": 1, "jobs": [{"id": 302, "run_id": 201, "run_attempt": 1, "name": "ok", "conclusion": "success", "steps": []}]}
        raise AssertionError(path)

    gh = FakeGitHub(handler=handler)
    result = coding_ci.inspect(gh, 7)

    assert result["state"] == "failure"
    assert result["truncated"] is True
    assert len(result["annotations"]) == 20
    assert len(result["jobs"]) == 1
    assert len(result["jobs"][0]["steps"]) == 10
    assert any("usable repository location" in w for w in result["warnings"])
    assert any("annotations were unavailable" in w for w in result["warnings"])
    assert any("inspected workflow attempt" in w for w in result["warnings"])
    assert any("Failure evidence was shortened" in w for w in result["warnings"])
    # Respects MAX_REQUESTS = 9
    assert len(gh.calls) == coding_ci.MAX_REQUESTS


def test_inspect_detects_stale_head_and_request_or_deadline_limits():
    pr_calls = 0

    def stale_handler(method, path, query):
        nonlocal pr_calls
        if path == f"/repos/{REPO}/pulls/7":
            pr_calls += 1
            return _pr(sha=SHA_1 if pr_calls == 1 else SHA_2)
        if path == f"/repos/{REPO}/commits/{SHA_1}/check-runs":
            return {"total_count": 1, "check_runs": [_check_run()]}
        if path == f"/repos/{REPO}/actions/runs":
            return {"total_count": 0, "workflow_runs": []}
        raise AssertionError(path)

    result = coding_ci.inspect(FakeGitHub(handler=stale_handler), 7)
    assert result["head_current"] is False
    assert result["state"] == "stale"
    assert any("PR head changed during inspection" in w for w in result["warnings"])

    # Fake clock hitting deadline after initial PR read
    clock = FakeClock(start=100.0, step=40.0)
    # Call 1 (init): deadline = 175.0 (clock=100 -> 140)
    # Call 2 (PR read): clock=140 < 175 (succeeds, clock->180)
    # Subsequent reads: clock >= 175 -> limit warning, returns None
    gh = FakeGitHub(handler=lambda m, p, q: _pr())
    insp = coding_ci.Inspection(gh, clock=clock)
    timed = insp.inspect(7)
    assert timed["head_current"] is False
    assert timed["state"] == "unknown"
    assert any("Inspection limit reached" in w for w in timed["warnings"])


def test_inspect_handles_cancellation_and_github_errors():
    gh = FakeGitHub(handler=lambda m, p, q: _pr())
    with pytest.raises(coding.CodingError, match="CI inspection stopped"):
        coding_ci.inspect(gh, 7, cancelled=lambda: True)

    def error_handler(method, path, query):
        if path == f"/repos/{REPO}/pulls/7":
            return _pr()
        raise coding.CodingError("forbidden")

    res = coding_ci.inspect(FakeGitHub(handler=error_handler), 7)
    assert res["complete"] is False
    assert res["state"] == "unknown"
    assert any("could not be read" in w for w in res["warnings"])


def test_inspection_text_redacts_secrets_and_enforces_budget(monkeypatch):
    monkeypatch.setenv("DUA_APP_TOKEN", "sentinel-redaction-value-1234")
    insp = coding_ci.Inspection(FakeGitHub())
    cleaned = insp.text("leak=sentinel-redaction-value-1234", cap=160)
    assert "sentinel-redaction-value-1234" not in cleaned
    assert "[redacted secret]" in cleaned

    insp.text_left = 10
    short = insp.text("0123456789abcdef", cap=160)
    assert short == "0123456789"
    assert insp.truncated is True
    assert insp.text(None) == ""


def test_ui_event_formats_summary_empty_failure_and_truncation():
    empty = {
        "number": 7,
        "repository": REPO,
        "head_sha": SHA_1,
        "state": "none",
        "observed_state": "none",
        "complete": True,
        "head_current": True,
        "checked_at": 1700000000,
        "checks": [],
        "workflows": [],
        "annotations": [],
        "jobs": [],
        "warnings": [],
        "truncated": False,
    }
    ev = coding_ci.ui_event(empty)
    assert ev["type"] == "coding"
    assert "No check or workflow results" in ev["ci"]["details"]
    assert ev["ci"]["truncated"] is False

    failed_no_ann = {
        **empty,
        "state": "failure",
        "observed_state": "failure",
        "checks": [{"name": "lint", "status": "completed", "conclusion": "failure", "summary": "ruff failed"}],
        "jobs": [{"name": "guardrails", "conclusion": "failure", "steps": ["ruff"], "url": "https://github.com/x"}],
    }
    ev_fail = coding_ci.ui_event(failed_no_ann)
    assert "Check: lint — failure" in ev_fail["ci"]["details"]
    assert "ruff failed" in ev_fail["ci"]["details"]
    assert "No failure annotations were returned" in ev_fail["ci"]["details"]

    huge = {
        **empty,
        "annotations": [{"path": "a.py", "line": 1, "level": "failure", "message": "x" * 25_000}],
    }
    ev_huge = coding_ci.ui_event(huge)
    assert len(ev_huge["ci"]["details"]) == 24_000
    assert ev_huge["ci"]["truncated"] is True
