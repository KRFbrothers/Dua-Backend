"""Dua AI offers the user two or three short quick replies under its answer (Duet quick-reply chips).

When Dua AI's answer is complete, one small JSON model call writes up to MAX_REPLIES short replies the
user might send next, in the user's language. They go out as one `reply_suggestions` event just before
`done`; the app shows them as chips and a tap sends that text as the user's next message. Nothing else
is called. Fails open: an empty answer, no replies, a reply later than WAIT_SECONDS or any error means
no event, never a failed answer. DUA_DISABLE_REPLY_SUGGESTIONS stops the call (kill_switches.py).
"""
import json
import os
import threading

MAX_REPLIES = 3
REPLY_MAX = 40
WAIT_SECONDS = 0.8
WAIT_MIN_SECONDS = 0.05
WAIT_MAX_SECONDS = 5.0
PREFETCH_MIN_CHARS = 160
SUGGEST_TOKENS = 128
ANSWER_MAX = 3000
USER_MAX = 1000

SUGGEST_PROMPT = (
    "You write quick replies for a chat app. Given the user's last message and the assistant's answer, write up "
    "to three very short replies the USER might tap to send next (for example to answer a question the assistant "
    "asked, pick an option it offered, or ask for the obvious next step). Write them as the user speaking, in the "
    "same language and script the user wrote in. Each reply is at most 6 words, with no emoji and no numbering. "
    "When the answer needs no reply (a greeting, a closed topic), return an empty list. "
    "Reply only with JSON like {\"replies\": [\"...\"]}."
)

SCHEMA = {"type": "OBJECT",
          "properties": {"replies": {"type": "ARRAY", "items": {"type": "STRING"}}},
          "required": ["replies"]}


def wait_seconds_default():
    """Bounded post-answer wait cap in seconds (REPLY_SUGGEST_WAIT_SECONDS, default WAIT_SECONDS)."""
    raw = os.environ.get("REPLY_SUGGEST_WAIT_SECONDS", "").strip()
    if not raw:
        return WAIT_SECONDS
    try:
        value = float(raw)
    except ValueError:
        return WAIT_SECONDS
    return max(WAIT_MIN_SECONDS, min(value, WAIT_MAX_SECONDS))


def clean_replies(raw):
    """At most MAX_REPLIES distinct, trimmed, single-line replies of at most REPLY_MAX characters."""
    if not isinstance(raw, list):
        return []
    replies = []
    for item in raw:
        if not isinstance(item, str):
            continue
        text = " ".join(item.split()).strip(" \"'")
        if not text or len(text) > REPLY_MAX:
            continue
        if any(r.casefold() == text.casefold() for r in replies):
            continue
        replies.append(text)
        if len(replies) == MAX_REPLIES:
            break
    return replies


def suggest(user_text, answer, generate):
    """The `reply_suggestions` event, or None. [generate](prompt, schema) returns the model's JSON text; the
    caller runs it with SUGGEST_PROMPT as the system instruction."""
    answer = (answer or "").strip()
    if not answer:
        return None
    prompt = f"User's last message:\n{(user_text or '')[:USER_MAX]}\n\nAssistant's answer:\n{answer[-ANSWER_MAX:]}"
    try:
        parsed = json.loads(generate(prompt, SCHEMA) or "{}")
    except Exception:  # noqa: BLE001 - fails open: any model or JSON error means no quick replies
        return None
    if not isinstance(parsed, dict):
        return None
    replies = clean_replies(parsed.get("replies"))
    if not replies:
        return None
    return {"type": "reply_suggestions", "replies": replies}


def with_reply_suggestions(produce, user_text, generate, text_of, log=None, wait_seconds=None,
                           prefetch_min_chars=PREFETCH_MIN_CHARS):
    """Wraps a producer: collects streamed answer text (chunks and text SSE events), starts quick-reply
    generation in parallel once sufficient text arrives (or on done for short answers), and waits at most
    the bounded post-answer cap before emitting `reply_suggestions` right before the first `done`."""

    def wrapped(enqueue):
        parts = []
        char_count = 0
        sent = []
        result = {}
        worker_ref = []

        def start_worker(answer_snapshot):
            if worker_ref or not answer_snapshot.strip():
                return

            def work():
                try:
                    result["event"] = suggest(user_text, answer_snapshot, generate)
                except Exception:  # noqa: BLE001 - fails open: the answer is already sent, only the chips are lost
                    if log is not None:
                        log("reply suggestions failed")

            worker = threading.Thread(target=work, name="dua-reply-suggest", daemon=True)
            worker_ref.append(worker)
            worker.start()

        def guarded(kind, chunk=None):
            nonlocal char_count
            delta = ""
            if kind == "chunk" and chunk is not None:
                try:
                    delta = text_of(chunk) or ""
                except Exception:  # noqa: BLE001 - an unreadable chunk adds no text
                    delta = ""
            elif kind == "event" and isinstance(chunk, dict) and chunk.get("type") == "text":
                raw_delta = chunk.get("delta")
                delta = raw_delta if isinstance(raw_delta, str) else ""
            if delta:
                parts.append(delta)
                char_count += len(delta)
                if not worker_ref and char_count >= prefetch_min_chars:
                    start_worker("".join(parts))
            if kind == "done" and not sent:
                sent.append(True)
                if not worker_ref:
                    start_worker("".join(parts))
                if worker_ref:
                    cap = wait_seconds_default() if wait_seconds is None else wait_seconds
                    worker_ref[0].join(cap)
                    event = result.get("event")
                    if event and not enqueue("event", event):
                        return False
            return enqueue(kind, chunk)

        return produce(guarded)

    return wrapped
