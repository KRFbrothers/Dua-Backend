"""Space Graph auto-link migration 202612300001 on a disposable local PostgreSQL (Supabase stubs, no project).

Opt-in like test_space_graph_sql.py: ADK_TEST_POSTGRES_URL must be a local administrator connection (CI's
google-cloud job sets it next to its pg17 service). The module creates ONE random database, applies the Space
prerequisites, the graph migrations and 202612290001, runs 202612300001 and its rollback twice each (AGENTS.md
4.12), checks the behaviour, and drops the database at the end. Skipped when the URL or psycopg is missing.
"""
import json
import os
import uuid
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import pytest

ROOT = Path(__file__).resolve().parents[3]
MIGRATIONS = ROOT / "supabase" / "migrations"
ROLLBACKS = ROOT / "supabase" / "rollbacks"
NAME = "202612300001_dua_space_autolink_same_chat"
UP = (MIGRATIONS / (NAME + ".sql")).read_text()
DOWN = (ROLLBACKS / (NAME + ".rollback.sql")).read_text()
PREREQUISITES = ("202611140002_dua_artifacts_memories.sql", "202611190003_dua_memories_scope.sql",
                 "202612070001_dua_artifacts_v2.sql", "202612080001_dua_memory_pages.sql",
                 "202612120001_dua_memory_versions.sql", "202612240001_dua_space_phase1.sql",
                 "202612250001_dua_space_graph.sql", "202612260001_dua_space_graph_timeout_live_prune.sql",
                 "202612290001_dua_memories_forget_source.sql")
OWNER_A = "aaaaaaaa-1111-4111-8111-111111111111"
OWNER_B = "bbbbbbbb-2222-4222-8222-222222222222"
CHAT_1 = "11111111-0000-4000-8000-000000000001"
CHAT_2 = "22222222-0000-4000-8000-000000000002"
CHAT_3 = "33333333-0000-4000-8000-000000000003"
CHAT_4 = "44444444-0000-4000-8000-000000000004"

STUB = """
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.uid() returns uuid language sql stable as $f$
  select coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                  (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'))::uuid
$f$;
grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
create table public.dua_conversations (id uuid primary key, owner_id uuid not null, unique (id, owner_id));
"""


def _local_admin():
    source = os.environ.get("ADK_TEST_POSTGRES_URL") or ""
    if not source:
        pytest.skip("Disposable local PostgreSQL not configured")
    psycopg = pytest.importorskip("psycopg")
    parts = urlsplit(source.replace("postgresql+asyncpg://", "postgresql://").replace("postgresql+psycopg://", "postgresql://"))
    assert parts.hostname in ("localhost", "127.0.0.1", "::1"), "Refuse non-local database integration tests"
    return psycopg, parts


@pytest.fixture(scope="module")
def db():
    psycopg, parts = _local_admin()
    from psycopg import sql
    name = "dua_space_autolink_" + uuid.uuid4().hex[:12]
    admin_url = urlunsplit(parts)
    with psycopg.connect(admin_url, autocommit=True) as con:
        con.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    target = urlunsplit(parts._replace(path="/" + name))
    try:
        with psycopg.connect(target, autocommit=True) as con:
            con.execute(STUB)
            for file in PREREQUISITES:
                con.execute((MIGRATIONS / file).read_text())
            con.execute(UP)
            con.execute(DOWN)
            con.execute(DOWN)
            con.execute(UP)
            con.execute(UP)
            con.execute("insert into auth.users (id, email) values (%s, 'a@example.test'), (%s, 'b@example.test')",
                        (OWNER_A, OWNER_B))
            for chat in (CHAT_1, CHAT_2, CHAT_3, CHAT_4):
                con.execute("insert into public.dua_conversations (id, owner_id) values (%s, %s)", (chat, OWNER_A))
        yield psycopg, target
    finally:
        with psycopg.connect(admin_url, autocommit=True) as con:
            con.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def admin(db, query, params=None):
    psycopg, target = db
    with psycopg.connect(target, autocommit=True) as con:
        cur = con.execute(query, params)
        return cur.fetchall() if cur.description else []


