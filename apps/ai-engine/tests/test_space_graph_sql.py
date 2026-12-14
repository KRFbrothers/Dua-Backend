"""Space Graph migrations 202612250001 and 202612260001 on a disposable local PostgreSQL (Supabase stubs, no project).

Opt-in like test_adk_postgres.py: ADK_TEST_POSTGRES_URL must be a local administrator connection (CI's
google-cloud job sets it next to its pg17 service). The module creates ONE random database, applies the
Space prerequisites plus 202612250001, runs the rollback twice and the migration twice more (AGENTS.md
4.12), then does the same with 202612260001 (graph timeout, tie-breaker, live-only prune caps), checks behaviour as the Supabase "authenticated" role with request.jwt.claims, and drops the
database at the end. Skipped when the URL or psycopg is missing (the Flask-only CI run).
"""
import json
import os
import uuid
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import pytest

ROOT = Path(__file__).resolve().parents[3]
MIGRATIONS = ROOT / "supabase" / "migrations"
UP = (MIGRATIONS / "202612250001_dua_space_graph.sql").read_text()
DOWN = (ROOT / "supabase" / "rollbacks" / "202612250001_dua_space_graph.rollback.sql").read_text()
FIXES = "202612260001_dua_space_graph_timeout_live_prune"
FIXES_UP = (MIGRATIONS / (FIXES + ".sql")).read_text()
FIXES_DOWN = (ROOT / "supabase" / "rollbacks" / (FIXES + ".rollback.sql")).read_text()
# The files that shape dua_artifacts / dua_memories as the graph migration expects (no other table).
PREREQUISITES = ("202611140002_dua_artifacts_memories.sql", "202612070001_dua_artifacts_v2.sql",
                 "202612080001_dua_memory_pages.sql", "202612120001_dua_memory_versions.sql",
                 "202612240001_dua_space_phase1.sql")
OWNER_A = "aaaaaaaa-1111-4111-8111-111111111111"
OWNER_B = "bbbbbbbb-2222-4222-8222-222222222222"
OWNER_C = "cccccccc-3333-4333-8333-333333333333"
OWNER_D = "dddddddd-4444-4444-8444-444444444444"

# Just enough of Supabase: the three API roles, auth.users and auth.uid() reading request.jwt.claims,
# and the dua_conversations key that 202612070001's foreign key points at.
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
    name = "dua_space_graph_" + uuid.uuid4().hex[:12]
    admin = urlunsplit(parts)
    with psycopg.connect(admin, autocommit=True) as con:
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
            con.execute(FIXES_UP)
            con.execute(FIXES_DOWN)
            con.execute(FIXES_DOWN)
            con.execute(FIXES_UP)
            con.execute(FIXES_UP)
            con.execute("insert into auth.users (id, email) values (%s, 'a@example.test'), (%s, 'b@example.test'), "
                        "(%s, 'c@example.test'), (%s, 'd@example.test')", (OWNER_A, OWNER_B, OWNER_C, OWNER_D))
        yield psycopg, target
    finally:
        with psycopg.connect(admin, autocommit=True) as con:
            con.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(name)))


def admin(db, query, params=None):
    psycopg, target = db
    with psycopg.connect(target, autocommit=True) as con:
        cur = con.execute(query, params)
        return cur.fetchall() if cur.description else []


def as_user(db, owner, query, params=None):
    """One statement as Supabase's authenticated role for owner (RLS and auth.uid() apply)."""
    psycopg, target = db
    with psycopg.connect(target) as con, con.transaction():
        con.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"sub": owner, "role": "authenticated"}),))
        con.execute("set local role authenticated")
        cur = con.execute(query, params)
        return cur.fetchall() if cur.description else []


def seed(db, owner, artifacts=(), memories=()):
    for artifact_id in artifacts:
        admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms) "
                  "values (%s, %s, %s, 'Document', 1, 1)", (owner, artifact_id, "Artifact " + artifact_id))
    for memory_id in memories:
        admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms) "
                  "values (%s, %s, %s, 1, 1)", (owner, memory_id, "Memory " + memory_id))


