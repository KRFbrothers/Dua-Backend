"""Audit M3: adk_server starts gunicorn with ENGINE_CONCURRENCY request threads (default 8) plus probe headroom."""
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import pytest

import adk_server


def test_default_threads_is_8(monkeypatch):
    monkeypatch.delenv('ENGINE_CONCURRENCY', raising=False)
    assert adk_server.server_threads() == 8


@pytest.mark.parametrize('value,expected', [('1', 1), ('12', 12), ('1000', 1000), (' 6 ', 6), ('', 8)])
def test_engine_concurrency_env_sets_threads(value, expected):
    assert adk_server.server_threads({'ENGINE_CONCURRENCY': value}) == expected


@pytest.mark.parametrize('value', ['0', 'eight', '-1', '1001', '08', '0008', '8.5', '\u0663', '\uff18'])
def test_invalid_engine_concurrency_fails_startup(value):
    with pytest.raises(ValueError):
        adk_server.server_threads({'ENGINE_CONCURRENCY': value})


def test_gunicorn_threads_leave_headroom_for_health_probes():
    # Cloud Run sends at most ENGINE_CONCURRENCY requests; /healthz probes need a free thread on top of that.
    assert adk_server.PROBE_HEADROOM_THREADS >= 1
    assert adk_server.gunicorn_threads({}) == 8 + adk_server.PROBE_HEADROOM_THREADS
    assert adk_server.gunicorn_threads({'ENGINE_CONCURRENCY': '10'}) == 10 + adk_server.PROBE_HEADROOM_THREADS


def test_gunicorn_threads_rejects_invalid_concurrency():
    with pytest.raises(ValueError):
        adk_server.gunicorn_threads({'ENGINE_CONCURRENCY': '0'})


def test_gunicorn_command_uses_configured_threads(monkeypatch):
    launched = []
    monkeypatch.setattr(os, 'execvp', lambda executable, argv: launched.append(argv))
    monkeypatch.setenv('ENGINE_CONCURRENCY', '10')
    monkeypatch.delenv('K_SERVICE', raising=False)
    monkeypatch.delenv('ADK_PRODUCTION', raising=False)
    try:
        adk_server.main()
    except SystemExit:
        pass
    assert launched, 'gunicorn was not launched (startup checks failed?)'
    argv = launched[0]
    assert argv[argv.index('--threads') + 1] == '12', '10 request threads + 2 for health probes'
    assert argv[argv.index('--workers') + 1] == '1'


def test_procfile_uses_the_same_entry_point_as_the_dockerfile():
    # One source for the thread count: a Procfile with its own gunicorn --threads would drift from adk_server.py.
    root = Path(adk_server.__file__).resolve().parent
    assert (root / 'Procfile').read_text().strip() == 'web: python adk_server.py'
    assert 'CMD ["python", "adk_server.py"]' in (root / 'Dockerfile').read_text()


def test_adk_server_main_launches_gunicorn_without_importing_agent_modules():
    root = Path(adk_server.__file__).resolve().parent
    probe = textwrap.dedent("""
        import os
        import sys

        sys.path.insert(0, sys.argv[1])
        import adk_server

        launched = []
        os.execvp = lambda executable, argv: launched.append((executable, argv))
        adk_server.main()
        assert len(launched) == 1
        assert launched[0][0] == 'gunicorn'
        assert launched[0][1][-1] == 'wsgi:app'
        imported_agent = [
            name for name in sys.modules
            if name == 'dua_engine.agent' or name.startswith('dua_engine.agent.')
        ]
        assert not imported_agent, f'Unexpected agent imports before execvp: {imported_agent}'
    """)
    result = subprocess.run(
        [sys.executable, '-I', '-c', probe, str(root)],
        cwd=root,
        env={'PATH': os.defpath, 'PYTHONDONTWRITEBYTECODE': '1'},
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_dockerfile_precompiles_bytecode_before_disabling_bytecode_writes():
    root = Path(adk_server.__file__).resolve().parent
    dockerfile = (root / 'Dockerfile').read_text()
    pip_idx = dockerfile.index('python -m pip install')
    copy_idx = dockerfile.rindex('COPY --chown=dua:dua')
    compile_idx = dockerfile.index('python -m compileall -q /app')
    bytecode_idx = dockerfile.index('PYTHONDONTWRITEBYTECODE=1')
    user_idx = dockerfile.index('USER 10001:10001')

    assert pip_idx < copy_idx < compile_idx < bytecode_idx < user_idx
    assert 'chown -R dua:dua /app' in dockerfile[compile_idx:user_idx]
    assert 'HEALTHCHECK' in dockerfile and '/healthz' in dockerfile
    assert 'CMD ["python", "adk_server.py"]' in dockerfile
