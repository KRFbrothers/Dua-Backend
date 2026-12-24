"""Pure unit tests for dua_engine.coding.coding_artifacts."""
import base64
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_artifacts


def _make_export(path: str, raw: bytes, mode: str = "100644", sha256: str | None = None) -> dict:
    return {
        "path": path,
        "content_b64": base64.b64encode(raw).decode("ascii"),
        "sha256": sha256 if sha256 is not None else hashlib.sha256(raw).hexdigest(),
        "mode": mode,
    }


def _run_collector(workspace_dir: Path, paths: list[str]) -> subprocess.CompletedProcess:
    script = coding_artifacts.COLLECTOR.replace("'/workspace'", repr(str(workspace_dir)))
    return subprocess.run(
        [sys.executable, "-I", "-S", "-c", script, json.dumps(paths)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=15,
        check=False,
    )


def test_export_paths_defaults_and_accepts_bounded_unique_paths():
    assert coding_artifacts.export_paths({}) == []
    paths = [f"src/file_{i}.py" for i in range(coding.MAX_FILES_CHANGED)]
    assert coding_artifacts.export_paths({"export_paths": paths}) == paths


@pytest.mark.parametrize(
    "bad_paths",
    [
        "src/a.py",
        [f"src/file_{i}.py" for i in range(coding.MAX_FILES_CHANGED + 1)],
        ["src/a.py", "src/a.py"],
        [".github/workflows/ci.yml"],
        [".git/config"],
        ["../escape.py"],
        ["/abs/path.py"],
        ["src/dir", "src/dir/child.py"],
    ],
)
def test_export_paths_rejects_invalid_duplicate_protected_or_conflicting_paths(bad_paths):
    with pytest.raises(coding.CodingError):
        coding_artifacts.export_paths({"export_paths": bad_paths})


def test_validate_accepts_valid_exports_and_preserves_modes():
    workspace = SimpleNamespace(
        entries={
            "scripts/run.sh": {"mode": "100755"},
            "src/app.py": {"mode": "100644"},
        }
    )
    files = [
        _make_export("scripts/run.sh", b"#!/bin/sh\necho ok\n", mode="100755"),
        _make_export("src/app.py", b"print('hi')\n", mode="100644"),
        _make_export("src/new.py", b"x = 1\n", mode="100644"),
    ]
    paths = ["scripts/run.sh", "src/app.py", "src/new.py"]

    result = coding_artifacts.validate(files, paths, workspace)
    assert result == [
        {"path": "scripts/run.sh", "content": "#!/bin/sh\necho ok\n"},
        {"path": "src/app.py", "content": "print('hi')\n"},
        {"path": "src/new.py", "content": "x = 1\n"},
    ]


def test_validate_rejects_missing_extra_or_malformed_items():
    workspace = SimpleNamespace(entries={})
    valid_item = _make_export("src/a.py", b"a = 1\n")

    with pytest.raises(coding.CodingError):
        coding_artifacts.validate("not-a-list", ["src/a.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate([], ["src/a.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate(["not-a-dict"], ["src/a.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate([{**valid_item, "extra": 1}], ["src/a.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate([_make_export("src/other.py", b"a = 1\n")], ["src/a.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate([valid_item, valid_item], ["src/a.py", "src/b.py"], workspace)
    with pytest.raises(coding.CodingError):
        coding_artifacts.validate(
            [_make_export(".github/workflows/x.yml", b"name: x\n")],
            [".github/workflows/x.yml"],
            workspace,
        )


def test_validate_rejects_oversized_bad_base64_bad_utf8_nul_sha_and_mode_change():
    workspace = SimpleNamespace(entries={"scripts/run.sh": {"mode": "100755"}, "src/a.py": {"mode": "100644"}})

    # Oversized base64 payload
    too_big = _make_export("src/a.py", b"x" * (coding.MAX_FILE_BYTES + 1))
    with pytest.raises(coding.CodingError, match="too large"):
        coding_artifacts.validate([too_big], ["src/a.py"], workspace)

    # Invalid base64
    bad_b64 = {"path": "src/a.py", "content_b64": "!!!not-base64!!!", "sha256": "0" * 64, "mode": "100644"}
    with pytest.raises(coding.CodingError, match="UTF-8"):
        coding_artifacts.validate([bad_b64], ["src/a.py"], workspace)

    # Invalid UTF-8 bytes
    bad_utf8 = _make_export("src/a.py", b"\xff\xfe\xfd")
    with pytest.raises(coding.CodingError, match="UTF-8"):
        coding_artifacts.validate([bad_utf8], ["src/a.py"], workspace)

    # NUL byte
    nul_item = _make_export("src/a.py", b"hello\x00world")
    with pytest.raises(coding.CodingError, match="digest"):
        coding_artifacts.validate([nul_item], ["src/a.py"], workspace)

    # SHA-256 mismatch
    bad_sha = _make_export("src/a.py", b"hello", sha256="0" * 64)
    with pytest.raises(coding.CodingError, match="digest"):
        coding_artifacts.validate([bad_sha], ["src/a.py"], workspace)

    # Mode mismatch: promoting regular file to executable
    exec_mode = _make_export("src/a.py", b"hello", mode="100755")
    with pytest.raises(coding.CodingError, match="Executable mode changes"):
        coding_artifacts.validate([exec_mode], ["src/a.py"], workspace)

    # Mode mismatch: stripping executable bit from existing executable
    drop_exec = _make_export("scripts/run.sh", b"#!/bin/sh\n", mode="100644")
    with pytest.raises(coding.CodingError, match="Executable mode changes"):
        coding_artifacts.validate([drop_exec], ["scripts/run.sh"], workspace)


def test_collector_exports_regular_and_executable_files(tmp_path):
    (tmp_path / "src").mkdir()
    reg = tmp_path / "src" / "hello.txt"
    reg.write_text("hello utf-8 ✓\n", encoding="utf-8")
    reg.chmod(0o644)

    exe = tmp_path / "run.sh"
    exe.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    exe.chmod(0o755)

    proc = _run_collector(tmp_path, ["src/hello.txt", "run.sh"])
    assert proc.returncode == 0
    payload = json.loads(proc.stdout.decode("utf-8"))
    assert len(payload["files"]) == 2
    assert payload["files"][0]["path"] == "src/hello.txt"
    assert payload["files"][0]["mode"] == "100644"
    assert base64.b64decode(payload["files"][0]["content_b64"]).decode("utf-8") == "hello utf-8 ✓\n"
    assert payload["files"][1]["path"] == "run.sh"
    assert payload["files"][1]["mode"] == "100755"


def test_collector_rejects_symlinks_hardlinks_and_directories(tmp_path):
    target = tmp_path / "real.txt"
    target.write_text("ok", encoding="utf-8")

    # Symlink file
    sym = tmp_path / "link.txt"
    sym.symlink_to(target)
    assert _run_collector(tmp_path, ["link.txt"]).returncode == 1

    # Symlink parent directory
    real_dir = tmp_path / "real_dir"
    real_dir.mkdir()
    (real_dir / "nested.txt").write_text("ok", encoding="utf-8")
    sym_dir = tmp_path / "sym_dir"
    sym_dir.symlink_to(real_dir)
    assert _run_collector(tmp_path, ["sym_dir/nested.txt"]).returncode == 1

    # Hard-linked file (st_nlink == 2)
    hard = tmp_path / "hard.txt"
    os.link(target, hard)
    assert _run_collector(tmp_path, ["hard.txt"]).returncode == 1

    # Directory path
    assert _run_collector(tmp_path, ["real_dir"]).returncode == 1

    # Missing file
    assert _run_collector(tmp_path, ["missing.txt"]).returncode == 1


def test_collector_rejects_nul_bytes_bad_utf8_and_size_caps(tmp_path):
    (tmp_path / "nul.txt").write_bytes(b"abc\x00def")
    assert _run_collector(tmp_path, ["nul.txt"]).returncode == 1

    (tmp_path / "bad_utf8.txt").write_bytes(b"\xff\xfe")
    assert _run_collector(tmp_path, ["bad_utf8.txt"]).returncode == 1

    # Single file > 200,000 bytes
    (tmp_path / "big.txt").write_bytes(b"a" * 200_001)
    assert _run_collector(tmp_path, ["big.txt"]).returncode == 1

    # Total > 600,000 bytes across 4 valid 160,000-byte files (640,000 bytes)
    names = []
    for i in range(4):
        name = f"part_{i}.txt"
        (tmp_path / name).write_bytes(b"b" * 160_000)
        names.append(name)
    assert _run_collector(tmp_path, names).returncode == 1
