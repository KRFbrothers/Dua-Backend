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
    # One source for the thread count and bind settings: both entrypoints share gunicorn.conf.py.
    root = Path(adk_server.__file__).resolve().parent
    assert (root / 'Procfile').read_text().strip() == 'web: gunicorn --config gunicorn.conf.py wsgi:app'
    assert 'CMD ["gunicorn", "--config", "gunicorn.conf.py", "wsgi:app"]' in (root / 'Dockerfile').read_text()


@pytest.mark.parametrize('value,expected', [('80', 80), ('8080', 8080), (' 9000 ', 9000), ('65535', 65535)])
def test_server_port_accepts_valid_ports(value, expected):
    assert adk_server.server_port({'PORT': value}) == expected


def test_server_port_defaults_to_8080():
    assert adk_server.server_port({}) == 8080


@pytest.mark.parametrize('value', ['', '0', '-1', '65536', '08080', 'abc', '80.5', '\u0668'])
def test_invalid_port_fails_startup(value):
    with pytest.raises(ValueError, match='Invalid PORT'):
        adk_server.server_port({'PORT': value})


def _exec_gunicorn_conf(env):
    root = Path(adk_server.__file__).resolve().parent
    conf_path = root / 'gunicorn.conf.py'
    probe = textwrap.dedent("""
        import json
        import runpy
        import sys

        ns = runpy.run_path(sys.argv[1])
        print(json.dumps({
            'bind': ns['bind'],
            'workers': ns['workers'],
            'threads': ns['threads'],
            'timeout': ns['timeout'],
        }))
    """)
    return subprocess.run(
        [sys.executable, '-I', '-c', probe, str(conf_path)],
        cwd=root,
        env={'PATH': os.defpath, 'PYTHONDONTWRITEBYTECODE': '1', **env},
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )


def test_gunicorn_conf_defaults_and_custom_env():
    import json

    default_res = _exec_gunicorn_conf({})
    assert default_res.returncode == 0, default_res.stdout + default_res.stderr
    assert json.loads(default_res.stdout) == {
        'bind': ':8080',
        'workers': 1,
        'threads': 8 + adk_server.PROBE_HEADROOM_THREADS,
        'timeout': 0,
    }

    custom_res = _exec_gunicorn_conf({'PORT': '9090', 'ENGINE_CONCURRENCY': '10'})
    assert custom_res.returncode == 0, custom_res.stdout + custom_res.stderr
    assert json.loads(custom_res.stdout) == {
        'bind': ':9090',
        'workers': 1,
        'threads': 10 + adk_server.PROBE_HEADROOM_THREADS,
        'timeout': 0,
    }


@pytest.mark.parametrize(
    'env',
    [
        {'PORT': '0'},
        {'PORT': '65536'},
        {'PORT': 'not-a-port'},
        {'PORT': ''},
        {'ENGINE_CONCURRENCY': '0'},
        {'ENGINE_CONCURRENCY': '1001'},
        {'ENGINE_CONCURRENCY': 'eight'},
    ],
)
def test_gunicorn_conf_rejects_invalid_env_before_binding(env):
    result = _exec_gunicorn_conf(env)
    assert result.returncode != 0
    assert 'ValueError' in result.stderr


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
    pkg_compile_idx = dockerfile.index('python -m compileall -q', pip_idx)
    copy_idx = dockerfile.rindex('COPY --chown=dua:dua')
    app_compile_idx = dockerfile.index('python -m compileall -q /app')
    bytecode_idx = dockerfile.index('PYTHONDONTWRITEBYTECODE=1')
    user_idx = dockerfile.index('USER 10001:10001')

    assert pip_idx < pkg_compile_idx < copy_idx < app_compile_idx < bytecode_idx < user_idx
    assert 'chown -R dua:dua /app' in dockerfile[app_compile_idx:user_idx]
    assert 'HEALTHCHECK' in dockerfile and '/healthz' in dockerfile
    assert 'CMD ["gunicorn", "--config", "gunicorn.conf.py", "wsgi:app"]' in dockerfile
