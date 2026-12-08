"""Audit M3: adk_server starts gunicorn with ENGINE_CONCURRENCY threads (default 8)."""
import os

import pytest

import adk_server


def test_default_threads_is_8(monkeypatch):
    monkeypatch.delenv('ENGINE_CONCURRENCY', raising=False)
    assert adk_server.server_threads() == 8


@pytest.mark.parametrize('value,expected', [('1', 1), ('12', 12), ('1000', 1000), (' 6 ', 6), ('', 8)])
def test_engine_concurrency_env_sets_threads(value, expected):
    assert adk_server.server_threads({'ENGINE_CONCURRENCY': value}) == expected


@pytest.mark.parametrize('value', ['0', 'eight', '-1', '1001'])
def test_invalid_engine_concurrency_fails_startup(value):
    with pytest.raises(ValueError):
        adk_server.server_threads({'ENGINE_CONCURRENCY': value})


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
    assert argv[argv.index('--threads') + 1] == '10'
    assert argv[argv.index('--workers') + 1] == '1'
