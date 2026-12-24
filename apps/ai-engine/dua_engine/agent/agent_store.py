"""Durable, owner-scoped approvals alongside official ADK SQL sessions.

ADK_SESSION_DB_URL is server-only. SQLite is for local persisted tests; production
uses a dedicated PostgreSQL database/role, never Cloud Run's temporary disk.
Atomic claims are consumed before side effects; uncertain writes are not retried.
"""
import asyncio
import atexit
import hashlib
import os
import secrets
import threading
import time
from typing import Any


def database_url():
    return os.environ.get('ADK_SESSION_DB_URL', '').strip()


SEARCH_PATH_SQL = 'SET SESSION search_path TO dua_adk, extensions'
SYNC_POOL_SIZE = 2
SYNC_MAX_OVERFLOW = 3
SYNC_POOL_RECYCLE = 300
SYNC_POOL_TIMEOUT = 10
ASYNC_POOL_SIZE = 1
ASYNC_MAX_OVERFLOW = 1
ASYNC_POOL_RECYCLE = 300

_ENGINE_LOCK = threading.Lock()
_ENGINES = {}

WARM_UP_WAIT_SECONDS = 30
# (pid, database URL) -> the ADK schema version, once this process has checked the session tables.
_PREPARED: dict[tuple[int, str], Any] = {}
_WARM_UP: threading.Thread | None = None


def _use_null_pool(url):
    mode = os.environ.get('ADK_DB_POOL_MODE', '').strip().lower()
    if mode == 'null':
        return True
    if url.get_backend_name() != 'postgresql':
        return True
    # Supabase transaction pooler (port 6543) multiplexes statements across
    # backend sessions; never inherit session-level pooling state there.
    return url.port == 6543


def _clear_engines_after_fork():
    """Drop inherited engine references in a forked child without closing parent sockets."""
    global _ENGINE_LOCK, _WARM_UP
    _ENGINE_LOCK = threading.Lock()
    _ENGINES.clear()
    _PREPARED.clear()
    _WARM_UP = None


if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_clear_engines_after_fork)


def dispose_engines():
    """Dispose and clear cached sync engines owned by the current process."""
    pid = os.getpid()
    with _ENGINE_LOCK:
        items = list(_ENGINES.items())
        _ENGINES.clear()
    for key, db in items:
        if key[0] == pid:
            try:
                db.dispose()
            except Exception:  # noqa: BLE001, S110 - best-effort process shutdown cleanup
                pass


def dispose_engine():
    """Alias for dispose_engines() to dispose the process-wide sync engine."""
    dispose_engines()


atexit.register(dispose_engines)


def _pin_search_path(dbapi_connection, _record):
    """Set the private schema on every new PostgreSQL connection.

    Supabase's pooler starts backend sessions with its own search_path and
    drops client startup options, so neither '-csearch_path', asyncpg
    server_settings nor ALTER ROLE ... SET reach the session. A session-level
    SET after connect does (session-mode pooling keeps it for the session).
    Autocommit keeps a later rollback from reverting it.
    """
    previous = dbapi_connection.autocommit
    dbapi_connection.autocommit = True
    cursor = dbapi_connection.cursor()
    try:
        cursor.execute(SEARCH_PATH_SQL)
    finally:
        cursor.close()
        dbapi_connection.autocommit = previous


def _attach_search_path(sync_engine):
    from sqlalchemy import event
    if sync_engine.dialect.name == 'postgresql' and not event.contains(sync_engine, 'connect', _pin_search_path):
        event.listen(sync_engine, 'connect', _pin_search_path, insert=True)
    return sync_engine


