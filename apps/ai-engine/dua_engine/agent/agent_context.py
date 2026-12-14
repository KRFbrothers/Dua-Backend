"""Preserve validated owner context without importing the SDK on the normal path."""
import copy
import json
import re
import unicodedata
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request

from owner_auth import auth_opener

MAX_TURNS = 24
MAX_TEXT_CHARS = 96_000


def bounded(contents):
    """Keep newest complete multimodal turns; visibly mark omitted older text."""
    result = copy.deepcopy(list(contents or [])[-MAX_TURNS:])
    while result and result[0].role != "user":
        result.pop(0)
    remaining = MAX_TEXT_CHARS
    for content in reversed(result):
        for part in reversed(content.parts or []):
            if part.text:
                text = part.text
                if remaining <= 0:
                    part.text = '[Earlier text omitted: context limit]'
                elif len(text) > remaining:
                    part.text = '[Earlier text omitted: context limit]\n' + text[-remaining:]
                else:
                    part.text = text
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
            llm_request.contents = copy.deepcopy(original) + own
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


def _conversation_has_members(url, headers, conversation_id, timeout, opener):
    """True when the conversation has a member besides its owner (Node conversationHasMembers).

    Fails closed: any error or unreadable answer counts as shared, so global memories stay out.
    """
    request = Request(url + "/rest/v1/dua_conversation_members?select=user_id&conversation_id=eq."
                      + quote(conversation_id, safe="") + "&limit=1", method="GET", headers=headers)
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            if getattr(response, "status", 200) != 200:
                return True
            raw = response.read(MAX_MEMORY_BYTES + 1)
        rows = json.loads(raw) if raw and len(raw) <= MAX_MEMORY_BYTES else None
    except Exception:  # noqa: BLE001 - a failed group check fails closed (treated as shared)
        return True
    return not isinstance(rows, list) or len(rows) > 0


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
    import os
    url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
    key = (os.environ.get("SUPABASE_PUBLISHABLE_KEY") or os.environ.get("SUPABASE_ANON_KEY") or "").strip()
    if not url.startswith("https://") or not key or key.startswith("sb_secret_"):
        return None
    return url, key


def load_scoped_memories(owner_id, owner_token, conversation_id=None, limit=10, max_chars=4000, timeout=5.0,
                         opener=None, query=""):
    """Owner's newest dua_memories: 'global' plus 'group:<conversation_id>' when the id is a valid UUID,
    and only 'group:<conversation_id>' when that conversation is a shared group with members.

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
    elif _conversation_has_members(url, headers, conversation_id, timeout, opener):
        # A shared group: friends read the reply, so the owner's global memories stay out.
        scope = f"scope=eq.group:{conversation_id}"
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
    except Exception:  # noqa: BLE001 - memories are optional; any read failure means none
        return ""
    if not isinstance(rows, list):
        return ""
    rows = [r for r in rows if isinstance(r, dict) and r.get("forgotten") is not True and not r.get("deleted_at")]
    if has_query:
        rows = rank_memory_graph(rows, query, limit=limit)
    return _cap(format_memories(rows), max_chars)


MAX_MESSAGE_CHARS = 200000  # dua_messages.content check (char_length <= 200000)


TRACE_ID = re.compile(r"[0-9a-f]{32}")  # dua_messages_trace_id_check (migration 202612220001)


def save_conversation_message(owner_id, owner_token, conversation_id, role, content, agent_id=None,
                              timeout=5.0, opener=None, trace_id=None):
    """Insert one dua_messages row for the owner's conversation. Returns True when the row was stored.

    trace_id (32 lowercase hex, assistant rows only) links the reply to its engine trace for feedback. When
    the insert with it is refused with 400 (the column is not migrated yet) or 403 (no column grant), the
    row is written once more without it, so a missing migration never loses a reply.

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

    def insert(body):
        request = Request(url + "/rest/v1/dua_messages", data=json.dumps(body).encode(), method="POST", headers={
            "apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
            "Prefer": "return=minimal"})
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            return getattr(response, "status", 201) in (200, 201, 204)

    try:
        return insert(row)
    except HTTPError as error:
        if error.code not in (400, 403) or "trace_id" not in row:
            return False
    except Exception:  # noqa: BLE001 - a storage problem never breaks chat
        return False
    try:
        return insert({k: v for k, v in row.items() if k != "trace_id"})
    except Exception:  # noqa: BLE001 - a storage problem never breaks chat
        return False


# Artifacts v2: the same rules as apps/api/src/core/artifact-autosave.mjs (detectArtifact). Change both together.
# Same kinds and labels as ARTIFACT_KIND_LABELS in apps/api/src/core/artifact-autosave.mjs (dua_artifacts_kind_check).
ARTIFACT_KIND_LABELS = {"website": "Website", "document": "Document", "image": "Image", "code": "Code", "data": "Data",
                        "other": "File"}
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
    config = supabase_config()
    if not config:
        return None
    url, key = config
    now = int(time.time() * 1000)
    artifact_id = "art_" + uuid.uuid4().hex[:20]
    content = found["content"]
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
    except Exception:  # noqa: BLE001 - the artifact library is best effort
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
    clean_title = _clip(title, 200) or label + " from chat"
    if not text.strip() or len(text) > ARTIFACT_MAX_CONTENT:
        return None
    config = supabase_config()
    if not config:
        return None
    url, key = config
    kind = space_kind(kind_word)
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

    Scope follows the privacy fence of load_scoped_memories: a shared group conversation (or a failed check)
    keeps the memory in 'group:<conversation_id>'; otherwise it is global. Fields are already redacted by the
    caller. Returns {"id", "title", "kind": "memory"} or None (DISABLE_MEMORY_AUTOSAVE=1, no owner session,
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
    shared = chat_id is not None and _conversation_has_members(url, {**auth, "Accept": "application/json"}, chat_id,
                                                                timeout, opener)
    now = int(time.time() * 1000)
    memory_id = "mem_" + uuid.uuid4().hex[:20]
    row = {
        "owner_id": owner_id, "memory_id": memory_id, "title": title, "summary": clean_summary,
        "timestamp": "Just now", "category": "fact", "url": None,
        "scope": f"group:{chat_id}" if shared else "global", "source_conversation_id": chat_id,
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
    except Exception:  # noqa: BLE001 - Memory is best effort; the tool reports the failure to the model
        return None
    return {"id": memory_id, "title": title, "kind": "memory"}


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