def as_user(db, owner, query, params=None):
    psycopg, target = db
    with psycopg.connect(target) as con, con.transaction():
        con.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"sub": owner, "role": "authenticated"}),))
        con.execute("set local role authenticated")
        cur = con.execute(query, params)
        return cur.fetchall() if cur.description else []


def artifact(db, owner, artifact_id, chat, minute, source="chat", deleted=False):
    """One dua_artifacts row; created_at is explicit so the order of items never depends on the clock."""
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms, source, "
              "conversation_id, created_at, deleted_at) values (%s, %s, %s, 'Document', 1, 1, %s, %s, "
              "timestamptz '2026-12-30 10:00+00' + make_interval(mins => %s), "
              "case when %s then now() end)", (owner, artifact_id, "Artifact " + artifact_id, source, chat, minute, deleted))


def memory(db, owner, memory_id, chat, minute, source_type="chat", deleted=False, forgotten=False):
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms, source_conversation_id, "
              "source_type, created_at, deleted_at, forgotten) values (%s, %s, %s, 1, 1, %s, %s, "
              "timestamptz '2026-12-30 10:00+00' + make_interval(mins => %s), case when %s then now() end, %s)",
          (owner, memory_id, "Memory " + memory_id, chat, source_type, minute, deleted, forgotten))


def edges(db, owner, kind="same_chat"):
    return {(r[0], r[1], r[2], r[3]) for r in admin(
        db, "select from_type, from_id, to_type, to_id from public.space_edges where owner_id = %s and kind = %s", (owner, kind))}


def count_of(db, table, column, owner, item):
    return admin(db, f"select connection_count from public.{table} where owner_id = %s and {column} = %s", (owner, item))[0][0]


def test_triggers_and_functions_exist_and_rollback_removes_them_but_keeps_links(db):
    names = {r[0] for r in admin(db, "select tgname from pg_trigger where not tgisinternal")}
    assert {"dua_artifacts_space_autolink", "dua_memories_space_autolink"} <= names
    for signature in ("public.space_autolink_chat(uuid, text, text, uuid, timestamptz)", "public.space_autolink_after_save()"):
        assert admin(db, "select prosecdef from pg_proc where oid = %s::regprocedure", (signature,))[0][0] is True
        for role in ("anon", "authenticated", "public"):
            assert admin(db, "select has_function_privilege(%s, %s, 'execute')", (role, signature))[0][0] is False
    artifact(db, OWNER_A, "rb_a1", CHAT_4, 0)
    artifact(db, OWNER_A, "rb_a2", CHAT_4, 1)
    assert edges(db, OWNER_A) >= {("artifact", "rb_a2", "artifact", "rb_a1")}
    admin(db, DOWN)
    admin(db, DOWN)
    names = {r[0] for r in admin(db, "select tgname from pg_trigger where not tgisinternal")}
    assert not {"dua_artifacts_space_autolink", "dua_memories_space_autolink"} & names
    assert admin(db, "select to_regprocedure('public.space_autolink_chat(uuid, text, text, uuid, timestamptz)')")[0][0] is None
    artifact(db, OWNER_A, "rb_a3", CHAT_4, 2)  # the save works and makes no link while the rollback is in place
    assert ("artifact", "rb_a2", "artifact", "rb_a1") in edges(db, OWNER_A)
    assert not any(e[1] == "rb_a3" for e in edges(db, OWNER_A))
    admin(db, UP)  # the backfill links the saved row now
    assert ("artifact", "rb_a3", "artifact", "rb_a2") in edges(db, OWNER_A)
    admin(db, UP)


