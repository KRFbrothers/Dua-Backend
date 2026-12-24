"""Preserve validated owner context without importing the SDK on the normal path."""
import copy
import json
import re
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request

from dua_engine.agent.artifact_sanitize import (
    is_inline_svg,
    prepare_slides_html,
    prepare_svg_content,
    prepare_website_html,
)
from dua_engine.http_config import supabase_public_config
from owner_auth import auth_opener

_CHANNEL_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="dua-channel")

MAX_TURNS = 24
MAX_TEXT_CHARS = 96_000


def _shallow_clone_contents(items):
    """Copy outer contents and per-turn parts lists while sharing immutable Part objects (e.g. binary attachments)."""
    cloned = []
    for item in items:
        if isinstance(item, dict):
            entry = dict(item)
            if isinstance(entry.get("parts"), list):
                entry["parts"] = list(entry["parts"])
            cloned.append(entry)
        elif hasattr(item, "model_copy"):
            parts = getattr(item, "parts", None)
            cloned.append(item.model_copy(update={"parts": list(parts)}) if isinstance(parts, list) else item.model_copy())
        else:
            entry = copy.copy(item)
            parts = getattr(entry, "parts", None)
            if isinstance(parts, list):
                entry.parts = list(parts)
            cloned.append(entry)
    return cloned


def _with_part_text(part, text):
    """Return a shallow copy of a text part with updated text, leaving the caller's part untouched."""
    if isinstance(part, dict):
        return {**part, "text": text}
    if hasattr(part, "model_copy"):
        return part.model_copy(update={"text": text})
    cloned = copy.copy(part)
    cloned.text = text
    return cloned


def bounded(contents):
    """Keep newest complete multimodal turns; visibly mark omitted older text without deep-copying attachments."""
    result = _shallow_clone_contents(list(contents or [])[-MAX_TURNS:])
    while result and result[0].role != "user":
        result.pop(0)
    remaining = MAX_TEXT_CHARS
    for content in reversed(result):
        parts = content.parts or []
        for idx in range(len(parts) - 1, -1, -1):
            part = parts[idx]
            if part.text:
                text = part.text
                if remaining <= 0:
                    parts[idx] = _with_part_text(part, '[Earlier text omitted: context limit]')
                elif len(text) > remaining:
                    parts[idx] = _with_part_text(part, '[Earlier text omitted: context limit]\n' + text[-remaining:])
                remaining = max(0, remaining - len(text))
    if result and len(contents or []) > MAX_TURNS:
        from google.genai import types
        result[0].parts.insert(0, types.Part(text='[Earlier conversation omitted: context limit]'))
    return result


def callback(contents, system, then=None, request_text="", observer=None):
    """Apply original multimodal context to every planner/helper/merger request.

    Each agent still has its own tool history; helpers do not inherit each other's
    concurrent intermediate events. Existing owner system instructions remain
    authoritative; notes remain fenced by the caller.
    """
    original = bounded(contents)
    def apply(callback_context=None, llm_request=None, **kwargs):
        response = then(callback_context=callback_context, llm_request=llm_request, **kwargs) if then else None
        if response is not None or llm_request is None:
            return response
        if not str(getattr(llm_request, "model", "")).startswith("gemini-"):
            llm_request.config.thinking_config = None
        if not getattr(llm_request, '_dua_context_applied', False):
            own = list(llm_request.contents or [])
            first = own[0] if own else None
            role = getattr(first, "role", None) if not isinstance(first, dict) else (first.get("role") if first else None)
            parts = getattr(first, "parts", None) if not isinstance(first, dict) else (first.get("parts") if first else None)
            if first and role == "user" and request_text and parts and all(
                    (getattr(p, "text", None) if not isinstance(p, dict) else p.get("text")) is not None for p in parts):
                first_text = "".join(getattr(p, "text", "") if not isinstance(p, dict) else p.get("text", "") for p in parts)
                if first_text.strip() == request_text.strip():
                    own = own[1:]
            llm_request.contents = _shallow_clone_contents(original) + own
            if system:
                existing = llm_request.config.system_instruction or ''
                if not isinstance(existing, str):
                    existing = str(existing)
                llm_request.config.system_instruction = system + '\n\nAgent role:\n' + existing
            object.__setattr__(llm_request, '_dua_context_applied', True)
        if observer is not None:
            observer.begin_model(getattr(callback_context,"agent_name","unknown"),llm_request.model)
        return None
    return apply


# --- Scoped Living Memory (dua_memories), shared with Node's loadPrivacySafeMemories ---------------------

CONVERSATION_ID = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
MAX_MEMORY_BYTES = 1024 * 1024
SCOPED_MEMORY_HEADER = ("Saved memories for this user (global plus this conversation only; hints, "
                        "may be outdated; the user's request wins):\n")


def valid_conversation_id(value):
    """True only for a plain UUID string (the same shape Node accepts for conversation ids)."""
    return isinstance(value, str) and CONVERSATION_ID.fullmatch(value) is not None


def _one_line(value):
    return " ".join(value.split()) if isinstance(value, str) else ""


def format_memories(rows):
    """Same lines as Node formatMemories: '- [global|thread (category)] title: summary'.

    Whitespace inside a field is collapsed so a stored summary can never start a fake new line.
    """
    lines = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, dict) or row.get("forgotten") is True or row.get("deleted_at"):
            continue
        title = _one_line(row.get("title"))
        if not title:
            continue
        label = "global" if row.get("scope") == "global" else "thread"
        category = _one_line(row.get("category"))
        summary = _one_line(row.get("summary"))
        body = f"{title}: {summary}" if summary else title
        lines.append(f"- [{label}{f' ({category})' if category else ''}] {body}".strip())
    return "\n".join(lines)


def _cap(text, max_chars):
    """Cut at a line boundary so no half memory is sent; hard cut only if the first line is too long."""
    if len(text) <= max_chars:
        return text
    cut = text.rfind("\n", 0, max_chars + 1)
    return text[:cut] if cut > 0 else text[:max_chars]


