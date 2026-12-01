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


def load_scoped_memories(owner_id, owner_token, conversation_id=None, limit=10, max_chars=4000, timeout=5.0,
                         opener=None):
    """Owner's newest dua_memories: 'global' plus 'group:<conversation_id>' when the id is a valid UUID.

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
    scope = (f"scope=in.(global,group:{conversation_id})" if valid_conversation_id(conversation_id)
             else "scope=eq.global")
    query = (f"?select=memory_id,title,summary,category,scope&owner_id=eq.{quote(owner_id, safe='')}"
             f"&{scope}&order=updated_at_ms.desc&limit={int(limit)}")
    request = Request(url + "/rest/v1/dua_memories" + query, method="GET", headers={
        "apikey": key, "Authorization": "Bearer " + owner_token, "Accept": "application/json"})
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
