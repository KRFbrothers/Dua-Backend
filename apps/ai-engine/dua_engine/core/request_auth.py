"""Request authentication, attachment decoding, content building, and title/approval helpers."""
import base64
import binascii
import hmac
import os

from flask import g, jsonify, request

from env_config import production
from owner_auth import OwnerAuthError


def _engine():
    import app as engine
    return engine


class BadRequest(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.message = message
        self.status = status


def app_token_matches():
    """X-Dua-App-Token check. Unset DUA_APP_TOKEN passes only outside production (fail closed)."""
    expected = os.environ.get("DUA_APP_TOKEN", "")
    if not expected:
        return not production()
    sent = request.headers.get("X-Dua-App-Token", "")
    return hmac.compare_digest(sent.encode("utf-8"), expected.encode("utf-8"))


def unauthorized():
    return jsonify({"error": "This Dua AI engine is private."}), 401


def no_store(response, status=200):
    response.headers["Cache-Control"] = "no-store"
    return response, status


def owner_access_error():
    """Owner only, on every route (owner decision 2026-12-09). Friends and invited members get 403:
    Dua AI has no friend, member or gateway path (no chat, tools or MCP)."""
    engine = _engine()
    if not engine.app_token_matches():
        return engine.unauthorized()
    try:
        authorization = request.headers.get("Authorization", "")
        g.owner_id = engine.verify_owner(authorization)
    except OwnerAuthError as error:
        response = jsonify({"error": error.message})
        response.headers["Cache-Control"] = "no-store"
        return response, error.status
    header = request.headers.get("Authorization", "")
    g.owner_token = header.split(" ", 1)[1].strip() if header.lower().startswith("bearer ") else ""
    return None


def decode_attachments(raw):
    engine = _engine()
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > engine.MAX_ATTACHMENTS:
        raise BadRequest("Too many attachments.")
    result = []
    for item in raw:
        if not isinstance(item, dict):
            raise BadRequest("Invalid attachment.")
        mime = str(item.get("mimeType", "")).lower()
        if not mime.startswith(engine.ATTACHMENT_TYPES):
            raise BadRequest("This file type is not supported by the Dua AI engine.", 415)
        try:
            data = base64.b64decode(str(item.get("data", "")), validate=True)
        except (binascii.Error, ValueError):
            raise BadRequest("Invalid attachment.")
        if not data or len(data) > engine.MAX_ATTACHMENT_BYTES:
            raise BadRequest("Attachment is too large.", 413)
        result.append((data, mime))
    return result


def file_context(files):
    """Use supplied text only: Cloud Run cannot dereference private base-backend storage paths."""
    if files is None:
        return ""
    if not isinstance(files, list) or len(files) > 20:
        raise BadRequest("Invalid file metadata.")
    texts = []
    for item in files:
        if not isinstance(item, dict):
            raise BadRequest("Invalid file metadata.")
        for key in ("transcript", "attachmentText", "extractedText", "text"):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                name = str(item.get("name", "file"))[:200]
                texts.append(f"Attached file ({name}):\n{value.strip()}")
                break
    return "\n\n".join(texts)


def build_contents(messages, attachments):
    """Preserve inline parts on their original user turns, plus any supplied file-text fallback."""
    engine = _engine()
    if not isinstance(messages, list) or not messages or len(messages) > engine.MAX_TURNS:
        raise BadRequest("Invalid message history.")
    turns = []
    for message in messages:
        if not isinstance(message, dict) or message.get("role") not in ("user", "model"):
            raise BadRequest("Invalid message history.")
        text = message.get("text", "")
        if not isinstance(text, str):
            raise BadRequest("Invalid message history.")
        extra = message.get("attachmentText")
        if message["role"] == "user" and isinstance(extra, str) and extra.strip():
            text = (text + "\n\n" + extra).strip()
        inline = []
        if message["role"] == "user":
            fallback = file_context(message.get("files"))
            if fallback:
                text = (text + "\n\n" + fallback).strip()
            inline = decode_attachments(message.get("attachments"))
        if len(text) > engine.MAX_TURN_CHARS:
            raise BadRequest("Message is too long.", 413)
        turns.append([message["role"], text, inline])
    while turns and turns[0][0] != "user":  # Gemini conversations start with the user
        turns.pop(0)
    if not turns or turns[-1][0] != "user":
        raise BadRequest("The last message must be from the user.")
    if not turns[-1][1].strip() and not attachments and not turns[-1][2]:
        raise BadRequest("Message is empty")
    # Merge consecutive same-role turns (e.g. a failed reply was dropped) so roles alternate.
    merged = []
    for role, text, inline in turns:
        if merged and merged[-1][0] == role:
            merged[-1][1] = (merged[-1][1] + "\n\n" + text).strip()
            merged[-1][2].extend(inline)
        else:
            merged.append([role, text, inline])
    contents = []
    for index, (role, text, inline) in enumerate(merged):
        parts = [engine.make_part(text=text or " ")]
        parts += [engine.make_part(data=data, mime_type=mime) for data, mime in inline]
        if index == len(merged) - 1:
            parts += [engine.make_part(data=data, mime_type=mime) for data, mime in attachments]
        contents.append(engine.make_content(role, parts))
    return contents


def approval_env(owner_id, owner_token):
    """GitHub client and custom tools for running one approved action (same setup as tool_loop)."""
    from dua_engine.agent import agent_toolkit
    from dua_engine.coding import coding_agent
    github = None
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if token:
        try:
            github = coding_agent.GitHubClient(token, coding_agent.repo_name())
        except coding_agent.CodingError:
            github = None
    return {"custom_tools": agent_toolkit.configured(), "github": github,
            "memory": "", "imagine": None, "request_text": ""}


def clean_title(value, limit=60):
    text = " ".join(str(value or "").replace("\u2028", " ").replace("\u2029", " ").split())
    text = text.strip(" \"'`*#.:;-")
    words = text.split()
    if len(words) > 8:
        text = " ".join(words[:8])
    if len(text) > limit:
        text = text[:limit].rsplit(" ", 1)[0] or text[:limit]
    return "".join(ch for ch in text if ch.isprintable())