def link(db, owner, from_type, from_id, to_type, to_id, kind="related", weight: float = 1):
    as_user(db, owner, "insert into public.space_edges (owner_id, from_type, from_id, to_type, to_id, kind, weight) "
                       "values (%s, %s, %s, %s, %s, %s, %s)", (owner, from_type, from_id, to_type, to_id, kind, weight))


def counts(db, owner, *nodes):
    out = {}
    for node_type, node_id in nodes:
        table, column = ("dua_artifacts", "artifact_id") if node_type == "artifact" else ("dua_memories", "memory_id")
        out[node_id] = admin(db, f"select connection_count, updated_at from public.{table} where owner_id = %s and {column} = %s",
                             (owner, node_id))[0]
    return out


def graph(db, owner, focus_type, focus_id, depth=2, max_nodes=300, owner_arg=None):
    return as_user(db, owner, "select id, node_type, label, degree, node_depth, total_nodes "
                              "from public.space_graph(%s, %s, %s, %s, %s)",
                   (owner_arg or owner, focus_type, focus_id, depth, max_nodes))


def test_migration_reapplies_after_a_double_rollback_and_sets_the_function_timeout(db):
    assert admin(db, "select to_regclass('public.space_edges') is not null")[0][0]
    config, volatility, definer = admin(db, "select proconfig, provolatile, prosecdef from pg_proc "
                                            "where oid = 'public.space_graph_view(text, integer, integer)'::regprocedure")[0]
    assert "statement_timeout=3000ms" in config and volatility == "s" and definer is False
    # 202612260001: the direct RPC entry point carries the same bound as the view.
    config, volatility, definer = admin(db, "select proconfig, provolatile, prosecdef from pg_proc where oid = "
                                            "'public.space_graph(uuid, text, text, integer, integer)'::regprocedure")[0]
    assert "statement_timeout=3000ms" in config and volatility == "s" and definer is False
    assert admin(db, "select relrowsecurity from pg_class where oid = 'public.space_edges'::regclass")[0][0]
    names = {row[0] for row in admin(db, "select tgname from pg_trigger where not tgisinternal")}
    assert {"trg_space_edges_degree", "dua_artifacts_space_edges_forget", "dua_memories_space_edges_forget",
            "dua_artifacts_space_visibility", "dua_memories_space_visibility"} <= names


def test_polymorphic_links_count_degree_without_moving_updated_at_or_versions(db):
    seed(db, OWNER_A, artifacts=["p_a1"], memories=["p_m1", "p_m2"])
    before = counts(db, OWNER_A, ("artifact", "p_a1"), ("memory", "p_m1"), ("memory", "p_m2"))
    link(db, OWNER_A, "artifact", "p_a1", "memory", "p_m1")
    link(db, OWNER_A, "artifact", "p_a1", "memory", "p_m1", kind="cites")
    link(db, OWNER_A, "memory", "p_m1", "memory", "p_m2", kind="supports", weight=2.5)
    link(db, OWNER_A, "memory", "p_m2", "artifact", "p_a1")
    after = counts(db, OWNER_A, ("artifact", "p_a1"), ("memory", "p_m1"), ("memory", "p_m2"))
    assert {k: v[0] for k, v in after.items()} == {"p_a1": 3, "p_m1": 3, "p_m2": 2}
    assert all(after[k][1] == before[k][1] for k in after), "a degree change must not move updated_at"
    assert admin(db, "select count(*) from public.dua_memory_versions where owner_id = %s", (OWNER_A,))[0][0] == 0
    # A kind/weight-only update keeps the degree; an endpoint move recounts both old and new ends.
    as_user(db, OWNER_A, "update public.space_edges set weight = 9 where from_id = 'p_m1' and to_id = 'p_m2'")
    as_user(db, OWNER_A, "update public.space_edges set to_id = 'p_m2' where from_id = 'p_a1' and kind = 'cites'")
    assert {k: v[0] for k, v in counts(db, OWNER_A, ("artifact", "p_a1"), ("memory", "p_m1"), ("memory", "p_m2")).items()} == \
        {"p_a1": 3, "p_m1": 2, "p_m2": 3}