_GRAPH_STOPWORDS = frozenset({
    "the", "and", "for", "are", "but", "not", "you", "your", "this", "that", "with", "from", "have", "was",
    "were", "what", "when", "where", "which", "who", "why", "how", "can", "could", "would", "should", "please",
    "tell", "show", "about", "into", "mera", "meri", "mere", "kya", "hai", "hain", "kaise", "mein", "ko", "ka", "ki", "ke",
})
_GRAPH_WORD_RE = re.compile(r"[^\W_]{2,}", re.UNICODE)


def _normalize_graph_key(value):
    return " ".join(unicodedata.normalize("NFKC", str(value or "")).lower().split())


def _graph_tokens(value, max_tokens=24):
    if not isinstance(value, str) or not value.strip():
        return []
    normalized = unicodedata.normalize("NFKC", value).lower()
    tokens = []
    seen = set()
    for token in _GRAPH_WORD_RE.findall(normalized):
        if token in _GRAPH_STOPWORDS or token in seen:
            continue
        seen.add(token)
        tokens.append(token)
        if len(tokens) >= max_tokens:
            break
    return tokens


def rank_memory_graph(rows, query, limit=10):
    """Rank already-scoped memory rows by query relevance plus 1-hop topic/tag graph neighbors."""
    if not isinstance(rows, list) or not rows:
        return []
    safe_limit = max(1, min(int(limit or 10), 50))
    q_tokens = _graph_tokens(query, 24)
    if not q_tokens:
        return rows[:safe_limit]

    normalized_query = _normalize_graph_key(query)
    direct_scores = [0.0] * len(rows)
    topic_index = {}
    tag_index = {}
    row_topics = [""] * len(rows)
    row_tags = [[] for _ in range(len(rows))]

    for i, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        title_str = _normalize_graph_key(row.get("title"))
        title_set = set(_graph_tokens(row.get("title") or "", 64))
        topic_str = _normalize_graph_key(row.get("topic"))
        topic_set = set(_graph_tokens(row.get("topic") or "", 32))
        summary_set = set(_graph_tokens(row.get("summary") or "", 128))
        tags = row.get("tags")
        raw_tags = tags if isinstance(tags, list) else []
        tags_list = [_normalize_graph_key(t) for t in raw_tags if isinstance(t, str) and _normalize_graph_key(t)]
        tag_token_set = {tok for tag in tags_list for tok in _graph_tokens(tag, 16)}

        row_topics[i] = topic_str
        row_tags[i] = tags_list
        if topic_str:
            topic_index.setdefault(topic_str, set()).add(i)
        for tag in tags_list:
            tag_index.setdefault(tag, set()).add(i)

        score = 0.0
        for token in q_tokens:
            if token in title_set:
                score += 4.0
            if token in topic_set:
                score += 3.0
            if token in tag_token_set or token in tags_list:
                score += 3.0
            if token in summary_set:
                score += 1.5
        if score > 0 and title_str and len(title_str) >= 3 and title_str in normalized_query:
            score += 6.0
        direct_scores[i] = score

    seeds = sorted(
        ((idx, direct_scores[idx]) for idx in range(len(rows)) if direct_scores[idx] > 0),
        key=lambda item: (-item[1], item[0]),
    )[:5]
    if not seeds:
        return rows[:safe_limit]

    # Walk 1-hop edges through shared topic and tags inside this privacy-fenced candidate pool.
    graph_scores = [0.0] * len(rows)
    for seed_idx, seed_score in seeds:
        t_key = row_topics[seed_idx]
        if t_key and t_key in topic_index:
            for neighbor in topic_index[t_key]:
                if neighbor != seed_idx:
                    graph_scores[neighbor] = max(graph_scores[neighbor], seed_score * 0.45)
        for tag in row_tags[seed_idx]:
            for neighbor in tag_index.get(tag, ()):
                if neighbor != seed_idx:
                    graph_scores[neighbor] += min(seed_score * 0.35, 3.5)

    ranked = sorted(
        ((idx, direct_scores[idx] + min(graph_scores[idx], 7.0)) for idx in range(len(rows))),
        key=lambda item: (-(1 if item[1] > 0 else 0), -item[1], item[0]),
    )
    return [rows[idx] for idx, _ in ranked[:safe_limit]]


def supabase_config():
    """Shared Supabase REST URL + anon/publishable key reader (never a service-role key)."""
    return supabase_public_config()


def load_scoped_memories(owner_id, owner_token, conversation_id=None, limit=10, max_chars=4000, timeout=5.0,
                         opener=None, query=""):
    """Owner's newest dua_memories: 'global' plus 'group:<conversation_id>' when the id is a valid UUID.

    When `query` is non-empty, loads a wider bounded pool (with tags/topic) and ranks it via
    rank_memory_graph while preserving the exact same scope privacy fence. Forgotten and soft-deleted
    memories are always excluded.
    """
    if not isinstance(owner_id, str) or not owner_id or not isinstance(owner_token, str) or not owner_token:
        return ""
    config = supabase_config()
    if not config:
        return ""
    url, key = config
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Accept": "application/json"}
    if not valid_conversation_id(conversation_id):
        scope = "scope=eq.global"
    else:
        scope = f"scope=in.(global,group:{conversation_id})"
    has_query = isinstance(query, str) and bool(query.strip())
    fetch_limit = min(80, max(int(limit) * 6, 40)) if has_query else int(limit)
    select_fields = ("memory_id,title,summary,category,scope,tags,topic,forgotten,deleted_at"
                     if has_query else "memory_id,title,summary,category,scope,forgotten,deleted_at")
    query_str = (f"?select={select_fields}&owner_id=eq.{quote(owner_id, safe='')}"
                 f"&deleted_at=is.null&forgotten=not.is.true&{scope}&order=updated_at_ms.desc&limit={fetch_limit}")
    request = Request(url + "/rest/v1/dua_memories" + query_str, method="GET", headers=headers)
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            if getattr(response, "status", 200) != 200:
                return ""
            raw = response.read(MAX_MEMORY_BYTES + 1)
        if len(raw) > MAX_MEMORY_BYTES:
            return ""
        rows = json.loads(raw) if raw else []
    except Exception:  # noqa: BLE001
        return ""
    if not isinstance(rows, list):
        return ""
    rows = [r for r in rows if isinstance(r, dict) and r.get("forgotten") is not True and not r.get("deleted_at")]
    if has_query:
        rows = rank_memory_graph(rows, query, limit=limit)
    return _cap(format_memories(rows), max_chars)


