"""Owner-scoped document RAG on the session SQL store.

PostgreSQL uses native pgvector cosine queries; SQLite has an exact offline
fallback. Vectors are persisted with model/dimension identity, not in process.
Exact cosine search is intentionally bounded for this personal app; large-corpus
approximate indexing is not implied. Hosted embeddings require explicit config.
"""
import math
import os
import re
import uuid

MAX_DOCUMENT_CHARS = 100_000
MAX_DOCUMENTS = 50
CHUNK_SIZE, OVERLAP = 1000, 150
PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
FILE_PATH_RE = re.compile(
    r"^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z0-9]{1,5}$"
)


def clean_project_id(value):
    if value is None or value == "":
        return None
    if not isinstance(value, str) or PROJECT_ID_RE.fullmatch(value) is None:
        raise ValueError("Invalid project_id")
    return value


def clean_file_path(value, owner=None):
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        raise TypeError("Invalid file_path")
    match = FILE_PATH_RE.fullmatch(value)
    if match is None:
        raise ValueError("Invalid file_path")
    if isinstance(owner, str) and UUID_RE.fullmatch(owner) and match.group(1) != owner.lower():
        raise ValueError("Invalid file_path")
    return value


def enabled():
    from dua_engine.agent import agent_store
    return bool(agent_store.database_url() and os.environ.get('ADK_EMBEDDING_MODEL', '').strip())


def tables():
    from pgvector.sqlalchemy import Vector
    from sqlalchemy import JSON, Column, ForeignKey, Integer, MetaData, String, Table
    metadata = MetaData()
    table = Table('dua_agent_documents', metadata,
        Column('id', String(36), primary_key=True), Column('owner', String(128), index=True, nullable=False),
        Column('name', String(200), nullable=False), Column('kind', String(16), nullable=False),
        Column('space', String(250), nullable=False), Column('chunks', Integer, nullable=False),
        Column('project_id', String(100), index=True, nullable=True),
        Column('file_path', String(256), nullable=True))
    Table('dua_agent_chunks', metadata,
        Column('document_id',String(36),ForeignKey('dua_agent_documents.id',ondelete='CASCADE'),primary_key=True),
        Column('position',Integer,primary_key=True),Column('owner',String(128),index=True,nullable=False),
        Column('space',String(250),nullable=False),Column('text',String(CHUNK_SIZE),nullable=False),
        Column('embedding',Vector().with_variant(JSON,'sqlite'),nullable=False))
    return metadata, table


def initialize():
    from dua_engine.agent import agent_store
    metadata, _ = tables()
    db = agent_store.engine()
    try:
        if db.url.get_backend_name()=='postgresql':
            from sqlalchemy import text
            with db.connect() as con:
                available=con.execute(text("SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace WHERE t.typname='vector' AND n.nspname='extensions'")).first()
            if not available:
                raise ValueError('An administrator must enable pgvector in schema extensions before init-db')
        metadata.create_all(db)
    finally:
        agent_store.dispose_engines()


def chunks(text):
    if not isinstance(text, str) or not text.strip() or len(text) > MAX_DOCUMENT_CHARS:
        raise ValueError('Provide 1–100000 characters of extracted document text')
    return [text[i:i+CHUNK_SIZE] for i in range(0, len(text), CHUNK_SIZE-OVERLAP)]


def vectors(values):
    result = []
    dimension = None
    for row in values:
        if not isinstance(row, (list, tuple)) or not row or len(row) > 4096 or any(
                isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in row):
            raise ValueError('Embedding provider returned invalid vectors')
        if dimension is None:
            dimension = len(row)
        if len(row) != dimension:
            raise ValueError('Embedding dimensions changed within one response')
        norm = math.sqrt(sum(v*v for v in row))
        if not norm:
            raise ValueError('Embedding provider returned a zero vector')
        result.append([v/norm for v in row])
    return result


def embedding_usage(result):
    """Trace.usage metadata for one embed_content response, or None when any token count is missing.

    google-genai has no usage_metadata on EmbedContentResponse: Vertex reports tokens per embedding in
    `statistics.token_count` (a float). An embedding has no output, cached or thinking tokens, so those are
    real zeros; an unreported input count stays unknown and must not become a fabricated zero.
    """
    embeddings = getattr(result, 'embeddings', None) or []
    if not embeddings:
        return None
    tokens = 0
    for embedding in embeddings:
        count = getattr(getattr(embedding, 'statistics', None), 'token_count', None)
        if isinstance(count, bool) or not isinstance(count, (int, float)) or not math.isfinite(count) \
                or count < 0 or count != int(count):
            return None
        tokens += int(count)
    return {'prompt_token_count': tokens, 'candidates_token_count': 0, 'cached_content_token_count': 0,
            'thoughts_token_count': 0, 'total_token_count': tokens}