def test_graph_is_cycle_safe_ordered_and_depth_limited(db):
    seed(db, OWNER_A, artifacts=["g_a1"], memories=["g_m1", "g_m2", "g_m3", "g_m4"])
    # A dense cycle (a1-m1-m2-a1, plus m1-m3, m3-a1) and a tail m3-m4.
    for pair in (("artifact", "g_a1", "memory", "g_m1"), ("memory", "g_m1", "memory", "g_m2"),
                 ("memory", "g_m2", "artifact", "g_a1"), ("memory", "g_m1", "memory", "g_m3"),
                 ("memory", "g_m3", "artifact", "g_a1"), ("memory", "g_m3", "memory", "g_m4")):
        link(db, OWNER_A, *pair)
    rows = graph(db, OWNER_A, "artifact", "g_a1", depth=3)
    assert rows[0][:2] == ("g_a1", "artifact") and rows[0][4] == 0, "the focus comes first"
    assert {r[0]: r[4] for r in rows} == {"g_a1": 0, "g_m1": 1, "g_m2": 1, "g_m3": 1, "g_m4": 2}
    assert all(r[5] == 5 for r in rows)
    degrees = [r[3] for r in rows[1:]]
    assert degrees == sorted(degrees, reverse=True), "then degree desc"
    assert [r[0] for r in graph(db, OWNER_A, "artifact", "g_a1", depth=0)] == ["g_a1"]
    assert {r[0] for r in graph(db, OWNER_A, "artifact", "g_a1", depth=1)} == {"g_a1", "g_m1", "g_m2", "g_m3"}
    capped = graph(db, OWNER_A, "memory", "g_m4", depth=3, max_nodes=2)
    assert capped[0][0] == "g_m4" and len(capped) == 2 and capped[0][5] == 5
    assert graph(db, OWNER_A, "memory", "missing", depth=2) == []
    psycopg, _ = db
    with pytest.raises(psycopg.errors.InvalidParameterValue):
        graph(db, OWNER_A, "artifact", "g_a1", depth=4)


def test_owner_isolation_on_graph_and_links(db):
    psycopg, _ = db
    seed(db, OWNER_A, artifacts=["i_a1"], memories=["i_m1"])
    seed(db, OWNER_B, memories=["i_b1", "i_b2"])
    link(db, OWNER_A, "artifact", "i_a1", "memory", "i_m1")
    link(db, OWNER_B, "memory", "i_b1", "memory", "i_b2")
    # A client-supplied owner is never trusted.
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        graph(db, OWNER_A, "memory", "i_b1", owner_arg=OWNER_B)
    assert graph(db, OWNER_B, "artifact", "i_a1") == []
    view = as_user(db, OWNER_B, "select public.space_graph_view(%s, 2, 300)", ("artifact:i_a1",))[0][0]
    assert view == {"nodes": [], "edges": [], "total_nodes": 0}
    assert as_user(db, OWNER_B, "select count(*) from public.space_edges where owner_id = %s", (OWNER_A,))[0][0] == 0
    with pytest.raises(psycopg.errors.ForeignKeyViolation):  # B's own row pointing at A's nodes
        link(db, OWNER_B, "artifact", "i_a1", "memory", "i_m1", kind="probe")
    with pytest.raises(psycopg.errors.InsufficientPrivilege):  # forging A as the owner (RLS)
        as_user(db, OWNER_B, "insert into public.space_edges (owner_id, from_type, from_id, to_type, to_id) "
                             "values (%s, 'artifact', 'i_a1', 'memory', 'i_m1')", (OWNER_A,))
    assert as_user(db, OWNER_B, "delete from public.space_edges where owner_id = %s returning 1", (OWNER_A,)) == []
    assert counts(db, OWNER_A, ("artifact", "i_a1"))["i_a1"][0] == 1