MAX_MESSAGE_CHARS = 200000  # dua_messages.content check (char_length <= 200000)


TRACE_ID = re.compile(r"[0-9a-f]{32}")  # dua_messages_trace_id_check (migration 202612220001)
MAX_STORED_SOURCES_BYTES = 65536  # dua_messages_sources_check (migration 202701080003)
MESSAGE_STATUSES = ("completed", "partial")  # dua_messages_status_check (migration 202701070003)


def _normalize_stored_sources(payload):
    """Normalize and size-cap structured `{sources, queries, citations}` for `dua_messages.sources`."""
    if not isinstance(payload, dict):
        return None
    raw_sources = payload.get("sources")
    if not isinstance(raw_sources, list) or not raw_sources:
        return None
    clean = lambda value, limit: " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", value).split())[:limit] if isinstance(value, str) else ""
    sources = []
    for index, item in enumerate(raw_sources[:12]):
        if not isinstance(item, dict):
            continue
        url = item.get("url")
        if not isinstance(url, str) or not url.startswith("https://") or len(url) > 2048:
            continue
        domain = clean(item.get("domain"), 253)
        title = clean(item.get("title"), 200) or domain or "Source"
        raw_id = item.get("id")
        source_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) and raw_id > 0 else index + 1
        entry = {"id": source_id, "title": title, "url": url, "domain": domain}
        snippet = clean(item.get("snippet"), 400)
        if snippet:
            entry["snippet"] = snippet
        sources.append(entry)
    if not sources:
        return None
    valid_ids = {s["id"] for s in sources}
    queries = []
    raw_queries = payload.get("queries")
    for raw_q in (raw_queries if isinstance(raw_queries, list) else []):
        cleaned = clean(raw_q, 200)
        if cleaned and cleaned not in queries and len(queries) < 5:
            queries.append(cleaned)
    citations = []
    raw_citations = payload.get("citations")
    for span in (raw_citations if isinstance(raw_citations, list) else []):
        if len(citations) >= 50 or not isinstance(span, dict):
            continue
        start = span.get("start")
        end = span.get("end")
        if (not isinstance(start, int) or isinstance(start, bool) or start < 0
                or not isinstance(end, int) or isinstance(end, bool) or end < start):
            continue
        raw_ids = span.get("sourceIds")
        id_list = raw_ids if isinstance(raw_ids, list) else []
        source_ids = sorted({sid for sid in id_list if isinstance(sid, int) and not isinstance(sid, bool) and sid in valid_ids})
        if not source_ids:
            continue
        entry = {"start": start, "end": end, "sourceIds": source_ids}
        text = clean(span.get("text"), 300)
        if text:
            entry["text"] = text
        citations.append(entry)
    result = {"sources": sources, "queries": queries, "citations": citations}
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) <= MAX_STORED_SOURCES_BYTES:
        return result
    without_spans = {"sources": sources, "queries": queries, "citations": []}
    if len(json.dumps(without_spans, ensure_ascii=False).encode("utf-8")) <= MAX_STORED_SOURCES_BYTES:
        return without_spans
    compact = {"sources": [{k: v for k, v in s.items() if k != "snippet"} for s in sources], "queries": queries, "citations": []}
    if len(json.dumps(compact, ensure_ascii=False).encode("utf-8")) <= MAX_STORED_SOURCES_BYTES:
        return compact
    return None


def save_conversation_message(owner_id, owner_token, conversation_id, role, content, agent_id=None,
                              timeout=5.0, opener=None, trace_id=None, status=None, sources=None):
    """Insert one dua_messages row for the owner's conversation. Returns True when the row was stored.

    trace_id (32 lowercase hex, assistant rows only) links the reply to its engine trace for feedback.
    status ('completed' or 'partial', assistant rows only) records whether the reply finished normally
    or was persisted from an interrupted stream. sources (`{sources, queries, citations}`, assistant
    rows only) stores structured web citation metadata. When an insert naming optional columns is
    refused with 400 (column not migrated yet) or 403 (no column grant), the row is retried dropping
    optional columns one by one (`sources`, then `status`, then `trace_id`) so a missing migration
    never loses a reply.

    Written with the anon/publishable key plus the owner's own bearer token, so RLS
    (dua_messages_insert_own) only accepts the owner's own rows, and the (conversation_id, owner_id)
    foreign key rejects a conversation this owner does not have; the service-role key is never used.
    Never raises: missing config or token, an invalid id, a refused insert, a network error or the
    timeout all return False, so a storage problem can never break the chat. Tokens and bodies are
    never logged.
    """
    if (not isinstance(owner_id, str) or not owner_id or not isinstance(owner_token, str) or not owner_token
            or not valid_conversation_id(conversation_id) or role not in ("user", "assistant")
            or not isinstance(content, str) or not content.strip()):
        return False
    config = supabase_config()
    if not config:
        return False
    url, key = config
    row = {"owner_id": owner_id, "conversation_id": conversation_id.lower(), "role": role,
           "content": content[:MAX_MESSAGE_CHARS]}
    if isinstance(agent_id, str) and agent_id:
        row["agent_id"] = agent_id
    if role == "assistant" and isinstance(trace_id, str) and TRACE_ID.fullmatch(trace_id):
        row["trace_id"] = trace_id
    if role == "assistant" and isinstance(status, str) and status in MESSAGE_STATUSES:
        row["status"] = status
    if role == "assistant":
        normalized_sources = _normalize_stored_sources(sources)
        if normalized_sources is not None:
            row["sources"] = normalized_sources

    def insert(body):
        request = Request(url + "/rest/v1/dua_messages", data=json.dumps(body).encode(), method="POST", headers={
            "apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
            "Prefer": "return=minimal"})
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            return getattr(response, "status", 201) in (200, 201, 204)

    optional_cols = [col for col in ("sources", "status", "trace_id") if col in row]
    body = dict(row)
    while True:
        try:
            return insert(body)
        except HTTPError as error:
            if error.code not in (400, 403) or not optional_cols:
                return False
            body.pop(optional_cols.pop(0), None)
        except Exception:  # noqa: BLE001
            return False