class VertexEmbeddings:
    def __init__(self, client, trace=None):
        self.client, self.trace = client, trace
        self.model = os.environ.get('ADK_EMBEDDING_MODEL', '').strip()
        self.dimensions = int(os.environ.get('ADK_EMBEDDING_DIMENSIONS', '768'))
        if not self.model or not 1 <= self.dimensions <= 4096:
            raise ValueError('Configure an embedding model and 1–4096 dimensions')
        self.space = f'vertex:{self.model}:{self.dimensions}'

    def __call__(self, texts, query=False):
        from google.genai import types
        raw = []
        for offset in range(0,len(texts),32):
            result = self.client.models.embed_content(model=self.model, contents=texts[offset:offset+32],
                config=types.EmbedContentConfig(output_dimensionality=self.dimensions,
                    http_options=types.HttpOptions(timeout=30000),
                    task_type='RETRIEVAL_QUERY' if query else 'RETRIEVAL_DOCUMENT'))
            if self.trace:
                self.trace.usage(uuid.uuid4().hex, self.model, embedding_usage(result))
                self.trace.emit('embedding.end', model=self.model, status='ok')
            raw.extend(e.values for e in result.embeddings or [])
        found = vectors(raw)
        if len(found) != len(texts) or any(len(v) != self.dimensions for v in found):
            raise ValueError('Embedding response does not match configured dimensions/input count')
        return found