def test_graph_view_json_edges_are_internal_focus_first_and_capped_at_601(db):
    ids = [f"c_m{i:02d}" for i in range(40)]
    seed(db, OWNER_A, memories=ids)
    admin(db, "insert into public.space_edges (owner_id, from_type, from_id, to_type, to_id, kind, weight) "
              "select %s, 'memory', x, 'memory', y, 'related', 1 from unnest(%s::text[]) x, unnest(%s::text[]) y where x < y",
          (OWNER_A, ids, ids))
    seed(db, OWNER_A, memories=["c_far"])
    link(db, OWNER_A, "memory", "c_m39", "memory", "c_far")  # depth 2 from c_m00: not shown at depth 1
    view = as_user(db, OWNER_A, "select public.space_graph_view(%s, 1, 300)", ("memory:c_m00",))[0][0]
    shown = {n["id"] for n in view["nodes"]}
    assert view["nodes"][0]["id"] == "c_m00" and len(shown) == 40 and view["total_nodes"] == 40
    assert len(view["edges"]) == 601, "780 internal links, capped at 601"
    assert all(e["from_id"] in shown and e["to_id"] in shown for e in view["edges"]), "no dangling edge"
    touches = ["c_m00" in (e["from_id"], e["to_id"]) for e in view["edges"]]
    assert touches[:39] == [True] * 39 and not any(touches[39:]), "links touching the focus come first"
    small = as_user(db, OWNER_A, "select public.space_graph_view(%s, 1, 1)", ("memory:c_m00",))[0][0]
    assert [n["id"] for n in small["nodes"]] == ["c_m00"] and small["edges"] == [] and small["total_nodes"] == 40
    assert as_user(db, OWNER_A, "select public.space_graph_view('nope', 1, 5)")[0][0]["nodes"] == []


def test_hard_delete_removes_orphan_links_and_recounts_neighbours(db):
    seed(db, OWNER_A, artifacts=["d_a1"], memories=["d_m1", "d_m2"])
    link(db, OWNER_A, "artifact", "d_a1", "memory", "d_m1")
    link(db, OWNER_A, "memory", "d_m1", "memory", "d_m2")
    before = counts(db, OWNER_A, ("artifact", "d_a1"), ("memory", "d_m2"))
    admin(db, "delete from public.dua_memories where owner_id = %s and memory_id = 'd_m1'", (OWNER_A,))
    assert admin(db, "select count(*) from public.space_edges where owner_id = %s and 'd_m1' in (from_id, to_id)", (OWNER_A,))[0][0] == 0
    after = counts(db, OWNER_A, ("artifact", "d_a1"), ("memory", "d_m2"))
    assert after["d_a1"][0] == 0 and after["d_m2"][0] == 0
    assert all(after[k][1] == before[k][1] for k in after)


def test_soft_delete_hides_the_node_and_recounts_both_ways(db):
    psycopg, _ = db
    seed(db, OWNER_A, artifacts=["s_a1"], memories=["s_m1", "s_m2"])
    link(db, OWNER_A, "artifact", "s_a1", "memory", "s_m1")
    link(db, OWNER_A, "memory", "s_m1", "memory", "s_m2")
    kept = counts(db, OWNER_A, ("memory", "s_m1"))["s_m1"][1]
    admin(db, "update public.dua_memories set deleted_at = now() where owner_id = %s and memory_id = 's_m2'", (OWNER_A,))
    now = counts(db, OWNER_A, ("memory", "s_m1"), ("memory", "s_m2"))
    assert now["s_m1"][0] == 1 and now["s_m2"][0] == 0 and now["s_m1"][1] == kept
    assert {r[0] for r in graph(db, OWNER_A, "artifact", "s_a1", depth=3)} == {"s_a1", "s_m1"}
    assert graph(db, OWNER_A, "memory", "s_m2") == []
    with pytest.raises(psycopg.errors.ForeignKeyViolation):
        link(db, OWNER_A, "artifact", "s_a1", "memory", "s_m2")
    admin(db, "update public.dua_memories set deleted_at = null where owner_id = %s and memory_id = 's_m2'", (OWNER_A,))
    back = counts(db, OWNER_A, ("memory", "s_m1"), ("memory", "s_m2"))
    assert back["s_m1"][0] == 2 and back["s_m2"][0] == 1