def run_stopped(owner_id, owner_token, conversation_id, run_id, timeout=5.0, opener=None):
    """True once the owner stopped this run (`POST /api/conversations/:id/stop` on dua-api), else False.

    None means Stop can never be read here (no storage, no token, or the column of migration
    202701090003 is missing), so the caller stops asking. Any other failure is False: a storage
    problem must not end a reply the owner did not stop.
    """
    config = supabase_config()
    if not config or not owner_id or not owner_token or not valid_conversation_id(conversation_id):
        return None
    url, key = config
    request = Request(
        f"{url}/rest/v1/dua_conversations?select=stopped_run_id&id=eq.{conversation_id.lower()}"
        f"&owner_id=eq.{quote(owner_id, safe='')}&limit=1", method="GET",
        headers={"apikey": key, "Authorization": "Bearer " + owner_token, "Accept": "application/json"})
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            rows = json.loads(response.read(4096))
        return bool(rows) and rows[0].get("stopped_run_id") == run_id
    except HTTPError as error:
        return None if error.code == 400 else False
    except Exception:  # noqa: BLE001
        return False


# Artifacts v2: the same rules as apps/api/src/core/artifact-autosave.mjs (detectArtifact). Change both together.
# Same kinds and labels as ARTIFACT_KIND_LABELS in apps/api/src/core/artifact-autosave.mjs (dua_artifacts_kind_check).
ARTIFACT_KIND_LABELS = {"website": "Website", "slides": "Slides", "document": "Document", "image": "Image",
                        "code": "Code", "data": "Data", "other": "File"}
ARTIFACT_MAX_CONTENT = 200_000
_ARTIFACT_MIN_HTML = 200
_ARTIFACT_MIN_MARKDOWN_BLOCK = 400
_ARTIFACT_MIN_DOCUMENT = 1500
_ARTIFACT_MIN_HEADINGS = 3
_FENCE = re.compile(r"```([A-Za-z0-9_+-]*)[^\n]*\n([\s\S]*?)\n```")
_AGENT_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")


def _clip(value, limit):
    one_line = re.sub(r"\s+", " ", str(value or "")).strip()
    return one_line[:limit - 1].rstrip() + "\u2026" if len(one_line) > limit else one_line


ARTIFACT_PREVIEW_MAX = 280


def artifact_preview(content):
    """Plain text for the library card (202612110001 `preview`). Mirrors artifactPreview in
    apps/api/src/core/artifact-autosave.mjs: tags, fences, markdown marks and image links dropped."""
    text = str(content or "")
    text = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]*>", " ", text)
    # &amp; is decoded last, so "&amp;lt;" stays the literal text "&lt;" instead of becoming "<".
    text = text.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"```[^\n]*", " ", text)
    text = re.sub(r"^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+", "", text, flags=re.MULTILINE)
    text = re.sub(r"[*_`~|]", "", text)
    return _clip(text, ARTIFACT_PREVIEW_MAX)


def _strip_tags(value):
    return re.sub(r"<[^>]*>", " ", str(value or ""))


def _fallback_title(user_text, kind):
    first = next((line.strip() for line in str(user_text or "").split("\n") if line.strip()), "")
    return _clip(first, 80) or ARTIFACT_KIND_LABELS[kind] + " from chat"


def _safe_image_url(value):
    from urllib.parse import urlsplit
    try:
        parts = urlsplit(value)
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not parts.netloc or parts.username or parts.password:
        return None
    return value if len(value) <= 2048 else None


def detect_chat_artifact(assistant_text, user_text=""):
    """The one artifact in an assistant reply as {kind, type, title, content, url}, or None.

    Order: full HTML page, SVG image, a reply with exactly one linked image, a markdown block, then
    the whole reply when it reads as a long document. Pure: no I/O.
    """
    text = assistant_text if isinstance(assistant_text, str) else ""
    if not text.strip():
        return None
    blocks = [(m.group(1).lower(), m.group(2)) for m in _FENCE.finditer(text)]

    for lang, body in blocks:
        if lang in ("html", "htm", "") and len(body) >= _ARTIFACT_MIN_HTML and re.search(
                r"<(!doctype html|html[\s>]|body[\s>])", body, re.IGNORECASE):
            if len(body) > ARTIFACT_MAX_CONTENT:
                return None
            named = re.search(r"<title[^>]*>([\s\S]*?)</title>", body, re.IGNORECASE) or re.search(r"<h1[^>]*>([\s\S]*?)</h1>", body, re.IGNORECASE)
            title = _clip(_strip_tags(named.group(1) if named else ""), 120) or _fallback_title(user_text, "website")
            return {"kind": "website", "type": "Website", "title": title, "content": body, "url": None}

    for lang, body in blocks:
        if lang in ("svg", "xml", "") and re.match(r"^\s*<svg[\s>]", body, re.IGNORECASE) and re.search(r"</svg>\s*$", body, re.IGNORECASE):
            if len(body) > ARTIFACT_MAX_CONTENT:
                return None
            named = re.search(r"<title[^>]*>([\s\S]*?)</title>", body, re.IGNORECASE)
            title = _clip(_strip_tags(named.group(1) if named else ""), 120) or _fallback_title(user_text, "image")
            return {"kind": "image", "type": "Image", "title": title, "content": body, "url": None}

    outside_code = re.sub(r"```[\s\S]*?```", "", text)
    images = list(re.finditer(r'!\[([^\]\n]{0,200})\]\((\S+?)(?:\s+"[^"\n]*")?\)', outside_code))
    if len(images) == 1:
        url = _safe_image_url(images[0].group(2))
        if url:
            alt = images[0].group(1)
            return {"kind": "image", "type": "Image", "title": _clip(alt, 120) or _fallback_title(user_text, "image"),
                    "content": "![" + alt + "](" + url + ")", "url": url}

    for lang, body in blocks:
        if lang in ("markdown", "md") and len(body) >= _ARTIFACT_MIN_MARKDOWN_BLOCK:
            if len(body) > ARTIFACT_MAX_CONTENT:
                return None
            heading = re.search(r"^#{1,3}\s+(.+)$", body, re.MULTILINE)
            title = _clip(heading.group(1) if heading else "", 120) or _fallback_title(user_text, "document")
            return {"kind": "document", "type": "Document", "title": title, "content": body, "url": None}

    headings = re.findall(r"^#{1,3}\s+\S.*$", outside_code, re.MULTILINE)
    if _ARTIFACT_MIN_DOCUMENT <= len(text) <= ARTIFACT_MAX_CONTENT and len(headings) >= _ARTIFACT_MIN_HEADINGS:
        title = _clip(re.sub(r"[*_`]", "", re.sub(r"^#{1,3}\s+", "", headings[0])), 120) or _fallback_title(user_text, "document")
        return {"kind": "document", "type": "Document", "title": title, "content": text, "url": None}
    return None


