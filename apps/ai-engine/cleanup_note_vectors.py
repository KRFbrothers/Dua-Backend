"""One-time cleanup of semantic note vectors (`kind='note'`) in `dua_agent_documents` / `dua_agent_chunks`.

Keeps `kind='document'` reference documents untouched. Defaults to `--dry-run`.
"""
import argparse
import json
import sys


def cleanup_note_vectors(dry_run=True, engine_factory=None):
    from sqlalchemy import delete, func, inspect, select

    from dua_engine.agent import agent_documents, agent_store

    if not agent_store.database_url() and engine_factory is None:
        return {"skipped": True, "reason": "ADK_SESSION_DB_URL not set", "documents": 0, "chunks": 0}

    metadata, docs = agent_documents.tables()
    chunks = metadata.tables["dua_agent_chunks"]
    db = (engine_factory or agent_store.engine)()
    try:
        inspector = inspect(db)
        if not inspector.has_table(docs.name):
            return {"skipped": False, "documents": 0, "chunks": 0}
        note_ids_subq = select(docs.c.id).where(docs.c.kind == "note")
        if dry_run:
            with db.connect() as con:
                doc_count = con.execute(
                    select(func.count()).select_from(docs).where(docs.c.kind == "note")
                ).scalar_one()
                chunk_count = con.execute(
                    select(func.count()).select_from(chunks).where(chunks.c.document_id.in_(note_ids_subq))
                ).scalar_one()
            return {"skipped": False, "documents": int(doc_count), "chunks": int(chunk_count)}

        with db.begin() as con:
            note_ids = [row[0] for row in con.execute(note_ids_subq).all()]
            if not note_ids:
                return {"skipped": False, "documents": 0, "chunks": 0}
            chunk_res = con.execute(delete(chunks).where(chunks.c.document_id.in_(note_ids)))
            doc_res = con.execute(delete(docs).where(docs.c.id.in_(note_ids)))
            return {
                "skipped": False,
                "documents": int(doc_res.rowcount or 0),
                "chunks": int(chunk_res.rowcount or 0),
            }
    finally:
        if engine_factory is not None:
            db.dispose()
        else:
            agent_store.dispose_engines()


def main(argv=None):
    parser = argparse.ArgumentParser(description="Clean up legacy semantic note vectors (kind='note').")
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--dry-run", action="store_true", help="Print counts without deleting rows (default).")
    group.add_argument("--apply", action="store_true", help="Delete kind='note' rows and their chunks.")
    parser.add_argument("--json", action="store_true", help="Output result as JSON.")
    args = parser.parse_args(argv)
    dry_run = not args.apply
    result = cleanup_note_vectors(dry_run=dry_run)
    if args.json:
        print(json.dumps(result))
    else:
        verb = "[DRY RUN] Would delete" if dry_run else "Deleted"
        print(f"{verb} {result['documents']} kind='note' documents and {result['chunks']} chunks.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
