"""Shared hardened Docker CLI and container isolation helpers (standard library only).

Used by both the interactive automation terminal and the coding runner server so
every sandbox container enforces identical resource limits, CLI isolation, and
optional runsc runtime selection.
"""
import os
import shutil
import tempfile
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path

DOCKER_HOST_FLAG = "--host=unix:///var/run/docker.sock"
CLIENT_CONFIG_JSON = '{"auths":{},"proxies":{}}'
ALLOWED_RUNTIMES = ("", "runsc")
_MINIMAL_ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}


def cli_env() -> dict[str, str]:
    """Return a minimal environment for isolated Docker CLI invocations."""
    return dict(_MINIMAL_ENV)


def cli_prefix(config_dir: str | Path) -> list[str]:
    """Return isolated Docker CLI global flags pinning the local socket and config."""
    return [DOCKER_HOST_FLAG, "--config", str(config_dir)]


def cli_command(config_dir: str | Path, *args: str) -> list[str]:
    """Build a full isolated `docker` argv list."""
    return ["docker", *cli_prefix(config_dir), *args]


def write_client_config(directory: str | Path) -> Path:
    """Create a private (0700) Docker client config directory with empty auth/proxy config."""
    path = Path(directory)
    path.mkdir(mode=0o700, exist_ok=True)
    path.chmod(0o700)
    (path / "config.json").write_text(CLIENT_CONFIG_JSON, encoding="utf-8")
    return path


def create_client_config(prefix: str = "dua-docker-config-", parent: str | Path | None = None) -> Path:
    """Create a private temporary Docker client config directory."""
    created = tempfile.mkdtemp(prefix=prefix, dir=str(parent) if parent is not None else None)
    return write_client_config(created)


def cleanup_client_config(path: str | Path | None) -> None:
    """Best-effort removal of a temporary Docker client config directory."""
    if path is not None:
        shutil.rmtree(path, ignore_errors=True)


@contextmanager
def client_config_dir(prefix: str = "dua-docker-config-", parent: str | Path | None = None) -> Iterator[Path]:
    """Context manager yielding a private temporary Docker client config directory."""
    path = create_client_config(prefix=prefix, parent=parent)
    try:
        yield path
    finally:
        cleanup_client_config(path)


def validate_runtime(value: str | None = None) -> str:
    """Validate DUA_SANDBOX_RUNTIME (or an explicit value), allowing only '' or 'runsc'."""
    raw = os.environ.get("DUA_SANDBOX_RUNTIME", "") if value is None else value
    if not isinstance(raw, str):
        raise TypeError("DUA_SANDBOX_RUNTIME must be a string")
    runtime = raw.strip()
    if runtime not in ALLOWED_RUNTIMES:
        raise ValueError("DUA_SANDBOX_RUNTIME must be empty or 'runsc'")
    return runtime


def tmpfs_spec(target: str, size_mib: int, *, executable: bool = True, mode: str | None = "0700") -> str:
    """Build a hardened tmpfs mount specification with nosuid and nodev."""
    exec_opt = "exec" if executable else "noexec"
    spec = f"{target}:rw,{exec_opt},nosuid,nodev,size={size_mib * 1048576},uid=10001,gid=10001"
    if mode:
        spec += f",mode={mode}"
    return spec


def container_flags(
    *,
    name: str,
    label: str,
    cpus: float,
    memory_mib: int,
    pids: int,
    file_mib: int,
    entrypoint: str,
    workdir: str = "/workspace",
    runtime: str = "",
    nofile: int = 1024,
    stop_timeout: int | None = None,
    hostname: str | None = None,
    mounts: Sequence[str] = (),
    tmpfs: Sequence[str] = (),
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """Build hardened Docker container creation/run flags shared across sandboxes."""
    validated_runtime = validate_runtime(runtime)
    flags = [
        "--name", name,
        "--label", label,
        "--pull=never",
        "--network=none",
        "--ipc=none",
        "--read-only",
        "--user=10001:10001",
        "--init",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--cgroupns=private",
        f"--cpus={cpus}",
        f"--memory={memory_mib}m",
        f"--memory-swap={memory_mib}m",
        f"--pids-limit={pids}",
        f"--ulimit=nofile={nofile}:{nofile}",
        f"--ulimit=fsize={file_mib * 1048576}:{file_mib * 1048576}",
        "--ulimit=core=0:0",
        "--log-driver=none",
        "--no-healthcheck",
    ]
    if stop_timeout is not None:
        flags.append(f"--stop-timeout={stop_timeout}")
    if hostname is not None:
        flags.append(f"--hostname={hostname}")
    for mount in mounts:
        flags += ["--mount", mount]
    for spec in tmpfs:
        flags += ["--tmpfs", spec]
    flags += [f"--workdir={workdir}", f"--entrypoint={entrypoint}"]
    if env:
        for key, value in env.items():
            flags += ["--env", f"{key}={value}"]
    if validated_runtime:
        flags += ["--runtime", validated_runtime]
    return flags
