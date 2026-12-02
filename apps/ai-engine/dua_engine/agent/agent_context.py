"""Preserve validated owner context without importing the SDK on the normal path."""
import copy
import json
import re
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
        if not isinstance(row, dict):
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
    except Exception:
        return True
    return not isinstance(rows, list) or len(rows) > 0


def load_scoped_memories(owner_id, owner_token, conversation_id=None, limit=10, max_chars=4000, timeout=5.0,
                         opener=None):
    """Owner's newest dua_memories: 'global' plus 'group:<conversation_id>' when the id is a valid UUID,
    and only 'group:<conversation_id>' when that conversation is a shared group with members.

    Read with the anon/publishable key plus the owner's own bearer token, so RLS
    (dua_memories_select_own) keeps it owner-only; the service-role key is never used.
    Fails open: missing config or token, non-200, oversized body, bad JSON, network
    error or timeout all return "" so chat is never blocked. Tokens and bodies are never logged.
    """
    if not isinstance(owner_id, str) or not owner_id or not isinstance(owner_token, str) or not owner_token:
        return ""
    from dua_engine.agent.agent_notes import _config as supabase_config  # shared URL + anon key reader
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
    query = (f"?select=memory_id,title,summary,category,scope&owner_id=eq.{quote(owner_id, safe='')}"
             f"&{scope}&order=updated_at_ms.desc&limit={int(limit)}")
    request = Request(url + "/rest/v1/dua_memories" + query, method="GET", headers=headers)
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            if getattr(response, "status", 200) != 200:
                return ""
            raw = response.read(MAX_MEMORY_BYTES + 1)
        if len(raw) > MAX_MEMORY_BYTES:
            return ""
        rows = json.loads(raw) if raw else []
    except Exception:
        return ""
    return _cap(format_memories(rows), max_chars)


MAX_MESSAGE_CHARS = 200000  # dua_messages.content check (char_length <= 200000)


def save_conversation_message(owner_id, owner_token, conversation_id, role, content, agent_id=None,
                              timeout=5.0, opener=None):
    """Insert one dua_messages row for the owner's conversation. Returns True when the row was stored.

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
    from dua_engine.agent.agent_notes import _config as supabase_config  # shared URL + anon key reader
    config = supabase_config()
    if not config:
        return False
    url, key = config
    row = {"owner_id": owner_id, "conversation_id": conversation_id.lower(), "role": role,
           "content": content[:MAX_MESSAGE_CHARS]}
    if isinstance(agent_id, str) and agent_id:
        row["agent_id"] = agent_id
    request = Request(url + "/rest/v1/dua_messages", data=json.dumps(row).encode(), method="POST", headers={
        "apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
        "Prefer": "return=minimal"})
    try:
        with (opener or auth_opener).open(request, timeout=timeout) as response:
            return getattr(response, "status", 201) in (200, 201, 204)
    except Exception:
        return False


# Artifacts v2: the same rules as apps/api/src/core/artifact-autosave.mjs (detectArtifact). Change both together.
ARTIFACT_KIND_LABELS = {"website": "Website", "document": "Document", "image": "Image"}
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
    text = re.sub(r"<(script|style)[\s\S]*?</\1>", " ", text, flags=re.I)
    text = re.sub(r"<[^>]*>", " ", text)
    # &amp; is decoded last, so "&amp;lt;" stays the literal text "&lt;" instead of becoming "<".
    text = text.replace("&nbsp;", " ").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"```[^\n]*", " ", text)
    text = re.sub(r"^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+", "", text, flags=re.M)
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
                r"<(!doctype html|html[\s>]|body[\s>])", body, re.I):
            if len(body) > ARTIFACT_MAX_CONTENT:
                return None
            named = re.search(r"<title[^>]*>([\s\S]*?)</title>", body, re.I) or re.search(r"<h1[^>]*>([\s\S]*?)</h1>", body, re.I)
            title = _clip(_strip_tags(named.group(1) if named else ""), 120) or _fallback_title(user_text, "website")
            return {"kind": "website", "type": "Website", "title": title, "content": body, "url": None}

    for lang, body in blocks:
        if lang in ("svg", "xml", "") and re.match(r"^\s*<svg[\s>]", body, re.I) and re.search(r"</svg>\s*$", body, re.I):
            if len(body) > ARTIFACT_MAX_CONTENT:
                return None
            named = re.search(r"<title[^>]*>([\s\S]*?)</title>", body, re.I)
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
            heading = re.search(r"^#{1,3}\s+(.+)$", body, re.M)
            title = _clip(heading.group(1) if heading else "", 120) or _fallback_title(user_text, "document")
            return {"kind": "document", "type": "Document", "title": title, "content": body, "url": None}

    headings = re.findall(r"^#{1,3}\s+\S.*$", outside_code, re.M)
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
    from dua_engine.agent.agent_notes import _config as supabase_config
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
    headers = {"apikey": key, "Authorization": "Bearer " + owner_token, "Content-Type": "application/json",
               "Prefer": "return=minimal"}
    version = {"owner_id": owner_id, "artifact_id": artifact_id, "version_num": 1, "content": content,
               "prompt_note": "Saved from chat"}
    try:
        for table, body in (("dua_artifacts", row), ("dua_artifact_versions", version)):
            request = Request(url + "/rest/v1/" + table, data=json.dumps(body).encode(), method="POST", headers=headers)
            with (opener or auth_opener).open(request, timeout=timeout) as response:
                if getattr(response, "status", 201) not in (200, 201, 204):
                    return None
        return artifact_id
    except Exception:
        return None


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
