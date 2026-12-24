"""Three fixed Dua AI task agents. A new agent is a job description plus tools, not a new model.

Research may search. Checker only reads that research. Writer only writes a document
after Checker accepts it. None of them can email, pay, delete, or save memory.
"""

MAX_PROMPT = 4000
MAX_OUTPUT = 12000
MAX_STEPS = 12
ALLOWED_TOOLS = frozenset({"search"})
RESERVED_INPUT_KEYS = frozenset({"memory", "memories", "files", "file", "email", "payment", "delete"})

FIXED_PROHIBITIONS = (
    "Never send email, make payments or spend money, delete anything, or read or save memory. "
    "These restrictions override all other instructions."
)

AGENTS = {
    "research": {
        "name": "Research",
        "tools": ["search"],
        "can": "Search the web and write findings from those results.",
        "cannot": "Email, payment, delete, and memory.",
    },
    "checker": {
        "name": "Checker",
        "tools": [],
        "can": "Read the research and say if it is enough to write from.",
        "cannot": "Search, email, payment, delete, and memory.",
    },
    "writer": {
        "name": "Writer",
        "tools": [],
        "can": "Write one document from the checked research.",
        "cannot": "Search, email, payment, delete, and memory.",
    },
}

RESEARCH_SYSTEM = (
    "You are Research for Dua AI. Use only the web search tool. Write short findings from those results. "
    "If search is missing or empty, say that in one sentence and do not invent sources. "
    "Do not send email, spend money, delete anything, or save memory."
)
CHECKER_SYSTEM = (
    "You are Checker for Dua AI. Read only the research you are given. "
    "The first line must be exactly 'VERDICT: pass' or 'VERDICT: fail'. "
    "Fail when there are no sources, the research says search was unavailable, or the findings do not answer the job. "
    "Do not search, write a new document, send email, spend money, delete anything, or save memory."
)
WRITER_SYSTEM = (
    "You are Writer for Dua AI. Write one markdown document using only the research and the checker note. "
    "Do not add facts that are not in the research. Do not search, send email, spend money, delete anything, or save memory."
)


class StepFailure(Exception):
    def __init__(self, message):
        super().__init__(message)
        self.message = message


def clip(value, limit, *, keep_lines=False):
    raw = str(value or "")
    if keep_lines:
        text = raw.replace("\r\n", "\n").replace("\r", "\n").strip()
        return text[:limit]
    text = " ".join(raw.split())
    return text[:limit]


def _validate_tools(raw_tools):
    if raw_tools is None:
        return []
    if not isinstance(raw_tools, list):
        raise StepFailure("That tool is not allowed.")
    tools = []
    for tool in raw_tools:
        if not isinstance(tool, str):
            raise StepFailure("That tool is not allowed.")
        tool_id = clip(tool, 40)
        if tool_id not in ALLOWED_TOOLS:
            raise StepFailure("That tool is not allowed.")
        if tool_id not in tools:
            tools.append(tool_id)
    return tools


def agents_public():
    return [{"id": key, "name": value["name"], "tools": list(value["tools"]), "can": value["can"], "cannot": value["cannot"]} for key, value in AGENTS.items()]


def default_plan(prompt, team=None):
    title = clip(prompt, 80) or "Dua AI task"
    if not team or not isinstance(team, list):
        return {
            "title": title,
            "agents": agents_public(),
            "steps": [
                {"id": "research", "agent": "research", "title": "Research", "dependsOn": []},
                {"id": "check", "agent": "checker", "title": "Check the research", "dependsOn": ["research"]},
                {"id": "document", "agent": "writer", "title": "Write the document", "dependsOn": ["check"]},
            ],
        }
    steps = []
    agents = []
    seen_ids = set()
    prev = []
    for idx, member in enumerate(team):
        if not isinstance(member, dict):
            continue
        if len(steps) >= MAX_STEPS:
            raise StepFailure("A task can have at most 12 steps.")
        mid = clip(member.get("id") or f"agent_{idx}", 40)
        if not mid or mid.lower() in RESERVED_INPUT_KEYS:
            raise StepFailure("That agent id is not allowed.")
        if mid in seen_ids:
            raise StepFailure("Duplicate agent id in team.")
        seen_ids.add(mid)
        mname = clip(member.get("name") or mid, 40)
        mtools = _validate_tools(member.get("tools"))
        mcan = clip(member.get("can") or f"Assist as {mname}.", 200)
        mcannot = clip(member.get("cannot") or "Unauthorized actions.", 200)
        agents.append({"id": mid, "name": mname, "tools": mtools, "can": mcan, "cannot": mcannot})
        step_id = mid
        steps.append({"id": step_id, "agent": mid, "title": mname, "dependsOn": list(prev)})
        prev = [step_id]
    if not steps:
        return default_plan(prompt, team=None)
    return {
        "title": title,
        "agents": agents,
        "steps": steps,
    }


