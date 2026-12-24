"""Stop migration 202701090003 on a disposable local PostgreSQL (Supabase stubs, no project).

Opt-in like test_space_autolink_sql.py: ADK_TEST_POSTGRES_URL must be a local administrator connection. The
module creates ONE random database, applies the conversation migration, runs 202701090003 and its rollback
twice each (AGENTS.md 4.12), checks owner and stranger, and drops the database at the end.
"""
import uuid
from urllib.parse import urlunsplit

import pytest
from test_space_autolink_sql import CHAT_1, MIGRATIONS, OWNER_A, OWNER_B, ROLLBACKS, STUB, _local_admin, admin, as_user

NAME = "202701090003_dua_conversation_stopped_run"
RUN = "99999999-0000-4000-8000-000000000001"


@pytest.fixture(scope="module")
def db():
    psycopg, parts = _local_admin()
    from psycopg import sql
    name = "dua_stopped_run_" + uuid.uuid4().hex[:12]
    admin_url = urlunsplit(parts)
    up = (MIGRATIONS / (NAME + ".sql")).read_text(encoding="utf-8")
    down = (ROLLBACKS / (NAME + ".rollback.sql")).read_text(encoding="utf-8")
    with psycopg.connect(admin_url, autocommit=True) as con:
        con.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    target = urlunsplit(parts._replace(path="/" + name))
    try:
        with psycopg.connect(target, autocommit=True) as con:
            # The stub's bare dua_conversations gives way to the real table, grants and policies.
            con.execute(STUB + "drop table public.dua_conversations;")
            con.execute((MIGRATIONS / "202611190001_dua_conversations_messages.sql").read_text(encoding="utf-8"))
            for script in (up, down, down, up, up):
                con.execute(script)
            con.execute("insert into auth.users (id, email) values (%s, 'a@example.test'), (%s, 'b@example.test')",
                        (OWNER_A, OWNER_B))
            con.execute("insert into public.dua_conversations (id, owner_id) values (%s, %s)", (CHAT_1, OWNER_A))
        yield psycopg, target
    finally:
        with psycopg.connect(admin_url, autocommit=True) as con:
            con.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def test_only_the_owner_can_stop_a_run_and_read_it(db):
    stop = "update public.dua_conversations set stopped_run_id = %s where id = %s returning id"
    read = "select stopped_run_id from public.dua_conversations where id = %s"
    assert as_user(db, OWNER_B, stop, (RUN, CHAT_1)) == []
    assert as_user(db, OWNER_B, read, (CHAT_1,)) == []
    assert admin(db, read, (CHAT_1,)) == [(None,)]
    assert len(as_user(db, OWNER_A, stop, (RUN, CHAT_1))) == 1
    assert as_user(db, OWNER_A, read, (CHAT_1,)) == [(uuid.UUID(RUN),)]
