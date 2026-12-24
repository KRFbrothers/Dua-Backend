"""Pure unit tests for dua_engine.coding.coding_pr."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_pr

REPO = "KRFbrothers/Dua-ai"
BRANCH = "dua-agent/fix-build-1234"
HEAD_SHA = "a" * 40
DRIFT_SHA = "b" * 40
TREE_SHA = "c" * 40
NEW_TREE_SHA = "d" * 40
COMMIT_SHA = "e" * 40


class FakeGitHub:
    """Offline fake for GitHubClient.request with programmable responses."""

    def __init__(self, repo: str = REPO, handler=None):
        self.repo = repo
        self.handler = handler
        self.calls: list[tuple[str, str, object, object]] = []

    def request(self, method: str, path: str, body=None, query=None):
        self.calls.append((method, path, body, query))
        if self.handler is not None:
            return self.handler(method, path, body, query)
        raise AssertionError(f"Unhandled request: {method} {path}")


def _pr_payload(
    number: int = 42,
    state: str = "open",
    merged: object = False,
    head_repo: str = REPO,
    base_repo: str = REPO,
    head_ref: str = BRANCH,
    base_ref: str = "main",
    head_sha: str = HEAD_SHA,
) -> dict:
    return {
        "number": number,
        "state": state,
        "merged": merged,
        "head": {"ref": head_ref, "sha": head_sha, "repo": {"full_name": head_repo}},
        "base": {"ref": base_ref, "repo": {"full_name": base_repo}},
    }


def _valid_target() -> dict:
    return {"number": 42, "branch": BRANCH, "head_sha": HEAD_SHA}


def _valid_proposal() -> dict:
    return {
        "repository": REPO,
        "pr_target": _valid_target(),
        "base_sha": HEAD_SHA,
        "files": [
            {"path": "scripts/run.sh", "content": "#!/bin/sh\necho fixed\n"},
            {"path": "src/new.py", "content": "x = 1\n"},
        ],
        "title": "  Fix   build   error  ",
    }


def test_clean_target_accepts_valid_and_matching_base_sha():
    target = _valid_target()
    assert coding_pr.clean_target(target) == target
    assert coding_pr.clean_target(target, base_sha=HEAD_SHA) == target


@pytest.mark.parametrize(
    "bad_target,base_sha",
    [
        (None, None),
        ({"number": 42, "branch": BRANCH}, None),
        ({**_valid_target(), "extra": 1}, None),
        ({**_valid_target(), "number": True}, None),
        ({**_valid_target(), "number": 0}, None),
        ({**_valid_target(), "number": 10**9}, None),
        ({**_valid_target(), "branch": "main"}, None),
        ({**_valid_target(), "branch": "dua-agent/BadUpper"}, None),
        ({**_valid_target(), "head_sha": "a" * 39}, None),
        ({**_valid_target(), "head_sha": "A" * 40}, None),
        (_valid_target(), DRIFT_SHA),
    ],
)
def test_clean_target_rejects_invalid_inputs(bad_target, base_sha):
    with pytest.raises(coding.CodingError):
        coding_pr.clean_target(bad_target, base_sha=base_sha)


def test_current_target_succeeds_on_open_same_repo_pr_with_matching_ref():
    def handler(method, path, body, query):
        if path == f"/repos/{REPO}/pulls/42":
            return _pr_payload(head_repo=REPO.lower(), base_repo=REPO.upper())
        if path == f"/repos/{REPO}/git/ref/heads/{BRANCH}":
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": HEAD_SHA}}
        raise AssertionError(path)

    gh = FakeGitHub(handler=handler)
    assert coding_pr.current_target(gh, 42, expected=_valid_target()) == _valid_target()


@pytest.mark.parametrize("bad_number", [True, 0, -5, "42", 10**9])
def test_current_target_rejects_invalid_pr_number(bad_number):
    gh = FakeGitHub()
    with pytest.raises(coding.CodingError):
        coding_pr.current_target(gh, bad_number)
    assert gh.calls == []


@pytest.mark.parametrize(
    "pr_data,expected",
    [
        (_pr_payload(state="closed"), None),
        (_pr_payload(merged=True), None),
        (_pr_payload(merged=None), None),
        (_pr_payload(number=99), None),
        ({"number": 42, "state": "open", "merged": False, "head": None, "base": {}}, None),
        (_pr_payload(head_repo="evil/fork"), None),
        (_pr_payload(base_repo="evil/fork"), None),
        (_pr_payload(base_ref="develop"), None),
        (_pr_payload(head_sha=DRIFT_SHA), _valid_target()),
    ],
)
def test_current_target_rejects_invalid_pr_state_cross_repo_or_drift(pr_data, expected):
    gh = FakeGitHub(handler=lambda m, p, b, q: pr_data)
    with pytest.raises(coding.CodingError):
        coding_pr.current_target(gh, 42, expected=expected)


def test_current_target_rejects_pr_and_branch_ref_disagreement():
    def handler(method, path, body, query):
        if path == f"/repos/{REPO}/pulls/42":
            return _pr_payload()
        return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": DRIFT_SHA}}

    gh = FakeGitHub(handler=handler)
    with pytest.raises(coding.CodingError, match="disagree"):
        coding_pr.current_target(gh, 42)


def test_validate_proposal_normalizes_title_and_rejects_invalid_args():
    target, files, title = coding_pr.validate_proposal(_valid_proposal())
    assert target == _valid_target()
    assert len(files) == 2
    assert title == "Fix build error"

    for patch in [
        {"repository": "invalid repo"},
        {"base_sha": None},
        {"base_sha": DRIFT_SHA},
        {"files": []},
        {"title": "   "},
        {"title": "x" * 121},
        {"title": 123},
    ]:
        bad = {**_valid_proposal(), **patch}
        with pytest.raises(coding.CodingError):
            coding_pr.validate_proposal(bad)

    with pytest.raises(coding.CodingError):
        coding_pr.validate_proposal("not-a-dict")


def test_apply_fix_commits_with_mode_preservation_and_non_forced_ref_update():
    def handler(method, path, body, query):
        if method == "GET" and path == f"/repos/{REPO}/pulls/42":
            return _pr_payload()
        if method == "GET" and path == f"/repos/{REPO}/git/ref/heads/{BRANCH}":
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": HEAD_SHA}}
        if method == "GET" and path == f"/repos/{REPO}/git/trees/{HEAD_SHA}":
            return {
                "sha": TREE_SHA,
                "truncated": False,
                "tree": [{"path": "scripts/run.sh", "type": "blob", "mode": "100755", "sha": "f" * 40}],
            }
        if method == "POST" and path == f"/repos/{REPO}/git/trees":
            assert body == {
                "base_tree": TREE_SHA,
                "tree": [
                    {"path": "scripts/run.sh", "mode": "100755", "type": "blob", "content": "#!/bin/sh\necho fixed\n"},
                    {"path": "src/new.py", "mode": "100644", "type": "blob", "content": "x = 1\n"},
                ],
            }
            return {"sha": NEW_TREE_SHA}
        if method == "POST" and path == f"/repos/{REPO}/git/commits":
            assert body == {"message": "Fix build error", "tree": NEW_TREE_SHA, "parents": [HEAD_SHA]}
            return {"sha": COMMIT_SHA}
        if method == "PATCH" and path == f"/repos/{REPO}/git/refs/heads/{BRANCH}":
            assert body == {"sha": COMMIT_SHA, "force": False}
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": COMMIT_SHA}}
        raise AssertionError(f"Unexpected call: {method} {path}")

    gh = FakeGitHub(handler=handler)
    message = coding_pr.apply_fix(gh, _valid_proposal())

    assert f"https://github.com/{REPO}/pull/42" in message
    assert COMMIT_SHA in message
    # Verify PR was re-checked before PATCH.
    methods_paths = [(m, p) for m, p, _b, _q in gh.calls]
    assert methods_paths.count(("GET", f"/repos/{REPO}/pulls/42")) == 2
    assert methods_paths[-1] == ("PATCH", f"/repos/{REPO}/git/refs/heads/{BRANCH}")


def test_apply_fix_rejects_configured_repo_mismatch():
    gh = FakeGitHub(repo="KRFbrothers/Other-Repo")
    with pytest.raises(coding.CodingError, match="Configured repository changed"):
        coding_pr.apply_fix(gh, _valid_proposal())
    assert gh.calls == []


def test_apply_fix_rejects_mid_publish_head_drift_before_patch():
    pr_reads = 0

    def handler(method, path, body, query):
        nonlocal pr_reads
        if method == "GET" and path == f"/repos/{REPO}/pulls/42":
            pr_reads += 1
            return _pr_payload(head_sha=HEAD_SHA if pr_reads == 1 else DRIFT_SHA)
        if method == "GET" and path == f"/repos/{REPO}/git/ref/heads/{BRANCH}":
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": HEAD_SHA}}
        if method == "GET" and path == f"/repos/{REPO}/git/trees/{HEAD_SHA}":
            return {"sha": TREE_SHA, "truncated": False, "tree": []}
        if method == "POST" and path == f"/repos/{REPO}/git/trees":
            return {"sha": NEW_TREE_SHA}
        if method == "POST" and path == f"/repos/{REPO}/git/commits":
            return {"sha": COMMIT_SHA}
        raise AssertionError(f"Should not reach {method} {path}")

    gh = FakeGitHub(handler=handler)
    with pytest.raises(coding.CodingError, match="head or branch changed"):
        coding_pr.apply_fix(gh, _valid_proposal())
    assert not any(m == "PATCH" for m, _p, _b, _q in gh.calls)


@pytest.mark.parametrize(
    "patch_result",
    [
        {"ref": f"refs/heads/{BRANCH}", "object": {"sha": DRIFT_SHA}},
        {"ref": "refs/heads/other", "object": {"sha": COMMIT_SHA}},
        RuntimeError("network timeout"),
    ],
)
def test_apply_fix_reports_unconfirmed_ref_update_with_commit_sha(patch_result):
    def handler(method, path, body, query):
        if method == "GET" and path == f"/repos/{REPO}/pulls/42":
            return _pr_payload()
        if method == "GET" and path == f"/repos/{REPO}/git/ref/heads/{BRANCH}":
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": HEAD_SHA}}
        if method == "GET" and path == f"/repos/{REPO}/git/trees/{HEAD_SHA}":
            return {"sha": TREE_SHA, "truncated": False, "tree": []}
        if method == "POST" and path == f"/repos/{REPO}/git/trees":
            return {"sha": NEW_TREE_SHA}
        if method == "POST" and path == f"/repos/{REPO}/git/commits":
            return {"sha": COMMIT_SHA}
        if method == "PATCH" and path == f"/repos/{REPO}/git/refs/heads/{BRANCH}":
            if isinstance(patch_result, Exception):
                raise patch_result
            return patch_result
        raise AssertionError(f"Unexpected call: {method} {path}")

    gh = FakeGitHub(handler=handler)
    with pytest.raises(coding.CodingError) as exc_info:
        coding_pr.apply_fix(gh, _valid_proposal())
    assert "#42" in str(exc_info.value)
    assert COMMIT_SHA in str(exc_info.value)


def test_apply_fix_rejects_invalid_tree_sha_or_commit_response():
    def handler(method, path, body, query):
        if method == "GET" and path == f"/repos/{REPO}/pulls/42":
            return _pr_payload()
        if method == "GET" and path == f"/repos/{REPO}/git/ref/heads/{BRANCH}":
            return {"ref": f"refs/heads/{BRANCH}", "object": {"sha": HEAD_SHA}}
        if method == "GET" and path == f"/repos/{REPO}/git/trees/{HEAD_SHA}":
            return {"sha": "not-a-sha", "truncated": False, "tree": []}
        raise AssertionError(path)

    gh = FakeGitHub(handler=handler)
    with pytest.raises(coding.CodingError, match="source tree is unavailable"):
        coding_pr.apply_fix(gh, _valid_proposal())
