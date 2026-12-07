"""Dua AI suggests one of the user's own agents (Teamily-style "bring an agent into the chat").

dua-api's /api/agent/chat gateway adds `agents` ([{id, name, about}], the caller's personal agents
plus team agents, never a system prompt) to a Dua AI request. While Dua AI answers, one small JSON
model call picks the agent that fits the request, if any. The pick goes out as one
`agent_suggestion` event just before `done`; the app shows a button and nothing is called until the
user taps it (that sends an @mention through dua-api). Fails open: no list, no pick or any error
means no event, never a failed reply.
"""
import json
import re
import threading

MAX_AGENTS = 20
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}$")
OFFICIAL_ID = "dua-ai"
WAIT_SECONDS = 3.0
SUGGEST_TOKENS = 128
REASON_MAX = 160

SUGGEST_PROMPT = (
    "You help Dua AI decide if one of the user's own specialist agents should answer the user's LAST message. "
    "Pick an agent only when its name or description clearly matches the request (for example a writing agent "
    "for a blog post). For greetings, small talk, general questions or anything Dua AI can answer itself, pick "
    "\"none\". Reply only with JSON like {\"agentId\": \"none\", \"reason\": \"\"}. The reason is one short "
    "sentence in the user's language on why that agent fits."
)


def clean_agents(raw):
    """The validated agents list from a request, or [] when absent or malformed (never a 400)."""
    if not isinstance(raw, list):
        return []
    agents = []
    for item in raw[:MAX_AGENTS]:
        if not isinstance(item, dict):
            continue
        agent_id, name, about = item.get("id"), item.get("name"), item.get("about", "")
        if not isinstance(agent_id, str) or not _ID.match(agent_id) or agent_id == OFFICIAL_ID:
            continue
        if not isinstance(name, str) or not name.strip() or not isinstance(about, str):
            continue
        if any(a["id"] == agent_id for a in agents):
            continue
        agents.append({"id": agent_id, "name": name.strip()[:100], "about": about.strip()[:200]})
    return agents


def _listing(agents):
    return "\n".join(f"- {a['id']}: {a['name']}" + (f" ({a['about']})" if a["about"] else "") for a in agents)


def pick(text, agents, generate):
    """agent dict + reason, or None. [generate](prompt, schema) returns the model's JSON text; the caller
    runs it with SUGGEST_PROMPT as the system instruction."""
    if not text or not agents or "@" in text:
        return None
    ids = [a["id"] for a in agents]
    prompt = f"Agents:\n{_listing(agents)}\n\nUser's last message:\n{text[:2000]}"
    schema = {"type": "OBJECT",
              "properties": {"agentId": {"type": "STRING", "enum": ids + ["none"]}, "reason": {"type": "STRING"}},
              "required": ["agentId"]}
    try:
        answer = json.loads(generate(prompt, schema) or "{}")
    except Exception:
        return None
    if not isinstance(answer, dict):
        return None
    chosen = next((a for a in agents if a["id"] == answer.get("agentId")), None)
    if chosen is None:
        return None
    reason = answer.get("reason") if isinstance(answer.get("reason"), str) else ""
    return {"type": "agent_suggestion", "agentId": chosen["id"], "agentName": chosen["name"],
            "reason": reason.strip()[:REASON_MAX]}


def with_suggestion(produce, text, agents, generate, log=None, wait_seconds=WAIT_SECONDS):
    """Wraps a producer: the pick runs beside the reply and is sent just before the first "done"."""
    if not agents or not text or "@" in text:
        return produce
    result = {}

    def work():
        try:
            result["event"] = pick(text, agents, generate)
        except Exception:
            if log is not None:
                log("agent suggestion failed")

    def wrapped(enqueue):
        worker = threading.Thread(target=work, name="dua-agent-suggest", daemon=True)
        worker.start()
        sent = []

        def guarded(kind, chunk=None):
            if kind == "done" and not sent:
                sent.append(True)
                worker.join(wait_seconds)
                event = result.get("event")
                if event and not enqueue("event", event):
                    return False
            return enqueue(kind, chunk)

        return produce(guarded)

    return wrapped
