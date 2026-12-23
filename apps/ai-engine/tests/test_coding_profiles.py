"""Pure unit tests for dua_engine.coding.coding_profiles."""
import copy
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine.coding import coding_agent as coding
from dua_engine.coding import coding_profiles

DIGEST_A = "sha256:" + "a" * 64
DIGEST_B = "sha256:" + "b" * 64
DIGEST_C = "sha256:" + "c" * 64
IMG_PY = f"ghcr.io/example/dua-python@{DIGEST_A}"
IMG_JVM = f"ghcr.io/example/dua-jvm@{DIGEST_B}"
IMG_ANDROID = f"ghcr.io/example/dua-android@{DIGEST_C}"


@pytest.mark.parametrize("profile", ["python", "jvm", "android"])
def test_name_accepts_known_profiles(profile):
    assert coding_profiles.name(profile) == profile


def test_name_defaults_to_python():
    assert coding_profiles.name() == "python"


@pytest.mark.parametrize("bad", ["", "node", "PYTHON", None, 123, ["python"]])
def test_name_rejects_unknown_or_non_string(bad):
    with pytest.raises(coding.CodingError):
        coding_profiles.name(bad)


def test_images_accepts_legacy_only_json_only_and_matching_combined():
    assert coding_profiles.images(IMG_PY, "") == {"python": IMG_PY}

    encoded = json.dumps({"python": IMG_PY, "jvm": IMG_JVM, "android": IMG_ANDROID})
    assert coding_profiles.images("", encoded) == {
        "python": IMG_PY,
        "jvm": IMG_JVM,
        "android": IMG_ANDROID,
    }

    # Matching legacy python image alongside JSON config succeeds.
    assert coding_profiles.images(IMG_PY, encoded) == {
        "python": IMG_PY,
        "jvm": IMG_JVM,
        "android": IMG_ANDROID,
    }


def test_images_rejects_conflicting_legacy_and_json_python_image():
    other_py = f"ghcr.io/example/dua-python@{DIGEST_B}"
    encoded = json.dumps({"python": other_py})
    with pytest.raises(coding.CodingError, match="Conflicting Python image"):
        coding_profiles.images(IMG_PY, encoded)


def test_images_rejects_duplicate_json_keys():
    duplicate_json = f'{{"python": "{IMG_PY}", "python": "{IMG_PY}"}}'
    with pytest.raises(coding.CodingError, match="Invalid runner profile image JSON"):
        coding_profiles.images("", duplicate_json)


@pytest.mark.parametrize(
    "legacy,encoded",
    [
        ("", ""),
        ("", "{not-json"),
        ("", "[]"),
        ("", "null"),
        ("", "x" * 4097),
        ("", json.dumps({"unknown": IMG_PY})),
        ("", json.dumps({"python": "ghcr.io/example/dua-python:latest"})),
        ("", json.dumps({"python": "ghcr.io/example/dua-python@sha256:" + "a" * 63})),
        ("", json.dumps({"python": "ghcr.io/example/dua-python@sha256:" + "A" * 64})),
        ("", json.dumps({"python": "-bad-prefix@sha256:" + "a" * 64})),
        ("", json.dumps({"python": "a" * 450 + "@" + DIGEST_A})),
        ("", json.dumps({"python": 123})),
        ("ghcr.io/example/dua-python:3.12", ""),
    ],
)
def test_images_rejects_invalid_configurations(legacy, encoded):
    with pytest.raises(coding.CodingError):
        coding_profiles.images(legacy, encoded)


def test_images_rejects_non_string_encoded():
    with pytest.raises(coding.CodingError):
        coding_profiles.images("", None)


def test_catalog_and_validate_catalog_round_trip():
    configured = {"jvm": IMG_JVM, "python": IMG_PY, "android": IMG_ANDROID}
    cat = coding_profiles.catalog(configured)

    assert cat["version"] == 1
    assert cat["liveVerified"] is False
    assert [p["id"] for p in cat["profiles"]] == ["android", "jvm", "python"]
    assert cat["profiles"][0]["imageDigest"] == DIGEST_C
    assert cat["profiles"][1]["imageDigest"] == DIGEST_B
    assert cat["profiles"][2]["imageDigest"] == DIGEST_A

    validated = coding_profiles.validate_catalog(cat)
    assert validated == cat