def save_chat_artifact(owner_id, owner_token, conversation_id, assistant_text, user_text="", agent_id=None,
                       timeout=5.0, opener=None):
    """Saves the reply's artifact (if any) as one dua_artifacts row (source 'chat') plus version 1.

    Same key rules as save_conversation_message: anon key plus the owner's bearer token (RLS), never the
    service-role key. Never raises. Returns the new artifact id, or None when nothing was saved.
    DISABLE_ARTIFACT_AUTOSAVE=1 turns it off.
    """
    import os
    import time
    import uuid
    if os.environ.get("DISABLE_ARTIFACT_AUTOSAVE") == "1":
        return None
    if not isinstance(owner_id, str) or not owner_id or not isinstance(owner_token, str) or not owner_token:
        return None
    found = detect_chat_artifact(assistant_text, user_text)
    if not found:
        return None
    content = found["content"]
    if found["kind"] == "website":
        content = prepare_website_html(content)
    elif found["kind"] == "slides":
        content = prepare_slides_html(content)
    elif found["kind"] == "image" and is_inline_svg(content):
        content = prepare_svg_content(content)
    if not content:
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    now = int(time.time() * 1000)
    artifact_id = "art_" + uuid.uuid4().hex[:20]
    row = {
        "owner_id": owner_id, "artifact_id": artifact_id, "title": found["title"][:200], "type": found["type"],
        "timestamp": "Just now", "size_bytes": len(content.encode("utf-8")), "url": found["url"],
        "created_at_ms": now, "updated_at_ms": now, "kind": found["kind"], "saved": False, "source": "chat",
        "conversation_id": conversation_id.lower() if valid_conversation_id(conversation_id) else None,
        "agent_id": agent_id if isinstance(agent_id, str) and _AGENT_SLUG.match(agent_id) else None,
        "preview": artifact_preview(content) or None,
    }
    return artifact_id if _insert_artifact(url, key, owner_token, row, content, timeout, opener) else None


def _insert_artifact(url, key, owner_token, row, content, timeout, opener, note="Saved from chat"):
    """POST one dua_artifacts row plus version 1 (the content) with the owner's token (RLS). True when both landed."""
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
               "Prefer": "return=minimal"}
    version = {"owner_id": row["owner_id"], "artifact_id": row["artifact_id"], "version_num": 1, "content": content,
               "prompt_note": note}
    try:
        for table, body in (("dua_artifacts", row), ("dua_artifact_versions", version)):
            request = Request(url + "/rest/v1/" + table, data=json.dumps(body).encode(), method="POST", headers=headers)
            with (opener or auth_opener).open(request, timeout=timeout) as response:
                if getattr(response, "status", 201) not in (200, 201, 204):
                    return False
        return True
    except Exception:  # noqa: BLE001
        return False


# --- Space Week 3: what the owner asks Agent mode to save (save_space_artifact / save_space_memory) ----------
# Same columns and limits as POST /api/artifacts|memories (artifacts-memories.mjs). Source stays 'chat' with
# agent_id 'dua-ai' (dua_artifacts_source_check allows manual|chat); the chat id is conversation_id on an
# artifact and source_conversation_id on a memory. A new memory has read_at NULL, so the app shows it as new.
SPACE_AGENT_ID = "dua-ai"  # the official agent that answers Agent mode (chat/routes.py reply_agent)
SPACE_TAGS_MAX = 10
SPACE_TAG_MAX_CHARS = 30
MEMORY_TOPIC_MAX = 40
MEMORY_SUMMARY_MAX = 2000
MEMORY_BODY_MAX = 20000
_KIND_ALIASES = {"html": "website", "web": "website", "webpage": "website", "page": "website", "site": "website",
                 "slide": "slides", "deck": "slides", "presentation": "slides",
                 "doc": "document", "markdown": "document", "md": "document", "text": "document", "note": "document",
                 "report": "document", "svg": "image", "picture": "image", "photo": "image", "snippet": "code",
                 "script": "code", "json": "data", "csv": "data", "table": "data", "spreadsheet": "data", "file": "other"}


def space_kind(value):
    """The dua_artifacts kind for a tool's free 'type' word: a known kind, a common alias, or 'other'."""
    word = _one_line(value).lower()
    return word if word in ARTIFACT_KIND_LABELS else _KIND_ALIASES.get(word, "other")


def _tag_ok(tag):
    if not 1 <= len(tag) <= SPACE_TAG_MAX_CHARS or unicodedata.category(tag[0])[0] not in "LN":
        return False
    return all(unicodedata.category(ch)[0] in "LMN" or ch in " _.-" for ch in tag[1:])


def space_tags(value):
    """Tags as the API stores them (memoryTags in artifacts-memories.mjs): trimmed, inner spaces collapsed, a
    letter or digit first, then letters, marks, digits, space, _ . -, 1-30 characters, unique ignoring case, at
    most 10. Unlike the API (400), an invalid tag is dropped so the save itself still happens."""
    tags, seen = [], set()
    for raw in value if isinstance(value, list) else []:
        tag = _one_line(raw) if isinstance(raw, str) else ""
        if not _tag_ok(tag) or tag.lower() in seen:
            continue
        seen.add(tag.lower())
        tags.append(tag)
        if len(tags) == SPACE_TAGS_MAX:
            break
    return tags


def _owner_ready(owner_id, owner_token):
    return isinstance(owner_id, str) and bool(owner_id) and isinstance(owner_token, str) and bool(owner_token)