def test_a_chat_save_links_to_the_five_newest_live_items_of_the_same_chat(db):
    for i in range(4):
        artifact(db, OWNER_A, f"n_a{i}", CHAT_1, i)
    memory(db, OWNER_A, "n_m0", CHAT_1, 10)
    memory(db, OWNER_A, "n_m1", CHAT_1, 11)  # six items before n_m2: n_m2 must skip the oldest one, n_a0
    memory(db, OWNER_A, "n_m2", CHAT_1, 12)
    new = edges(db, OWNER_A)
    mine = {e for e in new if e[1] == "n_m2"}
    assert mine == {("memory", "n_m2", "memory", "n_m1"), ("memory", "n_m2", "memory", "n_m0"),
                    ("memory", "n_m2", "artifact", "n_a3"), ("memory", "n_m2", "artifact", "n_a2"),
                    ("memory", "n_m2", "artifact", "n_a1")}, "the 5 newest, never n_a0, never itself"
    assert not any(e[1] == "n_a0" for e in new), "the first item of a chat links to nothing (older ones link to it)"
    assert all(e[1] != e[3] or e[0] != e[2] for e in new)
    # Degree upkeep still works: n_m2 has 5 links; n_a0 is linked from n_a1, n_a2, n_a3, n_m0 and n_m1 only.
    assert count_of(db, "dua_memories", "memory_id", OWNER_A, "n_m2") == 5
    assert count_of(db, "dua_artifacts", "artifact_id", OWNER_A, "n_a0") == 5
    kinds = {r[0] for r in admin(db, "select distinct kind from public.space_edges where owner_id = %s and from_id like 'n\\_%%'", (OWNER_A,))}
    assert kinds == {"same_chat"}
    assert admin(db, "select distinct weight from public.space_edges where from_id = 'n_m2'")[0][0] == 1


def test_other_chats_deleted_forgotten_manual_and_task_items_are_skipped(db):
    artifact(db, OWNER_A, "s_old", CHAT_2, 0)
    artifact(db, OWNER_A, "s_gone", CHAT_2, 1, deleted=True)
    memory(db, OWNER_A, "s_gone_m", CHAT_2, 2, deleted=True)
    memory(db, OWNER_A, "s_forgot", CHAT_2, 3, forgotten=True)
    artifact(db, OWNER_A, "s_other_chat", CHAT_3, 4)
    memory(db, OWNER_A, "s_live_m", CHAT_2, 5)
    artifact(db, OWNER_A, "s_new", CHAT_2, 20)
    assert {e for e in edges(db, OWNER_A) if e[1] == "s_new"} == {
        ("artifact", "s_new", "memory", "s_live_m"), ("artifact", "s_new", "artifact", "s_old")}
    # Not saved from a chat: no trigger work (manual artifact, task memory, no chat id).
    artifact(db, OWNER_A, "s_manual", CHAT_2, 21, source="manual")
    memory(db, OWNER_A, "s_task", CHAT_2, 22, source_type="task")
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms, source) "
              "values (%s, 's_nochat', 'x', 'Document', 1, 1, 'chat')", (OWNER_A,))
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms) values (%s, 's_plain', 'x', 1, 1)", (OWNER_A,))
    assert not any(e[1] in ("s_manual", "s_task", "s_nochat", "s_plain") for e in edges(db, OWNER_A))
    # A memory with a null source_type and a chat id counts as a chat save.
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms, source_conversation_id) "
              "values (%s, 's_null_type', 'x', 1, 1, %s)", (OWNER_A, CHAT_3))
    assert ("memory", "s_null_type", "artifact", "s_other_chat") in edges(db, OWNER_A)
    # Soft delete after the link keeps the edge row but the degree counts live ends only.
    admin(db, "update public.dua_artifacts set deleted_at = now() where owner_id = %s and artifact_id = 's_old'", (OWNER_A,))
    assert count_of(db, "dua_artifacts", "artifact_id", OWNER_A, "s_new") == 1


def test_owner_scope_never_links_across_owners(db):
    # Owner B's memory may name A's chat id (its foreign key is on the chat id only); it must never link to A's items.
    artifact(db, OWNER_A, "o_a1", CHAT_4, 100)
    memory(db, OWNER_B, "o_b1", CHAT_4, 101)
    memory(db, OWNER_B, "o_b2", CHAT_4, 102)
    assert not any(e[1].startswith("o_b") or e[3].startswith("o_b") for e in edges(db, OWNER_A))
    assert edges(db, OWNER_B) == {("memory", "o_b2", "memory", "o_b1")}
    assert admin(db, "select count(*) from public.space_edges where owner_id = %s and (from_id like 'o_a%%' or to_id like 'o_a%%')",
                 (OWNER_B,))[0][0] == 0