def test_link_checks(db):
    psycopg, _ = db
    seed(db, OWNER_A, artifacts=["k_a1"], memories=["k_m1"])
    with pytest.raises(psycopg.errors.CheckViolation):
        link(db, OWNER_A, "memory", "k_m1", "memory", "k_m1")
    for weight in (0, -1, float("nan"), float("inf")):
        with pytest.raises(psycopg.errors.CheckViolation):
            link(db, OWNER_A, "artifact", "k_a1", "memory", "k_m1", weight=weight)
    with pytest.raises(psycopg.errors.CheckViolation):
        link(db, OWNER_A, "page", "k_a1", "memory", "k_m1")
    link(db, OWNER_A, "artifact", "k_a1", "memory", "k_m1")
    with pytest.raises(psycopg.errors.UniqueViolation):
        link(db, OWNER_A, "artifact", "k_a1", "memory", "k_m1")



# ---------------------------------------------------------------- 202612260001
def proc(db, signature):
    config, source = admin(db, "select proconfig, prosrc from pg_proc where oid = %s::regprocedure", (signature,))[0]
    return config or [], source


def test_fixes_rollback_restores_the_old_bodies_and_the_migration_reapplies(db):
    admin(db, FIXES_DOWN)
    config, source = proc(db, "public.space_graph(uuid, text, text, integer, integer)")
    assert not any(c.startswith("statement_timeout") for c in config) and "k.nid desc, k.t" not in source
    assert "deleted_at" not in proc(db, "public.dua_artifacts_prune()")[1]
    assert "deleted_at" not in proc(db, "public.dua_memories_prune()")[1]
    assert admin(db, "select has_function_privilege('authenticated', "
                     "'public.space_graph(uuid, text, text, integer, integer)', 'execute')")[0][0]
    admin(db, FIXES_UP)
    config, source = proc(db, "public.space_graph(uuid, text, text, integer, integer)")
    assert "statement_timeout=3000ms" in config and "k.nid desc, k.t" in source
    assert "deleted_at is null" in proc(db, "public.dua_artifacts_prune()")[1]
    assert "deleted_at is null" in proc(db, "public.dua_memories_prune()")[1]
    for role, allowed in (("authenticated", True), ("service_role", True), ("anon", False)):
        assert admin(db, "select has_function_privilege(%s, 'public.space_graph(uuid, text, text, integer, integer)', "
                         "'execute')", (role,))[0][0] is allowed


def test_a_hoisted_function_timeout_cancels_a_slow_graph_request(db):
    # PostgREST hoists the function's statement_timeout into the request transaction (SET LOCAL) before the
    # call; a statement that runs longer is cancelled with 57014, which graph.mjs maps to 503 GRAPH_TIMEOUT.
    psycopg, target = db
    config, _ = proc(db, "public.space_graph(uuid, text, text, integer, integer)")
    assert next(c.split("=", 1)[1] for c in config if c.startswith("statement_timeout=")) == "3000ms"
    with psycopg.connect(target) as con, con.transaction():
        # The same SET LOCAL that PostgREST issues, scaled down from 3000ms so the test stays fast.
        con.execute("select set_config('statement_timeout', '50ms', true)")
        con.execute("select set_config('request.jwt.claims', %s, true)", (json.dumps({"sub": OWNER_A, "role": "authenticated"}),))
        con.execute("set local role authenticated")
        with pytest.raises(psycopg.errors.QueryCanceled):
            con.execute("select pg_sleep(1), count(*) from public.space_graph(%s, 'memory', 'none', 3, 300)", (OWNER_A,))


def test_same_id_artifact_and_memory_come_back_in_a_fixed_type_order(db):
    seed(db, OWNER_A, memories=["tb_focus"])
    for table, column in (("dua_artifacts", "artifact_id"), ("dua_memories", "memory_id")):
        extra = ", type" if table == "dua_artifacts" else ""
        value = ", 'Document'" if table == "dua_artifacts" else ""
        admin(db, f"insert into public.{table} (owner_id, {column}, title, created_at_ms, updated_at_ms, created_at{extra}) "
                  f"values (%s, 'tb_same', 'Same', 1, 1, '2026-01-01T00:00:00Z'{value})", (OWNER_A,))
    link(db, OWNER_A, "memory", "tb_focus", "artifact", "tb_same")
    link(db, OWNER_A, "memory", "tb_focus", "memory", "tb_same")
    rows = graph(db, OWNER_A, "memory", "tb_focus", depth=1)
    assert [(r[0], r[1]) for r in rows] == [("tb_focus", "memory"), ("tb_same", "artifact"), ("tb_same", "memory")]
    assert rows[1][3] == rows[2][3] == 1