def _prepare_once(sessions, key):
    """Let the SDK check its tables once per process, not once per reply.

    A reply needs its own service (the async pool belongs to that reply's event loop), and a new
    service repeats the whole schema check. That is dozens of round trips to a database that may be
    on another continent. The result is kept only when the SDK itself says the tables are ready, so
    an SDK that renames these fields falls back to checking every time.
    """
    check = sessions.prepare_tables

    async def prepare_tables():
        if getattr(sessions, '_tables_created', False):
            return
        worker = _WARM_UP
        if worker is not None and worker is not threading.current_thread():
            deadline = time.monotonic() + WARM_UP_WAIT_SECONDS
            while key not in _PREPARED and worker.is_alive() and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
        if key in _PREPARED:
            sessions._db_schema_version = _PREPARED[key]
            sessions._tables_created = True
            return
        await check()
        if getattr(sessions, '_tables_created', False) and getattr(sessions, '_db_schema_version', None):
            _PREPARED[key] = sessions._db_schema_version

    sessions.prepare_tables = prepare_tables
    return sessions


def warm_up():
    """Check the session tables in the background at server start, so the first reply does not wait for it."""
    global _WARM_UP
    from sqlalchemy.engine import make_url
    if not database_url() or make_url(database_url()).get_backend_name() != 'postgresql':
        return None

    async def prepare():
        sessions = service()
        try:
            await sessions.prepare_tables()
        finally:
            await sessions.close()

    def work():
        started = time.monotonic()
        try:
            asyncio.run(prepare())
            print(f'[dua-agent] session tables ready {time.monotonic() - started:.1f}s', flush=True)
        except Exception as error:  # noqa: BLE001 - only a head start: the first reply checks again
            print(f'[dua-agent] session tables warm-up failed: {type(error).__name__}', flush=True)

    _WARM_UP = threading.Thread(target=work, name='dua-session-warm-up', daemon=True)
    _WARM_UP.start()
    return _WARM_UP


def service():
    from google.adk.sessions import DatabaseSessionService
    from sqlalchemy.engine import make_url
    from sqlalchemy.pool import NullPool
    url = make_url(database_url())
    options: dict[str, Any]
    if _use_null_pool(url):
        options = {'poolclass': NullPool, 'hide_parameters': True}
    else:
        options = {
            'pool_size': ASYNC_POOL_SIZE,
            'max_overflow': ASYNC_MAX_OVERFLOW,
            'pool_pre_ping': True,
            'pool_recycle': ASYNC_POOL_RECYCLE,
            'hide_parameters': True,
        }
    if url.get_backend_name() == 'sqlite':
        url = url.set(drivername='sqlite+aiosqlite')
    if url.get_backend_name() == 'postgresql':
        url = url.set(drivername='postgresql+asyncpg')
        import ssl
        local = url.host in ('localhost', '127.0.0.1', '::1') and os.environ.get('ADK_DB_LOCAL') == '1'
        options['connect_args'] = {'server_settings': {'search_path': 'dua_adk,extensions'},
                                   'ssl': False if local else ssl.create_default_context(), 'timeout': 10}
    sessions = DatabaseSessionService(db_url=url.render_as_string(hide_password=False), **options)
    _attach_search_path(sessions.db_engine.sync_engine)
    if url.get_backend_name() == 'postgresql':
        _prepare_once(sessions, (os.getpid(), database_url()))
    return sessions


def engine():
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url
    from sqlalchemy.pool import NullPool, QueuePool
    raw_url = database_url()
    url = make_url(raw_url)
    if url.get_backend_name() == 'sqlite':
        url = url.set(drivername='sqlite')
    elif url.get_backend_name() == 'postgresql':
        url = url.set(drivername='postgresql+psycopg')
    else:
        raise ValueError('ADK sessions support only SQLite locally or PostgreSQL in production')
    null_pool = _use_null_pool(url)
    local = (url.get_backend_name() == 'postgresql'
             and url.host in ('localhost', '127.0.0.1', '::1')
             and os.environ.get('ADK_DB_LOCAL') == '1')
    pid = os.getpid()
    key = (pid, raw_url, null_pool, local)
    superseded = []
    with _ENGINE_LOCK:
        cached = _ENGINES.get(key)
        if cached is not None:
            return cached
        options: dict[str, Any] = {'hide_parameters': True}
        if null_pool:
            options['poolclass'] = NullPool
        else:
            options.update({
                'poolclass': QueuePool,
                'pool_size': SYNC_POOL_SIZE,
                'max_overflow': SYNC_MAX_OVERFLOW,
                'pool_pre_ping': True,
                'pool_recycle': SYNC_POOL_RECYCLE,
                'pool_timeout': SYNC_POOL_TIMEOUT,
            })
        if url.get_backend_name() == 'postgresql':
            options['connect_args'] = {
                'options': '-csearch_path=dua_adk,extensions',
                'sslmode': 'disable' if local else 'verify-full',
                'connect_timeout': 5,
            }
        created = _attach_search_path(create_engine(url, **options))
        for existing_key in [k for k in _ENGINES if k[0] == pid]:
            superseded.append(_ENGINES.pop(existing_key))
        _ENGINES[key] = created
    for stale in superseded:
        try:
            stale.dispose()
        except Exception:  # noqa: BLE001, S110 - best-effort cleanup of superseded engine
            pass
    return created