def test_validate_catalog_rejects_invalid_envelopes():
    valid = coding_profiles.catalog({"python": IMG_PY})

    for bad in [
        None,
        [],
        {**valid, "version": 2},
        {**valid, "version": True},
        {**valid, "liveVerified": True},
        {**valid, "profiles": []},
        {**valid, "profiles": "not-a-list"},
        {**valid, "profiles": [valid["profiles"][0]] * 4},
        {**valid, "profiles": ["not-a-dict"]},
    ]:
        with pytest.raises(coding.CodingError):
            coding_profiles.validate_catalog(bad)


def test_validate_catalog_rejects_duplicate_and_tampered_profiles():
    valid = coding_profiles.catalog({"python": IMG_PY})
    row = valid["profiles"][0]

    # Duplicate profile id
    dup = {**valid, "profiles": [copy.deepcopy(row), copy.deepcopy(row)]}
    with pytest.raises(coding.CodingError):
        coding_profiles.validate_catalog(dup)

    # Tampered label, toolchains, limits, bool limit, liveVerified, bad digest
    mutations = [
        {"id": "unknown"},
        {"label": "Other"},
        {"toolchains": ["Python 3.11"]},
        {"limits": {**row["limits"], "cpus": 4}},
        {"limits": {**row["limits"], "cpus": True}},
        {"limits": "bad"},
        {"liveVerified": True},
        {"imageDigest": "sha256:short"},
        {"imageDigest": 123},
    ]
    for patch in mutations:
        mutated = copy.deepcopy(valid)
        mutated["profiles"][0].update(patch)
        with pytest.raises(coding.CodingError):
            coding_profiles.validate_catalog(mutated)


def test_environment_per_profile():
    py_env = coding_profiles.environment("python")
    assert py_env == {
        "HOME": "/tmp/home",
        "XDG_CACHE_HOME": "/tmp/cache",
        "PATH": "/usr/local/bin:/usr/bin:/bin",
    }
    assert "JAVA_HOME" not in py_env
    assert "ANDROID_HOME" not in py_env

    jvm_env = coding_profiles.environment("jvm")
    assert jvm_env["JAVA_HOME"] == "/opt/java/openjdk"
    assert jvm_env["GRADLE_HOME"] == "/opt/gradle"
    assert jvm_env["GRADLE_USER_HOME"] == "/cache/gradle"
    assert jvm_env["PATH"].startswith("/opt/java/openjdk/bin:/opt/gradle/bin:")
    assert "ANDROID_HOME" not in jvm_env

    android_env = coding_profiles.environment("android")
    assert android_env["JAVA_HOME"] == "/opt/java/openjdk"
    assert android_env["GRADLE_USER_HOME"] == "/cache/gradle"
    assert android_env["ANDROID_HOME"] == "/opt/android-sdk"
    assert android_env["ANDROID_SDK_ROOT"] == "/opt/android-sdk"


def test_bootstrap_per_profile():
    py_boot = coding_profiles.bootstrap("python")
    assert "test -x /usr/local/bin/python" in py_boot
    assert "cp -R /input/. /workspace/" in py_boot
    assert "touch /tmp/.dua-ready" in py_boot
    assert py_boot.endswith("exec sleep 3600")
    assert "/opt/dua-gradle-seed" not in py_boot
    assert "/opt/android-sdk" not in py_boot

    jvm_boot = coding_profiles.bootstrap("jvm")
    assert "test -x /opt/java/openjdk/bin/java" in jvm_boot
    assert "test -x /opt/java/openjdk/bin/javac" in jvm_boot
    assert "test -x /opt/gradle/bin/gradle" in jvm_boot
    assert "test -x /usr/local/bin/dua-gradle" in jvm_boot
    assert "cp -R /opt/dua-gradle-seed/. /cache/gradle/" in jvm_boot
    assert "/opt/android-sdk" not in jvm_boot

    android_boot = coding_profiles.bootstrap("android")
    assert "cp -R /opt/dua-gradle-seed/. /cache/gradle/" in android_boot
    assert "test -f /opt/android-sdk/platforms/android-35/android.jar" in android_boot
    assert "test -x /opt/android-sdk/build-tools/35.0.0/aapt2" in android_boot