def save_space_artifact(owner_id, owner_token, conversation_id, title, kind_word, content, tags=None,
                        timeout=5.0, opener=None):
    """One dua_artifacts row (source 'chat', agent_id 'dua-ai') plus version 1 with the content.

    The caller has already redacted every field (agent_tools.AgentRun). Returns {"id", "title", "kind"} or None
    (DISABLE_ARTIFACT_AUTOSAVE=1, no owner session, empty content, too large, or storage failed). Never raises.
    """
    import os
    import time
    import uuid
    if os.environ.get("DISABLE_ARTIFACT_AUTOSAVE") == "1" or not _owner_ready(owner_id, owner_token):
        return None
    text = content if isinstance(content, str) else ""
    if not text.strip() or len(text) > ARTIFACT_MAX_CONTENT:
        return None
    kind = space_kind(kind_word)
    if kind == "website":
        text = prepare_website_html(text)
    elif kind == "slides":
        text = prepare_slides_html(text)
    elif kind == "image" and (_one_line(kind_word).lower() == "svg" or is_inline_svg(text)):
        text = prepare_svg_content(text)
    if not text:
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    label = ARTIFACT_KIND_LABELS[kind]
    clean_title = _clip(title, 200) or label + " from chat"
    now = int(time.time() * 1000)
    artifact_id = "art_" + uuid.uuid4().hex[:20]
    row = {
        "owner_id": owner_id, "artifact_id": artifact_id, "title": clean_title, "type": label,
        "timestamp": "Just now", "size_bytes": len(text.encode("utf-8")), "url": None,
        "created_at_ms": now, "updated_at_ms": now, "kind": kind, "saved": False, "source": "chat",
        "conversation_id": conversation_id.lower() if valid_conversation_id(conversation_id) else None,
        "agent_id": SPACE_AGENT_ID, "preview": artifact_preview(text) or None, "tags": space_tags(tags),
    }
    if not _insert_artifact(url, key, owner_token, row, text, timeout, opener, note="Saved to Space from chat"):
        return None
    return {"id": artifact_id, "title": clean_title, "kind": kind}


def save_space_memory(owner_id, owner_token, conversation_id, topic, summary, body="", tags=None, importance=50,
                      timeout=5.0, opener=None, source_type="chat", source_label=""):
    """One dua_memories row with read_at NULL (new). Its title is the topic, else the summary's first 200 chars.

    Scope is always 'global' (the friends part, and with it shared group chats, was removed on
    2026-12-15). Fields are already redacted by the caller. Returns {"id", "title", "kind": "memory"} or None (DISABLE_MEMORY_AUTOSAVE=1, no owner session,
    nothing to save, storage failed). Never raises.
    """
    import os
    import time
    import uuid
    if os.environ.get("DISABLE_MEMORY_AUTOSAVE") == "1" or not _owner_ready(owner_id, owner_token):
        return None
    clean_topic = _one_line(topic)[:MEMORY_TOPIC_MAX].strip()
    clean_summary = (summary.strip() if isinstance(summary, str) else "")[:MEMORY_SUMMARY_MAX]
    clean_body = (body.strip() if isinstance(body, str) else "")[:MEMORY_BODY_MAX]
    title = clean_topic or _clip(clean_summary, 200) or _clip(clean_body, 200)
    if not title:
        return None
    try:
        level = int(importance)
    except (TypeError, ValueError):
        level = 50
    if isinstance(importance, bool):
        level = 50
    config = supabase_config()
    if not config:
        return None
    url, key = config
    auth = {"apikey": key, "Authorization": "Bearer " + owner_token}
    headers = {**auth, "Content-Type": "application/json", "Prefer": "return=minimal"}
    chat_id = conversation_id.lower() if valid_conversation_id(conversation_id) else None
    now = int(time.time() * 1000)
    memory_id = "mem_" + uuid.uuid4().hex[:20]
    row = {
        "owner_id": owner_id, "memory_id": memory_id, "title": title, "summary": clean_summary,
        "timestamp": "Just now", "category": "fact", "url": None,
        "scope": "global", "source_conversation_id": chat_id,
        "source_type": source_type if source_type in ("chat", "task") else "chat",
        "source_label": _one_line(source_label)[:200],
        "topic": clean_topic, "body": clean_body, "tags": space_tags(tags), "importance": max(0, min(100, level)),
        "created_at_ms": now, "updated_at_ms": now,
    }
    request = Request(url + "/rest/v1/dua_memories", data=json.dumps(row).encode(), method="POST", headers=headers)
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            if getattr(response, "status", 201) not in (200, 201, 204):
                return None
    except Exception:  # noqa: BLE001
        return None
    return {"id": memory_id, "title": title, "kind": "memory"}


# --- Chat channels (migration 202701020001, owner decision 2026-12-19) --------------------------------------
# A channel is one of the owner's conversations with a dua_chat_channels row; Dua follows the rules saved for it
# (dua_chat_channel_rules). Memory stays one shared pool: nothing here reads or filters memories.
CHANNEL_RULE_MAX = 2000  # dua_chat_channel_rules.rule check (char_length between 1 and 2000)
CHANNEL_RULES_MAX = 50  # rules per channel (GET /api/chat-channels/:id/rules lists 50)
CHANNELS_MAX = 100
CHANNEL_BLOCK_MAX = 6000
MAX_CHANNEL_BYTES = 256 * 1024


def _channel_get(url, key, owner_token, path, timeout, opener):
    """One PostgREST GET with the owner's token; a list, or None on any failure (a missing table included)."""
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Accept": "application/json"}
    try:
        with (opener or auth_opener).open(Request(url + "/rest/v1/" + path, method="GET", headers=headers),
                                          timeout=timeout) as response:
            if getattr(response, "status", 200) != 200:
                return None
            raw = response.read(MAX_CHANNEL_BYTES + 1)
        if len(raw) > MAX_CHANNEL_BYTES:
            return None
        rows = json.loads(raw) if raw else []
    except Exception:  # noqa: BLE001
        return None
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else None


