"""Offline unit tests for scripts/cleanup_note_vectors.py using SQLite."""
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def _seed_db(tmp_path):
    pytest.importorskip("sqlalchemy")
    from sqlalchemy import create_engine

    from dua_engine.agent import agent_documents

    url = "sqlite:///" + str(tmp_path / "docs.sqlite")
    metadata, docs = agent_documents.tables()
    chunks = metadata.tables["dua_agent_chunks"]
    engine = create_engine(url)
    metadata.create_all(engine)
    with engine.begin() as con:
        con.execute(docs.insert(), [
            {"id": "note-1", "owner": "u1", "name": "Note 1", "kind": "note", "space": "vertex:e:768", "chunks": 2},
            {"id": "doc-1", "owner": "u1", "name": "Manual.pdf", "kind": "document", "space": "vertex:e:768", "chunks": 1},
        ])
        con.execute(chunks.insert(), [
            {"document_id": "note-1", "position": 0, "owner": "u1", "space": "vertex:e:768", "text": "n0", "embedding": [1.0, 0.0]},
            {"document_id": "note-1", "position": 1, "owner": "u1", "space": "vertex:e:768", "text": "n1", "embedding": [0.0, 1.0]},
            {"document_id": "doc-1", "position": 0, "owner": "u1", "space": "vertex:e:768", "text": "manual", "embedding": [1.0, 1.0]},
        ])
    engine.dispose()
    return lambda: create_engine(url)


def test_cleanup_note_vectors_dry_run_counts_and_apply_keeps_documents(tmp_path):
    pytest.importorskip("sqlalchemy")
    from sqlalchemy import select

    import cleanup_note_vectors
    from dua_engine.agent import agent_documents

    factory = _seed_db(tmp_path)
    dry = cleanup_note_vectors.cleanup_note_vectors(dry_run=True, engine_factory=factory)
    assert dry == {"skipped": False, "documents": 1, "chunks": 2}

    applied = cleanup_note_vectors.cleanup_note_vectors(dry_run=False, engine_factory=factory)
    assert applied == {"skipped": False, "documents": 1, "chunks": 2}

    _, docs = agent_documents.tables()
    db = factory()
    try:
        with db.connect() as con:
            remaining = [dict(r) for r in con.execute(select(docs.c.id, docs.c.kind)).mappings()]
    finally:
        db.dispose()
    assert remaining == [{"id": "doc-1", "kind": "document"}]
