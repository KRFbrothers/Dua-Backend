"""Pure unit tests for apps/ai-engine/coding-runner/verify_profile_image.py."""
import importlib.util
import os
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT_PATH = Path(__file__).resolve().parents[1] / "coding-runner" / "verify_profile_image.py"
_SPEC = importlib.util.spec_from_file_location("verify_profile_image", SCRIPT_PATH)
assert _SPEC is not None and _SPEC.loader is not None
verify_profile_image = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(verify_profile_image)

IMG_1 = "ghcr.io/example/base-jvm@sha256:" + "1" * 64
IMG_2 = "ghcr.io/example/android-sdk@sha256:" + "2" * 64


def _redirect_paths(monkeypatch, seed_dir: Path, sdk_dir: Path):
    """Redirect /opt/dua-gradle-seed and /opt/android-sdk inside verify_profile_image."""
    real_path = Path

    def fake_path(*args, **kwargs):
        if len(args) == 1 and args[0] == "/opt/dua-gradle-seed":
            return seed_dir
        if len(args) == 1 and args[0] == "/opt/android-sdk":
            return sdk_dir
        return real_path(*args, **kwargs)

    monkeypatch.setattr(verify_profile_image, "Path", fake_path)


def _mock_tooling(
    monkeypatch,
    java_out: str = "openjdk 17.0.12 2024-07-16\n",
    javac_out: str = "javac 17.0.12\n",
    gradle_out: str = "\n------------------------------------------------------------\nGradle 8.11.1\n",
    aapt2_out: str = "Android Asset Packaging Tool (aapt) 2:19-11391160\n",
):
    calls: list[dict] = []

    def fake_run(argv, **kwargs):
        calls.append({"argv": list(argv), "env": dict(kwargs.get("env") or {}), "kwargs": kwargs})
        cmd = argv[0]
        if cmd == "/opt/java/openjdk/bin/java":
            out = java_out
        elif cmd == "/opt/java/openjdk/bin/javac":
            out = javac_out
        elif cmd == "/opt/gradle/bin/gradle":
            out = gradle_out
        elif cmd.endswith("/aapt2"):
            out = aapt2_out
        else:
            raise AssertionError(f"Unexpected command: {argv}")
        return subprocess.CompletedProcess(argv, 0, stdout=out.encode("utf-8"))

    monkeypatch.setattr(verify_profile_image.subprocess, "run", fake_run)
    return calls


def _prepare_valid_seed(seed_dir: Path):
    seed_dir.mkdir(parents=True, exist_ok=True)
    (seed_dir / ".keep").write_bytes(b"")
    artifact = seed_dir / "caches" / "modules-2" / "files-2.1" / "org.example" / "lib" / "1.0" / "lib.jar"
    artifact.parent.mkdir(parents=True, exist_ok=True)
    artifact.write_bytes(b"jar-bytes")
    meta = seed_dir / "caches" / "modules-2" / "metadata-2.104" / "descriptors"
    meta.parent.mkdir(parents=True, exist_ok=True)
    meta.write_bytes(b"meta")
    wrapper = seed_dir / "wrapper" / "dists" / "gradle-8.11.1-bin" / "dist.zip"
    wrapper.parent.mkdir(parents=True, exist_ok=True)
    wrapper.write_bytes(b"zip")
    return artifact, meta, wrapper


def _prepare_valid_android_sdk(sdk_dir: Path):
    jar = sdk_dir / "platforms" / "android-35" / "android.jar"
    jar.parent.mkdir(parents=True, exist_ok=True)
    jar.write_bytes(b"android-jar")
    props = sdk_dir / "build-tools" / "35.0.0" / "source.properties"
    props.parent.mkdir(parents=True, exist_ok=True)
    props.write_text("Pkg.Desc=Android SDK Build-Tools\nPkg.Revision=35.0.0\n", encoding="utf-8")


@pytest.mark.parametrize(
    "profile,images",
    [
        ("python", [IMG_1]),
        ("unknown", [IMG_1]),
        ("jvm", []),
        ("jvm", [IMG_1, IMG_2]),
        ("android", [IMG_1]),
        ("android", [IMG_1, IMG_2, IMG_1]),
    ],
)
def test_verify_rejects_invalid_profile_or_image_count(profile, images):
    with pytest.raises(ValueError, match="immutable upstream image references"):
        verify_profile_image.verify(profile, images)