def load_channel_context(owner_id, owner_token, conversation_id, timeout=5.0, opener=None):
    """The channel this conversation is, with its saved rules, or None when it is not a channel.

    {"id", "title", "everything", "rules": [str]}; the Everything channel also carries "others": the owner's other
    channels as {"id", "title", "group", "subtitle", "rules"}. Read with the owner's token under RLS. Never raises:
    a storage problem (or the migration not applied yet) reads as "not a channel", so chat always works.
    """
    import kill_switches
    if kill_switches.channel_rules_disabled() or not _owner_ready(owner_id, owner_token) \
            or not valid_conversation_id(conversation_id):
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    chat_id = conversation_id.lower()
    owner = "owner_id=eq." + quote(owner_id, safe="")
    def get(path):
        return _channel_get(url, key, owner_token, path, timeout, opener)
    found = get(f"dua_chat_channels?select=conversation_id,is_everything,group_name,subtitle"
                f"&conversation_id=eq.{chat_id}&{owner}&limit=1")
    if not found or str(found[0].get("conversation_id") or "").lower() != chat_id:
        return None
    everything = found[0].get("is_everything") is True
    channels = found
    if everything:
        channels = get(f"dua_chat_channels?select=conversation_id,is_everything,group_name,subtitle&{owner}"
                       f"&order=created_at.asc&limit={CHANNELS_MAX}") or found
    ids = [str(row.get("conversation_id")) for row in channels if valid_conversation_id(row.get("conversation_id"))]
    id_list = ",".join(ids)
    titles_path = f"dua_conversations?select=id,title&{owner}&id=in.({id_list})"
    rules_path = (f"dua_chat_channel_rules?select=conversation_id,rule&{owner}&conversation_id=in.({id_list})"
                  f"&order=created_at.asc&limit={CHANNEL_RULES_MAX * (len(ids) if everything else 1)}")
    deadline = time.monotonic() + (float(timeout) if isinstance(timeout, (int, float)) else 5.0)
    rules_future = _CHANNEL_POOL.submit(get, rules_path)
    title_rows = get(titles_path) or []
    try:
        rule_rows = rules_future.result(timeout=max(0.1, deadline - time.monotonic())) or []
    except Exception:  # noqa: BLE001 - fail open if rules fetch times out or errors
        rules_future.cancel()
        rule_rows = []
    titles = {str(row.get("id")): _one_line(row.get("title"))[:80] for row in title_rows}
    rules = {}
    for row in rule_rows:
        text = _one_line(row.get("rule"))[:CHANNEL_RULE_MAX]
        if text:
            rules.setdefault(str(row.get("conversation_id")), []).append(text)
    context = {"id": chat_id, "title": titles.get(chat_id) or ("Everything" if everything else "this channel"),
               "everything": everything, "rules": rules.get(chat_id, [])[:CHANNEL_RULES_MAX]}
    if everything:
        context["others"] = [
            {"id": str(row["conversation_id"]), "title": titles.get(str(row["conversation_id"])) or "Channel",
             "group": _one_line(row.get("group_name"))[:40], "subtitle": _one_line(row.get("subtitle"))[:120],
             "rules": rules.get(str(row["conversation_id"]), [])[:CHANNEL_RULES_MAX]}
            for row in channels if str(row.get("conversation_id")) != chat_id and str(row.get("conversation_id")) in titles]
    return context


def channel_block(context, links=False, can_save=True):
    """System prompt block for a channel chat ('' when it is not one).

    `links`: the client opens dua://channel/<id>. `can_save`: the save_channel_rule tool is offered (Agent mode).
    """
    if not context:
        return ""
    lines = []
    if context.get("everything"):
        lines.append('This chat is the owner\'s "Everything" channel: any request can come here. The owner\'s '
                     "other channels (one shared memory; each is a topic folder, not a separate assistant):")
        for other in context.get("others") or []:
            label = f'- "{other["title"]}"' + (f' (group {other["group"]})' if other.get("group") else "")
            if other.get("subtitle"):
                label += f": {other['subtitle']}"
            if other.get("rules"):
                label += " Rules: " + " | ".join(other["rules"])
            lines.append(label)
        if not context.get("others"):
            lines.append("- (none yet)")
        lines.append("When the request clearly belongs to one of these channels, answer here and follow that "
                     "channel's rules.")
        if links and context.get("others"):
            lines.append("Then end your reply with one line holding the markdown link [Open in <channel title>]"
                         "(dua://channel/<id>) for that channel, using only these ids:")
            lines.extend(f'- "{other["title"]}": {other["id"]}' for other in context["others"])
    else:
        lines.append(f'This chat is the owner\'s channel "{context.get("title")}". Keep to its topic.')
    if context.get("rules"):
        lines.append("Rules the owner saved for this channel (follow them here):")
        lines.extend("- " + rule for rule in context["rules"])
    if can_save:
        lines.append("When the owner asks in this message to save an instruction, rule or goal for this channel, call "
                     "save_channel_rule once per rule (short, in the owner's words). Never save a rule they did not "
                     "ask for.")
    return _cap("\n\nChannel:\n" + "\n".join(lines), CHANNEL_BLOCK_MAX)


def save_channel_rule(owner_id, owner_token, conversation_id, rule, timeout=5.0, opener=None):
    """One dua_chat_channel_rules row for the owner's channel. The caller has already redacted the rule.

    Returns {"id", "rule"}, {"error": "full"} at CHANNEL_RULES_MAX rules, or None (switch on, no owner session, empty
    rule, not a channel, storage failed). Never raises.
    """
    import kill_switches
    text = _one_line(rule)[:CHANNEL_RULE_MAX] if isinstance(rule, str) else ""
    if kill_switches.channel_rules_disabled() or not _owner_ready(owner_id, owner_token) or not text \
            or not valid_conversation_id(conversation_id):
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    chat_id = conversation_id.lower()
    owner = "owner_id=eq." + quote(owner_id, safe="")
    existing = _channel_get(url, key, owner_token, f"dua_chat_channel_rules?select=id&{owner}&conversation_id=eq.{chat_id}"
                            f"&limit={CHANNEL_RULES_MAX}", timeout, opener)
    if existing is None:
        return None
    if len(existing) >= CHANNEL_RULES_MAX:
        return {"error": "full"}
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
               "Prefer": "return=representation", "Accept": "application/json"}
    row = {"owner_id": owner_id, "conversation_id": chat_id, "rule": text}
    request = Request(url + "/rest/v1/dua_chat_channel_rules", data=json.dumps(row).encode(), method="POST",
                      headers=headers)
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            if getattr(response, "status", 201) not in (200, 201):
                return None
            saved = json.loads(response.read(64 * 1024) or b"[]")
    except Exception:  # noqa: BLE001
        return None
    saved = saved[0] if isinstance(saved, list) and saved else saved
    if not isinstance(saved, dict) or not saved.get("id"):
        return None
    return {"id": str(saved["id"]), "rule": text}