def tables():
    from sqlalchemy import JSON, Column, Float, Index, Integer, MetaData, String, Table
    metadata = MetaData()
    table = Table('dua_agent_approvals', metadata,
                  Column('id', String(64), primary_key=True), Column('owner', String(128), nullable=False),
                  Column('request_key', String(64), unique=True, nullable=False),
                  Column('run_id', String(36), nullable=True, index=True),
                  Column('state', String(16), nullable=False), Column('created', Float, nullable=False),
                  Column('expires', Float, nullable=False), Column('payload', JSON, nullable=False))
    Table('dua_agent_leases', metadata, Column('id',String(36),primary_key=True),
          Column('owner',String(128),primary_key=True),Column('holder',String(36),nullable=False),
          Column('expires',Float,nullable=False))
    workspaces = Table('dua_coding_workspaces', metadata,
        Column('id', String(32), primary_key=True), Column('owner', String(128), nullable=False),
        Column('repository', String(160), nullable=False), Column('base_sha', String(40), nullable=False),
        Column('revision', Integer, nullable=False), Column('updated', Float, nullable=False),
        Column('expires', Float, nullable=False), Column('payload', JSON, nullable=False))
    Index('ix_dua_coding_workspaces_owner_updated', workspaces.c.owner, workspaces.c.updated)
    return metadata, table


def initialize():
    """Explicit CLI migration for the approval table; official SDK owns its schema."""
    metadata, _ = tables()
    db = engine()
    try:
        if db.url.get_backend_name() == 'postgresql':
            from sqlalchemy import text
            with db.begin() as con:
                if con.execute(text("SELECT to_regnamespace('dua_adk')")).scalar_one() is None:
                    raise ValueError('An administrator must create the private dua_adk schema before init-db')
                con.execute(text('REVOKE ALL ON SCHEMA dua_adk FROM PUBLIC'))
        metadata.create_all(db)
        if db.url.get_backend_name() == 'postgresql':
            from sqlalchemy import text
            with db.begin() as con:
                con.execute(text('REVOKE ALL ON TABLE dua_coding_workspaces FROM PUBLIC'))
                # Runtime uses the dedicated table-owner role; all application
                # access is additionally owner-scoped. No API-role policies.
                con.execute(text('ALTER TABLE dua_coding_workspaces ENABLE ROW LEVEL SECURITY'))
    finally:
        dispose_engines()