def live_and_deleted(db, table, owner):
    return admin(db, f"select count(*) filter (where deleted_at is null), count(*) filter (where deleted_at is not null) "
                     f"from public.{table} where owner_id = %s", (owner,))[0]


def test_memory_cap_counts_live_rows_only_and_leaves_soft_deleted_rows_alone(db):
    # 60 soft-deleted rows first, then 150 live ones: before 202612260001 the last inserts hard-deleted live rows.
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms) "
              "select %s, 'pd_' || g, 'Gone ' || g, g, g from generate_series(1, 60) g", (OWNER_C,))
    admin(db, "update public.dua_memories set deleted_at = now() where owner_id = %s", (OWNER_C,))
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms) "
              "select %s, 'pl_' || g, 'Live ' || g, 1000 + g, 1000 + g from generate_series(1, 150) g", (OWNER_C,))
    assert live_and_deleted(db, "dua_memories", OWNER_C) == (150, 60)
    # A page (a body) is never pruned, live or not.
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, body, created_at_ms, updated_at_ms) "
              "values (%s, 'pp_page', 'Page', 'my notes', 1, 1)", (OWNER_C,))
    # 55 more live rows: the cap keeps the newest 200 live empty-body rows and removes the 5 oldest live ones.
    admin(db, "insert into public.dua_memories (owner_id, memory_id, title, created_at_ms, updated_at_ms) "
              "select %s, 'pn_' || g, 'New ' || g, 5000 + g, 5000 + g from generate_series(1, 55) g", (OWNER_C,))
    assert live_and_deleted(db, "dua_memories", OWNER_C) == (201, 60)
    gone = admin(db, "select count(*) from public.dua_memories where owner_id = %s and memory_id = any(%s)",
                 (OWNER_C, [f"pl_{i}" for i in range(1, 6)]))[0][0]
    assert gone == 0
    assert admin(db, "select count(*) from public.dua_memories where owner_id = %s and memory_id in ('pl_6', 'pp_page')",
                 (OWNER_C,))[0][0] == 2


def test_artifact_cap_counts_live_rows_only_and_keeps_saved_and_soft_deleted_rows(db):
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms) "
              "select %s, 'ad_' || g, 'Gone ' || g, 'Document', g, g from generate_series(1, 60) g", (OWNER_D,))
    admin(db, "update public.dua_artifacts set deleted_at = now() where owner_id = %s", (OWNER_D,))
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, saved, created_at_ms, updated_at_ms) "
              "values (%s, 'as_saved', 'Saved', 'Document', true, 2, 2)", (OWNER_D,))
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms) "
              "select %s, 'al_' || g, 'Live ' || g, 'Document', 1000 + g, 1000 + g from generate_series(1, 150) g", (OWNER_D,))
    assert live_and_deleted(db, "dua_artifacts", OWNER_D) == (151, 60)
    admin(db, "insert into public.dua_artifacts (owner_id, artifact_id, title, type, created_at_ms, updated_at_ms) "
              "select %s, 'an_' || g, 'New ' || g, 'Document', 5000 + g, 5000 + g from generate_series(1, 55) g", (OWNER_D,))
    assert live_and_deleted(db, "dua_artifacts", OWNER_D) == (201, 60)
    assert admin(db, "select count(*) from public.dua_artifacts where owner_id = %s and artifact_id in ('al_1', 'al_5')", (OWNER_D,))[0][0] == 0
    assert admin(db, "select count(*) from public.dua_artifacts where owner_id = %s and artifact_id in ('al_6', 'as_saved')",
                 (OWNER_D,))[0][0] == 2