class Documents:
    def __init__(self, owner, embed):
        if not owner:
            raise ValueError('Owner authentication required')
        self.owner, self.embed = owner, embed

    def add(self, name, text, document_id=None, kind='document', project_id=None, file_path=None):
        from sqlalchemy import delete, func, insert, select, update

        from dua_engine.agent import agent_store
        explicit_id = str(uuid.UUID(document_id)) if document_id else None
        project_id = clean_project_id(project_id)
        file_path = clean_file_path(file_path, self.owner)
        if not isinstance(name, str) or not name.strip() or len(name) > 200 or kind != 'document':
            raise ValueError('Provide a short document name and supported kind')
        parts = chunks(text)
        metadata, table = tables()
        indexed = metadata.tables['dua_agent_chunks']

        def preflight(con):
            target_id = explicit_id
            if target_id is None and file_path is not None:
                project_filter = table.c.project_id.is_(None) if project_id is None else (table.c.project_id == project_id)
                same_file = con.execute(
                    select(table.c.id).where(
                        table.c.owner == self.owner, table.c.kind == kind,
                        project_filter, table.c.file_path == file_path,
                    ).limit(1)
                ).first()
                if same_file is not None:
                    target_id = same_file.id
            if target_id is None:
                target_id = str(uuid.uuid4())
            existing = con.execute(select(table.c.owner, table.c.kind).where(table.c.id == target_id)).first()
            if existing and (existing.owner != self.owner or existing.kind != kind):
                raise ValueError('Document not found')
            count = con.execute(select(func.count()).select_from(table).where(
                table.c.owner == self.owner, table.c.kind == kind)).scalar_one()
            if not existing and count >= MAX_DOCUMENTS:
                raise ValueError('Document limit reached; remove an old document first')
            return target_id, existing

        db = agent_store.engine()
        # Reject unauthorized IDs/full quotas before a paid embedding call.
        # Recheck under the owner lock afterwards; concurrent inserts cannot
        # bypass quotas while embedding runs outside the DB transaction.
        with db.connect() as con:
            preflight(con)
        embeddings = vectors(self.embed(parts))
        if len(embeddings) != len(parts):
            raise ValueError('Embedding result count does not match chunks')
        payload = [{'text': t, 'embedding': e} for t, e in zip(parts, embeddings)]
        with db.begin() as con:
            agent_store.lock_owner(con, self.owner, 'documents')
            target_id, existing = preflight(con)
            fields = {
                "name": name.strip(), "kind": kind, "space": self.embed.space, "chunks": len(payload),
                "project_id": project_id, "file_path": file_path,
            }
            if existing:
                con.execute(update(table).where(table.c.id == target_id, table.c.owner == self.owner).values(**fields))
            else:
                con.execute(insert(table).values(id=target_id, owner=self.owner, **fields))
            con.execute(delete(indexed).where(indexed.c.document_id == target_id, indexed.c.owner == self.owner))
            con.execute(insert(indexed), [{'document_id': target_id, 'position': i, 'owner': self.owner,
                'space': self.embed.space, 'text': part['text'], 'embedding': part['embedding']} for i, part in enumerate(payload)])
        result = {'id': target_id, 'name': name.strip(), 'chunks': len(parts), 'indexed': True}
        if project_id is not None:
            result['project_id'] = project_id
        if file_path is not None:
            result['file_path'] = file_path
        return result

    def search(self, query, kind='document', limit=5, project_id=None, include_unscoped=False):
        from sqlalchemy import or_, select

        from dua_engine.agent import agent_store
        if not isinstance(query, str) or not query.strip() or len(query) > 4000:
            raise ValueError('Provide a short retrieval query')
        project_id = clean_project_id(project_id)
        query_vector = vectors(self.embed([query], query=True))[0]
        metadata, table = tables()
        indexed = metadata.tables['dua_agent_chunks']
        db = agent_store.engine()
        limit = max(1, min(limit, 10))
        stmt = select(
            indexed.c.document_id, indexed.c.position, indexed.c.text,
            table.c.name, table.c.project_id, table.c.file_path,
        ).join(
            table, indexed.c.document_id == table.c.id
        ).where(
            indexed.c.owner == self.owner,
            table.c.owner == self.owner,
            table.c.kind == kind,
            indexed.c.space == self.embed.space,
        )
        if project_id is not None:
            if include_unscoped:
                stmt = stmt.where(or_(table.c.project_id == project_id, table.c.project_id.is_(None)))
            else:
                stmt = stmt.where(table.c.project_id == project_id)
        with db.connect() as con:
            if db.url.get_backend_name() == 'postgresql':
                distance = indexed.c.embedding.cosine_distance(query_vector)
                rows = con.execute(stmt.add_columns((1 - distance).label('score')).order_by(distance).limit(limit)).mappings().all()
            else:
                rows = con.execute(stmt.add_columns(indexed.c.embedding).limit(6000)).mappings().all()
        matches = []
        for row in rows:
            if 'score' in row:
                score = float(row['score'])
            else:
                if len(row['embedding']) != len(query_vector):
                    continue
                score = sum(x * y for x, y in zip(query_vector, row['embedding']))
            item = {
                'id': row['document_id'], 'name': row['name'], 'chunk': row['position'],
                'text': row['text'], 'citation': f"[D:{row['document_id']}:{row['position']}]",
                'score': round(score, 6),
            }
            if row['project_id'] is not None:
                item['project_id'] = row['project_id']
            if row['file_path'] is not None:
                item['file_path'] = row['file_path']
            matches.append(item)
        return sorted(matches, key=lambda x: x['score'], reverse=True)[:limit]

    def delete(self, document_id=None, project_id=None, file_path=None):
        from sqlalchemy import delete, select

        from dua_engine.agent import agent_store
        project_id = clean_project_id(project_id)
        file_path = clean_file_path(file_path, self.owner)
        metadata, table = tables()
        indexed = metadata.tables['dua_agent_chunks']
        db = agent_store.engine()
        if document_id is not None and document_id != "":
            doc_id = str(uuid.UUID(document_id))
            with db.begin() as con:
                stmt = delete(table).where(table.c.id == doc_id, table.c.owner == self.owner)
                if project_id is not None:
                    stmt = stmt.where(table.c.project_id == project_id)
                if file_path is not None:
                    stmt = stmt.where(table.c.file_path == file_path)
                found = con.execute(select(table.c.id).where(
                    table.c.id == doc_id, table.c.owner == self.owner,
                    *([table.c.project_id == project_id] if project_id is not None else []),
                    *([table.c.file_path == file_path] if file_path is not None else []),
                )).first()
                if found is None:
                    return {'deleted': False}
                con.execute(delete(indexed).where(indexed.c.document_id == doc_id, indexed.c.owner == self.owner))
                result = con.execute(stmt)
            return {'deleted': result.rowcount == 1}
        if project_id is None and file_path is None:
            raise ValueError('Provide a document id, project_id, or file_path')
        with db.begin() as con:
            conds = [table.c.owner == self.owner]
            if project_id is not None:
                conds.append(table.c.project_id == project_id)
            if file_path is not None:
                conds.append(table.c.file_path == file_path)
            ids = [r[0] for r in con.execute(select(table.c.id).where(*conds)).all()]
            if not ids:
                return {'deleted': False, 'count': 0}
            con.execute(delete(indexed).where(indexed.c.document_id.in_(ids), indexed.c.owner == self.owner))
            result = con.execute(delete(table).where(table.c.id.in_(ids), table.c.owner == self.owner))
        return {'deleted': result.rowcount > 0, 'count': result.rowcount}

    def list(self, project_id=None, file_path=None):
        from sqlalchemy import select

        from dua_engine.agent import agent_store
        project_id = clean_project_id(project_id)
        file_path = clean_file_path(file_path, self.owner)
        _, table = tables()
        db = agent_store.engine()
        stmt = select(
            table.c.id, table.c.name, table.c.kind, table.c.project_id, table.c.file_path,
        ).where(table.c.owner == self.owner, table.c.kind == 'document')
        if project_id is not None:
            stmt = stmt.where(table.c.project_id == project_id)
        if file_path is not None:
            stmt = stmt.where(table.c.file_path == file_path)
        with db.connect() as con:
            return [dict(r) for r in con.execute(stmt.limit(MAX_DOCUMENTS)).mappings()]