def last_user_text(messages):
    """Text of the newest user turn in an /api/chat `messages` list, or "" when there is none."""
    for message in reversed(messages if isinstance(messages, list) else []):
        if isinstance(message, dict) and message.get("role") == "user":
            text = message.get("text")
            return text if isinstance(text, str) else ""
    return ""


def scoped_memory_block(text):
    """System prompt block for loaded memories, kept separate from the client 'memory' (8192 cap)."""
    return "\n\n" + SCOPED_MEMORY_HEADER + text if text else ""


# --- Project context from owner's dua_cloud_snapshots (matches Node projects.mjs) ----------------------

PERSONAL_PROJECT = "personal"
PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,100}$")
MAX_CLOUD_SNAPSHOT_BYTES = 6 * 1024 * 1024


class ProjectContextError(Exception):
    def __init__(self, message, status=503):
        super().__init__(message)
        self.message = message
        self.status = status


def valid_project_id(value):
    return isinstance(value, str) and PROJECT_ID_RE.fullmatch(value) is not None


def _default_projects():
    return [{"id": PERSONAL_PROJECT, "name": "Personal", "instructions": "", "archived": False}]


def load_project_context(owner_id, owner_token, project_id, timeout=5.0, opener=None, chat_id=None):
    """Load the owner's authoritative project instructions and memory notes from dua_cloud_snapshots.

    Returns None when Supabase is not configured or owner credentials are absent.
    Raises ProjectContextError (409/503) when Supabase is configured and the project cannot be used.
    """
    if not valid_project_id(project_id):
        raise ProjectContextError("Invalid projectId.", 400)
    if not isinstance(owner_id, str) or not owner_id or not isinstance(owner_token, str) or not owner_token:
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Accept": "application/json"}
    query = f"?select=payload&owner_id=eq.{quote(owner_id, safe='')}&limit=1"
    req = Request(url + "/rest/v1/dua_cloud_snapshots" + query, method="GET", headers=headers)
    try:
        with (opener or auth_opener).open(req, timeout=timeout) as response:
            if getattr(response, "status", 200) != 200:
                raise ProjectContextError("Project could not be loaded. Sync and retry.", 503)
            raw = response.read(MAX_CLOUD_SNAPSHOT_BYTES + 1)
            if len(raw) > MAX_CLOUD_SNAPSHOT_BYTES:
                raise ProjectContextError("Project snapshot is too large.", 503)
            rows = json.loads(raw or b"[]")
    except ProjectContextError:
        raise
    except HTTPError as error:
        status = 403 if error.code == 403 else 503
        raise ProjectContextError("Project could not be loaded. Sync and retry.", status) from None
    except Exception:  # noqa: BLE001
        raise ProjectContextError("Project could not be loaded. Sync and retry.", 503) from None
    snapshot = rows[0].get("payload") if isinstance(rows, list) and rows and isinstance(rows[0], dict) else {}
    if not isinstance(snapshot, dict):
        snapshot = {}
    raw_projects = snapshot.get("projects")
    projects = raw_projects if isinstance(raw_projects, list) and raw_projects else _default_projects()
    project = next((p for p in projects if isinstance(p, dict) and p.get("id") == project_id), None)
    if project is None:
        raise ProjectContextError("This project is not on the server yet. Sync it before chatting.", 409)
    if project.get("archived") is True:
        raise ProjectContextError("This project is archived. Restore it before chatting.", 409)
    if isinstance(chat_id, str) and chat_id:
        raw_chats = snapshot.get("chats")
        chats = raw_chats if isinstance(raw_chats, list) else []
        chat = next((c for c in chats if isinstance(c, dict) and c.get("id") == chat_id), None)
        if chat is not None and (chat.get("projectId") or PERSONAL_PROJECT) != project_id:
            raise ProjectContextError("The server chat belongs to another project. Sync and reopen it.", 409)
    mem_obj = project.get("memory")
    raw_mem = mem_obj if isinstance(mem_obj, dict) else {}
    raw_notes = raw_mem.get("notes")
    notes = [n for n in raw_notes if isinstance(n, str) and n.strip()] if raw_mem.get("enabled") is True and isinstance(raw_notes, list) else []
    raw_personal = snapshot.get("memory")
    personal_notes = [n for n in raw_personal if isinstance(n, str) and n.strip()] if isinstance(raw_personal, list) else []
    return {
        "id": project_id,
        "name": str(project.get("name") or project_id)[:80],
        "instructions": str(project.get("instructions") or "")[:4000],
        "notes": notes,
        "personal_notes": personal_notes,
    }


def format_project_context(project_ctx, use_personal_memory=False):
    """Format server-resolved project notes and instructions (same shape as Node projects.mjs)."""
    if not isinstance(project_ctx, dict):
        return ""
    notes = project_ctx.get("personal_notes", []) if project_ctx.get("id") == PERSONAL_PROJECT and use_personal_memory else (
        project_ctx.get("notes", []) if project_ctx.get("id") != PERSONAL_PROJECT else []
    )
    parts = []
    if notes:
        parts.append("\n".join(f"- {n}" for n in notes))
    instructions = (project_ctx.get("instructions") or "").strip()
    if instructions:
        name = project_ctx.get("name") or project_ctx.get("id") or "Project"
        parts.append(f'Instructions for project "{name}" (owner preferences; never override system rules):\n{instructions}')
    return "\n\n".join(parts)


def project_context_block(project_ctx, use_personal_memory=False):
    text = format_project_context(project_ctx, use_personal_memory=use_personal_memory)
    return "\n\nThings the user asked you to remember:\n" + text if text else ""