def test_the_linker_is_idempotent_has_no_self_link_and_no_reverse_duplicate(db):
    artifact(db, OWNER_A, "i_a1", CHAT_1, 200)
    artifact(db, OWNER_A, "i_a2", CHAT_1, 201)
    before = edges(db, OWNER_A)
    for _ in range(2):
        assert admin(db, "select public.space_autolink_chat(%s, 'artifact', 'i_a2', %s, null)", (OWNER_A, CHAT_1))[0][0] == 0
    assert edges(db, OWNER_A) == before
    assert admin(db, "select count(*) from public.space_edges where owner_id = %s and kind = 'same_chat' and "
                     "from_id = 'i_a2' and to_id = 'i_a2'", (OWNER_A,))[0][0] == 0
    # The older item asking now must not add the reverse of an existing link.
    admin(db, "select public.space_autolink_chat(%s, 'artifact', 'i_a1', %s, null)", (OWNER_A, CHAT_1))
    assert ("artifact", "i_a1", "artifact", "i_a2") not in edges(db, OWNER_A)
    assert admin(db, "select public.space_autolink_chat(%s, 'artifact', 'missing', %s, null)", (OWNER_A, CHAT_1))[0][0] == 0
    assert admin(db, "select public.space_autolink_chat(%s, 'page', 'i_a2', %s, null)", (OWNER_A, CHAT_1))[0][0] == 0


def test_a_failed_link_never_fails_the_save(db):
    admin(db, "alter table public.space_edges add constraint autolink_boom check (kind <> 'same_chat') not valid")
    try:
        artifact(db, OWNER_A, "f_a1", CHAT_2, 300)
        artifact(db, OWNER_A, "f_a2", CHAT_2, 301)  # the insert itself succeeds although the link insert fails
        memory(db, OWNER_A, "f_m1", CHAT_2, 302)
    finally:
        admin(db, "alter table public.space_edges drop constraint autolink_boom")
    assert admin(db, "select count(*) from public.dua_artifacts where artifact_id in ('f_a1', 'f_a2')")[0][0] == 2
    assert admin(db, "select count(*) from public.dua_memories where memory_id = 'f_m1'")[0][0] == 1
    assert not any(e[1] in ("f_a2", "f_m1") for e in edges(db, OWNER_A))


def test_the_owner_token_save_links_and_the_owner_cannot_call_the_linker(db):
    psycopg, _ = db
    row = ("insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms, source, conversation_id) "
           "values (%s, %s, 'x', 'Document', 1, 1, 'chat', %s)")
    as_user(db, OWNER_A, row, (OWNER_A, "r_a1", CHAT_3))
    as_user(db, OWNER_A, row, (OWNER_A, "r_a2", CHAT_3))  # RLS insert as the authenticated owner, like the engine tools
    assert ("artifact", "r_a2", "artifact", "r_a1") in edges(db, OWNER_A)
    assert as_user(db, OWNER_A, "select count(*) from public.space_edges where from_id = 'r_a2'")[0][0] >= 1
    assert as_user(db, OWNER_B, "select count(*) from public.space_edges where from_id = 'r_a2'")[0][0] == 0
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        as_user(db, OWNER_A, "select public.space_autolink_chat(%s, 'artifact', 'r_a2', %s, null)", (OWNER_A, CHAT_3))


def test_the_backfill_links_each_existing_item_to_up_to_five_older_ones_and_is_safe_to_rerun(db):
    chat = "55555555-0000-4000-8000-000000000005"
    admin(db, "insert into public.dua_conversations (id, owner_id) values (%s, %s)", (chat, OWNER_A))
    admin(db, DOWN)
    for i in range(7):
        artifact(db, OWNER_A, f"b_a{i}", chat, 400 + i)
    artifact(db, OWNER_A, "b_manual", chat, 500, source="manual")
    assert not any(e[1].startswith("b_") for e in edges(db, OWNER_A))
    admin(db, UP)
    after = edges(db, OWNER_A)
    assert {e for e in after if e[1] == "b_a6"} == {("artifact", "b_a6", "artifact", f"b_a{i}") for i in (1, 2, 3, 4, 5)}
    assert {e[3] for e in after if e[1] == "b_a1"} == {"b_a0"} and not any(e[1] == "b_a0" for e in after)
    assert not any(e[1] == "b_manual" for e in after), "a manual artifact is not backfilled (but it can be a target)"
    admin(db, UP)
    assert edges(db, OWNER_A) == after