def checker_passed(text):
    lines = str(text or "").strip().splitlines()
    return bool(lines) and lines[0].strip().lower().startswith("verdict: pass")


def _need(inputs, key):
    value = inputs.get(key) if isinstance(inputs, dict) else None
    text = value.strip() if isinstance(value, str) else ""
    if not text:
        raise StepFailure("The previous step has no result to read.")
    return clip(text, MAX_OUTPUT, keep_lines=True)


def _validate_agent_spec(agent, agent_spec):
    if not isinstance(agent_spec, dict):
        raise StepFailure("That agent is not available.")
    agent_id = clip(agent, 40)
    spec_id = clip(agent_spec.get("id"), 40)
    if not agent_id or not spec_id or spec_id != agent_id or spec_id.lower() in RESERVED_INPUT_KEYS:
        raise StepFailure("That agent is not available.")
    name = clip(agent_spec.get("name"), 40)
    can = clip(agent_spec.get("can"), 200)
    cannot = clip(agent_spec.get("cannot") or "Unauthorized actions.", 200)
    if not name or not can:
        raise StepFailure("That agent is not available.")
    tools = _validate_tools(agent_spec.get("tools"))
    return {"id": spec_id, "name": name, "tools": tools, "can": can, "cannot": cannot}


def _custom_agent_system(spec):
    tool_line = (
        "You may use only the web search tool."
        if "search" in spec["tools"]
        else "You have no tools. Do not search the web."
    )
    return (
        f"You are {spec['name']} for Dua AI. "
        f"What you can do: {spec['can']} "
        f"What you cannot do: {spec['cannot']} "
        f"{tool_line} "
        f"{FIXED_PROHIBITIONS}"
    )


def _filter_custom_inputs(inputs):
    if not isinstance(inputs, dict):
        return {}
    filtered = {}
    for key, value in inputs.items():
        if len(filtered) >= MAX_STEPS:
            break
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        clean_key = clip(key, 40)
        if not clean_key or clean_key.lower() in RESERVED_INPUT_KEYS:
            continue
        clean_value = clip(value, MAX_OUTPUT, keep_lines=True)
        if clean_value:
            filtered[clean_key] = clean_value
    return filtered


def run_agent_step(agent, prompt, inputs, complete, search, agent_spec=None, search_complete=None):
    """Run one agent. `complete(system, user)` returns model text. `search(prompt)` returns findings or None when search is off."""
    if agent in AGENTS:
        job = clip(prompt, MAX_PROMPT)
        if not job:
            raise StepFailure("The job is empty.")
        if agent == "research":
            if search is None:
                raise StepFailure("Search is not connected. Research stopped before any document was written.")
            try:
                findings = search(job)
            except StepFailure:
                raise
            except Exception:  # noqa: BLE001 - any search provider or SDK error stops research cleanly
                raise StepFailure("Search failed. Research stopped before any document was written.")
            findings = clip(findings, MAX_OUTPUT, keep_lines=True)
            if not findings:
                raise StepFailure("Search returned nothing. Research stopped before any document was written.")
            return findings
        if agent == "checker":
            research = _need(inputs, "research")
            text = clip(complete(CHECKER_SYSTEM, f"Job:\n{job}\n\nResearch:\n{research}"), MAX_OUTPUT, keep_lines=True)
            if not checker_passed(text):
                raise StepFailure(clip(text, 300) or "Checker did not accept the research.")
            return text
        research = _need(inputs, "research")
        check = _need(inputs, "check")
        text = clip(complete(WRITER_SYSTEM, f"Job:\n{job}\n\nResearch:\n{research}\n\nChecker:\n{check}"), MAX_OUTPUT, keep_lines=True)
        if not text:
            raise StepFailure("Writer returned an empty document.")
        return text

    spec = _validate_agent_spec(agent, agent_spec)
    job = clip(prompt, MAX_PROMPT)
    if not job:
        raise StepFailure("The job is empty.")
    system = _custom_agent_system(spec)
    dep_inputs = _filter_custom_inputs(inputs)
    sections = [f"Job:\n{job}"]
    for dep_key, dep_val in dep_inputs.items():
        sections.append(f"Input ({dep_key}):\n{dep_val}")
    user_prompt = "\n\n".join(sections)

    if "search" in spec["tools"]:
        if search_complete is None and search is None:
            raise StepFailure("Search is not connected.")
        try:
            raw_output = search_complete(system, user_prompt) if search_complete is not None else search(user_prompt)
        except StepFailure:
            raise
        except Exception:  # noqa: BLE001 - any search provider or SDK error stops the step cleanly
            raise StepFailure("Search failed.")
    else:
        raw_output = complete(system, user_prompt)

    text = clip(raw_output, MAX_OUTPUT, keep_lines=True)
    if not text:
        raise StepFailure(f"{spec['name']} returned an empty result.")
    return text
