"""SSE wire formatting and Gemini stream chunk parsing helpers."""
import json
import re

SSE_HEADERS = {
    "Cache-Control": "no-store",
    "X-Accel-Buffering": "no",
    "X-Content-Type-Options": "nosniff",
}


def _engine():
    import app as engine
    return engine


def sse(event):
    return f"event: {event['type']}\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"


def finish_truncated(response_or_chunk):
    try:
        reason = response_or_chunk.candidates[0].finish_reason
        return getattr(reason, "name", str(reason)) == "MAX_TOKENS"
    except (AttributeError, IndexError, TypeError):
        return False


# Compatibility name for existing callers.
is_truncated = finish_truncated


def chat_chunk_text(chunk, include_code=False):
    """Preserve plain-chat part order, rendering hosted code/results as Markdown."""
    engine = _engine()
    try:
        parts = chunk.candidates[0].content.parts or []
    except (AttributeError, IndexError, TypeError):
        parts = []
    if not include_code or not any(getattr(p, "executable_code", None) is not None
                                   or getattr(p, "code_execution_result", None) is not None for p in parts):
        return engine.chunk_text(chunk)
    rendered = []

    def block(text, language):
        # Tool output can contain backticks; keep the whole payload inside its fence.
        fence = "`" * max(3, max((len(m.group()) + 1 for m in re.finditer(r"`+", text)), default=3))
        return "\n\n" + fence + language + "\n" + text + "\n" + fence + "\n\n"

    for part in parts:
        if getattr(part, "thought", False):
            continue
        code = getattr(part, "executable_code", None)
        result = getattr(part, "code_execution_result", None)
        if code is not None:
            language = getattr(code, "language", None)
            language = re.sub(r"[^a-z0-9]", "", str(getattr(language, "name", language) or "python").lower())[:20]
            rendered.append(block(str(getattr(code, "code", "") or ""), language))
        elif result is not None:
            outcome = getattr(result, "outcome", None)
            rendered.append("\n\nCode result (" + str(getattr(outcome, "name", outcome) or "unknown") + "):"
                            + block(str(getattr(result, "output", "") or ""), "text"))
        else:
            rendered.append(getattr(part, "text", None) or "")
    return "".join(rendered)


def merge_chat_sources(sources, response):
    """Use the Agent parser and a request-wide HTTPS URL deduplication/cap."""
    engine = _engine()
    seen = {source["url"] for source in sources}
    for source in engine.grounding_sources(response):
        if len(sources) >= engine.AGENT_MAX_SOURCES:
            break
        if source["url"] not in seen:
            seen.add(source["url"])
            sources.append({**source, "id": len(sources) + 1})


def merge_chat_grounding(state, response):
    """Accumulate `sources`, `queries`, and `citations` across streamed Vertex chunks."""
    engine = _engine()
    meta = engine.grounding_metadata(response)
    sources = state["sources"]
    queries = state["queries"]
    citations = state["citations"]

    url_to_id = {source["url"]: source["id"] for source in sources}
    local_id_to_global = {}
    for source in meta["sources"]:
        url = source["url"]
        if url in url_to_id:
            local_id_to_global[source["id"]] = url_to_id[url]
            continue
        if len(sources) >= engine.AGENT_MAX_SOURCES:
            continue
        new_id = len(sources) + 1
        url_to_id[url] = new_id
        local_id_to_global[source["id"]] = new_id
        sources.append({**source, "id": new_id})

    for query in meta["queries"]:
        if query not in queries and len(queries) < 5:
            queries.append(query)

    span_by_key = {(c["start"], c["end"]): c for c in citations}
    for span in meta["citations"]:
        mapped_ids = sorted({local_id_to_global[sid] for sid in span["sourceIds"] if sid in local_id_to_global})
        if not mapped_ids:
            continue
        key = (span["start"], span["end"])
        existing = span_by_key.get(key)
        if existing is not None:
            existing["sourceIds"] = sorted(set(existing["sourceIds"]) | set(mapped_ids))
            if not existing.get("text") and span.get("text"):
                existing["text"] = span["text"]
            continue
        if len(citations) >= 50:
            continue
        entry = {"start": span["start"], "end": span["end"], "sourceIds": mapped_ids}
        if span.get("text"):
            entry["text"] = span["text"]
        span_by_key[key] = entry
        citations.append(entry)


def chunk_thoughts(chunk):
    """Thought-summary text from a Gemini stream chunk (parts with thought=True); never part of the answer."""
    try:
        parts = chunk.candidates[0].content.parts or []
    except (AttributeError, IndexError, TypeError):
        return ""
    return "".join(p.text for p in parts if getattr(p, "thought", False) is True and isinstance(getattr(p, "text", None), str))


def chunk_usage(chunk):
    """Token counts of a Gemini stream chunk under the names dua-api uses; the last chunk holds the whole reply's."""
    metadata = getattr(chunk, "usage_metadata", None)
    counts = {"inputTokens": getattr(metadata, "prompt_token_count", None),
              "outputTokens": getattr(metadata, "candidates_token_count", None),
              "reasoningTokens": getattr(metadata, "thoughts_token_count", None)}
    return {name: value for name, value in counts.items() if type(value) is int and value >= 0}


def chunk_text(chunk):
    try:
        return chunk.text or ""
    except (AttributeError, ValueError):  # blocked or empty candidate
        return ""