class SqlPendingStore:
    def create(self, owner, name, args, request_text='', request_key=None, allowed_tools=None, run_id=None, retry_count=0):
        from sqlalchemy import delete, func, insert, select
        from sqlalchemy.exc import IntegrityError

        from dua_engine.agent import agent_safety
        if not owner:
            raise agent_safety.ApprovalError('Owner authentication required.', 401)
        now = time.time()
        title, details = agent_safety.describe(name, args)
        resolved_run_id = run_id if run_id is not None else (request_key.split(':', 1)[0] if request_key else None)
        action = {'id': secrets.token_urlsafe(18), 'owner': owner, 'tool': name, 'args': args,
                  'title': title, 'details': details, 'request_text': str(request_text)[:2000],
                  'created': now, 'expires': now + agent_safety.APPROVAL_SECONDS,
                  'retry_count': max(int(retry_count or 0), 0), 'run_id': run_id}
        if allowed_tools is not None:
            action['allowed_tools'] = allowed_tools
        # Same owner + tool + args (or the caller's key) -> same row, so a repeated create returns the
        # pending action and a create after approval/rejection hits the unique key (409): never a second write.
        key = agent_safety.idempotency_key(owner, name, args, request_key)
        action['idempotency_key'] = key
        _, table = tables()
        db = engine()
        try:
            with db.begin() as con:
                lock_owner(con,owner,'approvals')
                # Reaper: expired rows (pending or used) are dead weight; their keys may be reused after expiry.
                con.execute(delete(table).where(table.c.expires < now))
                existing = con.execute(select(table).where(table.c.request_key == key)).mappings().first()
                if existing:
                    if existing['owner'] != owner or existing['state'] != 'pending' or existing['expires'] <= now:
                        raise agent_safety.ApprovalError('This action was already used or expired. It will not be repeated.', 409)
                    return existing['payload']
                count = con.execute(select(func.count()).select_from(table).where(
                    table.c.owner == owner, table.c.state == 'pending', table.c.expires > now)).scalar_one()
                if count >= agent_safety.MAX_STORED:
                    raise agent_safety.ApprovalError('Too many pending actions. Resolve existing approvals first.', 429)
                con.execute(insert(table).values(id=action['id'], owner=owner, request_key=key, state='pending',
                                                created=now, expires=action['expires'], payload=action,
                                                run_id=resolved_run_id))
            return action
        except IntegrityError:
            # A concurrent resume won the same idempotency key; read it once,
            # never enqueue a second write for the same stored operation.
            with db.connect() as con:
                row = con.execute(select(table).where(table.c.request_key == key, table.c.owner == owner)).mappings().first()
            if row and row['state'] == 'pending' and row['expires'] > now:
                return row['payload']
            raise agent_safety.ApprovalError('This action was already claimed.', 409) from None

    def list(self, owner):
        """Returns unexpired pending approvals for [owner] without claiming or deleting rows."""
        from sqlalchemy import select
        if not owner:
            return []
        now = time.time()
        _, table = tables()
        db = engine()
        with db.connect() as con:
            rows = con.execute(
                select(table.c.payload, table.c.run_id)
                .where(table.c.owner == owner, table.c.state == 'pending', table.c.expires > now)
                .order_by(table.c.created.asc())
            ).all()
        items = []
        for payload, row_run_id in rows:
            item = dict(payload)
            if not item.get('run_id') and row_run_id:
                item['run_id'] = row_run_id
            items.append(item)
        return items

    def take(self, action_id, owner):
        from sqlalchemy import update

        from dua_engine.agent import agent_safety
        if not owner or not isinstance(action_id, str):
            raise agent_safety.ApprovalError('Approval not found.', 404)
        _, table = tables()
        db = engine()
        with db.begin() as con:
            row = con.execute(update(table).where(table.c.id == action_id, table.c.owner == owner,
                table.c.state == 'pending').values(state='claimed').returning(
                    table.c.expires, table.c.payload, table.c.run_id)).first()
        if row is None:
            raise agent_safety.ApprovalError('Approval not found or already used.', 404)
        if row.expires <= time.time():
            raise agent_safety.ApprovalError('Approval expired. Ask the agent again.', 410)
        payload = dict(row.payload)
        if not payload.get('run_id') and row.run_id:
            payload['run_id'] = row.run_id
        return payload


def approvals():
    from dua_engine.agent import agent_safety
    if database_url():
        return SqlPendingStore()
    import env_config
    if env_config.production():
        # Fail closed: an in-memory store in production loses approvals across instances and restarts.
        return agent_safety.ClosedStore()
    return agent_safety.STORE