@pytest.mark.parametrize(
    "bad_image",
    [
        "ghcr.io/example/base-jvm:latest",
        "ghcr.io/example/base-jvm@sha256:" + "1" * 63,
        "ghcr.io/example/base-jvm@sha256:" + "A" * 64,
        "-bad/image@sha256:" + "1" * 64,
    ],
)
def test_verify_rejects_non_digest_pinned_images(bad_image):
    with pytest.raises(ValueError, match="digest-pinned"):
        verify_profile_image.verify("jvm", [bad_image])


def test_verify_jvm_happy_path_checks_tooling_and_seed_permissions(monkeypatch, tmp_path, capsys):
    seed_dir = tmp_path / "seed"
    sdk_dir = tmp_path / "sdk"
    artifact, _meta, _wrapper = _prepare_valid_seed(seed_dir)
    artifact.chmod(0o600)
    _redirect_paths(monkeypatch, seed_dir, sdk_dir)
    calls = _mock_tooling(monkeypatch)

    verify_profile_image.verify("jvm", [IMG_1])

    assert [c["argv"] for c in calls] == [
        ["/opt/java/openjdk/bin/java", "--version"],
        ["/opt/java/openjdk/bin/javac", "-version"],
        ["/opt/gradle/bin/gradle", "--offline", "--no-daemon", "--version"],
    ]
    assert calls[0]["env"]["JAVA_HOME"] == "/opt/java/openjdk"
    assert (artifact.stat().st_mode & 0o777) == 0o644
    assert ((seed_dir / "caches").stat().st_mode & 0o777) == 0o755
    assert "Image contract checked" in capsys.readouterr().out


def test_verify_rejects_wrong_jdk_javac_or_gradle_versions(monkeypatch, tmp_path):
    seed_dir = tmp_path / "seed"
    sdk_dir = tmp_path / "sdk"
    _prepare_valid_seed(seed_dir)
    _redirect_paths(monkeypatch, seed_dir, sdk_dir)

    _mock_tooling(monkeypatch, java_out="openjdk 21.0.2 2024-01-16\n")
    with pytest.raises(ValueError, match="JDK 17"):
        verify_profile_image.verify("jvm", [IMG_1])

    _mock_tooling(monkeypatch, javac_out="javac 21.0.2\n")
    with pytest.raises(ValueError, match="compiler must be JDK 17"):
        verify_profile_image.verify("jvm", [IMG_1])

    _mock_tooling(monkeypatch, gradle_out="Gradle 8.10.2\n")
    with pytest.raises(ValueError, match="Gradle 8.11.1"):
        verify_profile_image.verify("jvm", [IMG_1])


def test_verify_rejects_missing_or_symlinked_seed_directory(monkeypatch, tmp_path):
    sdk_dir = tmp_path / "sdk"
    _mock_tooling(monkeypatch)

    missing_seed = tmp_path / "missing-seed"
    _redirect_paths(monkeypatch, missing_seed, sdk_dir)
    with pytest.raises(ValueError, match="public dependency seed directory"):
        verify_profile_image.verify("jvm", [IMG_1])

    real_seed = tmp_path / "real-seed"
    real_seed.mkdir()
    link_seed = tmp_path / "link-seed"
    link_seed.symlink_to(real_seed)
    _redirect_paths(monkeypatch, link_seed, sdk_dir)
    with pytest.raises(ValueError, match="public dependency seed directory"):
        verify_profile_image.verify("jvm", [IMG_1])


def test_verify_rejects_symlink_and_hardlink_inside_seed(monkeypatch, tmp_path):
    sdk_dir = tmp_path / "sdk"
    _mock_tooling(monkeypatch)

    seed_sym = tmp_path / "seed-sym"
    _prepare_valid_seed(seed_sym)
    target = tmp_path / "outside.txt"
    target.write_text("outside", encoding="utf-8")
    (seed_sym / "caches" / "modules-2" / "files-2.1" / "link.jar").symlink_to(target)
    _redirect_paths(monkeypatch, seed_sym, sdk_dir)
    with pytest.raises(ValueError, match="links or special files"):
        verify_profile_image.verify("jvm", [IMG_1])

    seed_hard = tmp_path / "seed-hard"
    _prepare_valid_seed(seed_hard)
    base_file = seed_hard / "caches" / "modules-2" / "files-2.1" / "a.jar"
    base_file.write_bytes(b"data")
    os.link(base_file, seed_hard / "caches" / "modules-2" / "files-2.1" / "b.jar")
    _redirect_paths(monkeypatch, seed_hard, sdk_dir)
    with pytest.raises(ValueError, match="hard-linked"):
        verify_profile_image.verify("jvm", [IMG_1])


