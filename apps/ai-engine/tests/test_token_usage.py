"""The daily Agent token count is saved in dua_adk.owner_usage, and a failed save is logged without owner data."""
import logging
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as engine
from dua_engine.agent import agent_store
from dua_engine.core import token_usage

OWNER = "11111111-1111-4111-8111-111111111111"
STRANGER = "22222222-2222-4222-8222-222222222222"
TABLE = "CREATE TABLE dua_adk.owner_usage (owner TEXT, day TEXT, tokens BIGINT, PRIMARY KEY (owner, day))"


@pytest.fixture(autouse=True)
def _fresh(monkeypatch, tmp_path):
    pytest.importorskip("sqlalchemy")
    agent_store.dispose_engines()
    monkeypatch.setattr(engine, "_TOKEN_USAGE", {})
    monkeypatch.setattr(token_usage, "_durable_failed", False)
    monkeypatch.setattr(token_usage, "_usage_day", lambda: "2026-12-25")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "main.sqlite"))
    yield
    agent_store.dispose_engines()


def _attach(tmp_path, create=True):
    """A real SQL database with a dua_adk schema (SQLite attaches one per connection)."""
    from sqlalchemy import event, text

    db = agent_store.engine()

    @event.listens_for(db, "connect")
    def attach(connection, _record):
        connection.execute("ATTACH DATABASE ? AS dua_adk", (str(tmp_path / "adk.sqlite"),))

    if create:
        with db.begin() as con:
            con.execute(text(TABLE))
    return db


def _warnings(caplog):
    return [r.getMessage() for r in caplog.records if "daily token count" in r.getMessage()]


def test_count_survives_a_new_instance(tmp_path, caplog):
    _attach(tmp_path)
    with caplog.at_level(logging.WARNING):
        assert token_usage.tokens_used_today(OWNER) == 0
        token_usage.add_tokens(OWNER, 700)
        token_usage.add_tokens(OWNER, 300)
        assert engine._TOKEN_USAGE == {}  # saved, so nothing waits in memory
        assert token_usage.tokens_used_today(OWNER) == 1000
        assert token_usage.tokens_used_today(STRANGER) == 0
    assert _warnings(caplog) == []


def test_count_starts_again_on_the_next_day(tmp_path, monkeypatch):
    _attach(tmp_path)
    token_usage.add_tokens(OWNER, 700)
    monkeypatch.setattr(token_usage, "_usage_day", lambda: "2026-12-26")
    assert token_usage.tokens_used_today(OWNER) == 0


def test_missing_table_counts_in_memory_and_warns_once_without_the_owner(tmp_path, caplog):
    _attach(tmp_path, create=False)
    with caplog.at_level(logging.WARNING):
        token_usage.add_tokens(OWNER, 700)
        token_usage.add_tokens(OWNER, 300)
        assert token_usage.tokens_used_today(OWNER) == 1000
    lines = _warnings(caplog)
    assert len(lines) == 1
    assert "202701100001_dua_adk_owner_usage" in lines[0]
    assert OWNER not in caplog.text and "700" not in lines[0]


def test_tokens_that_could_not_be_saved_still_count_after_recovery(tmp_path, caplog):
    from sqlalchemy import text

    db = _attach(tmp_path, create=False)
    with caplog.at_level(logging.WARNING):
        token_usage.add_tokens(OWNER, 700)
        with db.begin() as con:
            con.execute(text(TABLE))
        token_usage.add_tokens(OWNER, 300)
        assert token_usage.tokens_used_today(OWNER) == 1000
        with db.begin() as con:
            con.execute(text("DROP TABLE dua_adk.owner_usage"))
        token_usage.tokens_used_today(OWNER)
    assert len(_warnings(caplog)) == 2  # a new failure after a recovery is reported again


def test_no_database_counts_in_memory_quietly(monkeypatch, caplog):
    monkeypatch.delenv("ADK_SESSION_DB_URL")
    with caplog.at_level(logging.WARNING):
        token_usage.add_tokens(OWNER, 42)
        assert token_usage.tokens_used_today(OWNER) == 42
    assert _warnings(caplog) == []