async def get_task(owner, task_id):
    """A SQL session can only be loaded using the authenticated owner ID."""
    import uuid
    uuid.UUID(task_id)
    store = service()
    try:
        return await store.get_session(app_name='dua-agent', user_id=owner, session_id=task_id)
    finally:
        await store.close()


async def append_approval_outcome(owner, task_id, message, state_delta=None):
    """Append a redacted, fenced approval outcome event and state update to an owned ADK session."""
    import uuid

    from google.adk.events import Event, EventActions
    from google.genai import types

    uuid.UUID(task_id)
    store = service()
    try:
        session = await store.get_session(app_name='dua-agent', user_id=owner, session_id=task_id)
        if session is None:
            return None
        delta = dict(state_delta or {})
        event = Event(
            invocation_id=str(uuid.uuid4()),
            author='user',
            content=types.Content(role='user', parts=[types.Part(text=str(message))]),
            actions=EventActions(state_delta=delta),
        )
        await store.append_event(session, event)
        return await store.get_session(app_name='dua-agent', user_id=owner, session_id=task_id)
    finally:
        await store.close()


async def save_state(owner, task_id, state_delta):
    """Append one system event with a state update to an owned ADK session; None when it is not found."""
    import uuid

    from google.adk.events import Event, EventActions

    uuid.UUID(task_id)
    store = service()
    try:
        session = await store.get_session(app_name='dua-agent', user_id=owner, session_id=task_id)
        if session is None:
            return None
        await store.append_event(session, Event(invocation_id=str(uuid.uuid4()), author='system',
                                                actions=EventActions(state_delta=dict(state_delta))))
        return session
    finally:
        await store.close()


def status():
    """Read-only deployment diagnostic; never creates tables or exposes a DB URL."""
    if not database_url():
        return {'configured':False,'ready':False,'reason':'not_configured','durableAcrossInstances':False}
    from sqlalchemy import inspect
    db=engine()
    try:
        with db.connect() as con:
            names=set(inspect(con).get_table_names())
        needed={'dua_agent_approvals','dua_agent_documents','dua_agent_leases','dua_agent_chunks','sessions','events'}
        return {'configured':True,'ready':needed <= names,
                'reason':'ok' if needed <= names else 'migration_required',
                'durableAcrossInstances':db.url.get_backend_name()=='postgresql'}
    except Exception:  # noqa: BLE001 - a diagnostic: any DB failure is the same safe answer
        return {'configured':True,'ready':False,'reason':'unavailable','durableAcrossInstances':False}


class TaskBusy(Exception):
    pass


def acquire(owner,task_id,seconds=960):
    import uuid

    from sqlalchemy import insert, update
    from sqlalchemy.exc import IntegrityError
    metadata,_=tables()
    table=metadata.tables['dua_agent_leases']
    holder=str(uuid.uuid4())
    db=engine()
    with db.begin() as con:
        result=con.execute(update(table).where(table.c.id==task_id,table.c.owner==owner,
            table.c.expires<=time.time()).values(holder=holder,expires=time.time()+seconds))
        if result.rowcount:return holder
        try:
            con.execute(insert(table).values(id=task_id,owner=owner,holder=holder,expires=time.time()+seconds))
        except IntegrityError:
            raise TaskBusy('This task is already running. Resume after it stops.') from None
    return holder


def release(owner,task_id,holder):
    from sqlalchemy import delete
    metadata,_=tables()
    table=metadata.tables['dua_agent_leases']
    db=engine()
    with db.begin() as con:
        con.execute(delete(table).where(table.c.id==task_id,table.c.owner==owner,table.c.holder==holder))


def lock_owner(connection,owner,scope):
    """Serialize quota checks/updates for one owner, not every request globally."""
    if connection.dialect.name=='postgresql':
        from sqlalchemy import text
        key=int.from_bytes(hashlib.sha256((scope+':'+str(owner)).encode()).digest()[:8],'big',signed=True)
        connection.execute(text('SELECT pg_advisory_xact_lock(:key)'),{'key':key})
    elif connection.dialect.name=='sqlite':
        connection.exec_driver_sql('BEGIN IMMEDIATE')