@pytest.mark.parametrize(
    "bad_rel",
    [
        "unexpected.txt",
        "caches/other/file.jar",
        "caches/modules-2/files-2.1/gradle.properties",
        "caches/modules-2/files-2.1/init.gradle",
        "caches/modules-2/files-2.1/init.gradle.kts",
        "caches/modules-2/files-2.1/credentials",
        "caches/modules-2/files-2.1/.npmrc",
    ],
)
def test_verify_rejects_disallowed_seed_paths_and_sensitive_filenames(monkeypatch, tmp_path, bad_rel):
    seed_dir = tmp_path / "seed"
    sdk_dir = tmp_path / "sdk"
    _prepare_valid_seed(seed_dir)
    bad_file = seed_dir / bad_rel
    bad_file.parent.mkdir(parents=True, exist_ok=True)
    bad_file.write_text("nope", encoding="utf-8")
    _redirect_paths(monkeypatch, seed_dir, sdk_dir)
    _mock_tooling(monkeypatch)

    with pytest.raises(ValueError, match="Only reviewed public artifact"):
        verify_profile_image.verify("jvm", [IMG_1])


def test_verify_rejects_non_dir_cache_parent_and_non_empty_keep(monkeypatch, tmp_path):
    sdk_dir = tmp_path / "sdk"
    _mock_tooling(monkeypatch)

    seed_file_parent = tmp_path / "seed-parent"
    seed_file_parent.mkdir()
    (seed_file_parent / "caches").write_text("not a dir", encoding="utf-8")
    _redirect_paths(monkeypatch, seed_file_parent, sdk_dir)
    with pytest.raises(ValueError, match="must be directories"):
        verify_profile_image.verify("jvm", [IMG_1])

    seed_nonempty_keep = tmp_path / "seed-keep"
    seed_nonempty_keep.mkdir()
    (seed_nonempty_keep / ".keep").write_text("data", encoding="utf-8")
    _redirect_paths(monkeypatch, seed_nonempty_keep, sdk_dir)
    with pytest.raises(ValueError, match="empty regular file"):
        verify_profile_image.verify("jvm", [IMG_1])


def test_verify_rejects_seed_exceeding_byte_budget(monkeypatch, tmp_path):
    seed_dir = tmp_path / "seed"
    sdk_dir = tmp_path / "sdk"
    artifact, _meta, _wrapper = _prepare_valid_seed(seed_dir)
    _redirect_paths(monkeypatch, seed_dir, sdk_dir)
    _mock_tooling(monkeypatch)

    real_lstat = Path.lstat

    def fake_lstat(self):
        st = real_lstat(self)
        if self == artifact:
            return SimpleNamespace(st_mode=st.st_mode, st_nlink=1, st_size=769 * 1048576)
        return st

    monkeypatch.setattr(Path, "lstat", fake_lstat)
    with pytest.raises(ValueError, match="image budget"):
        verify_profile_image.verify("jvm", [IMG_1])


def test_verify_android_happy_path_and_sdk_failures(monkeypatch, tmp_path):
    seed_dir = tmp_path / "seed"
    sdk_dir = tmp_path / "sdk"
    _prepare_valid_seed(seed_dir)
    _prepare_valid_android_sdk(sdk_dir)
    _redirect_paths(monkeypatch, seed_dir, sdk_dir)
    calls = _mock_tooling(monkeypatch)

    verify_profile_image.verify("android", [IMG_1, IMG_2])
    assert calls[-1]["argv"] == [str(sdk_dir / "build-tools/35.0.0/aapt2"), "version"]

    # Wrong Pkg.Revision
    (sdk_dir / "build-tools/35.0.0/source.properties").write_text("Pkg.Revision=34.0.0\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Build Tools 35.0.0"):
        verify_profile_image.verify("android", [IMG_1, IMG_2])

    # Missing android.jar
    (sdk_dir / "platforms/android-35/android.jar").unlink()
    with pytest.raises(ValueError, match="Android platform 35"):
        verify_profile_image.verify("android", [IMG_1, IMG_2])
