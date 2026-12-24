"""AgentRun handler-mapping dispatch, deadline execution, and the legacy tool loop."""
import json
import os
import time
from typing import Any, ClassVar
from urllib.parse import urlsplit

from dua_engine.agent.tool_math import calculate, now_ist
from dua_engine.agent.tool_schemas import (
    ISSUE_READ_TOOLS,
    PROGRESS,
    PYTHON_PROMPT,
    SEARCH_PROMPT,
    SPACE_TOOLS,
    STOPPED_TEXT,
    asks_to_save,
    asks_to_save_rule,
    code_parts,
)

CODING_TOOLS = frozenset({
    "list_files", "read_file", "search_code", "search_workspace", "update_plan",
    "workspace_status", "open_pr_workspace", "edit_file", "workspace_diff", "run_command",
    "import_command_changes", "checkpoint_workspace", "list_workspaces", "restore_workspace",
})
ISSUE_ALL_TOOLS = ISSUE_READ_TOOLS + ("create_issue", "comment_on_issue")
COMPUTER_TOOLS = ("list_computer_files", "read_computer_file")

CANCEL_POLL_SECONDS = 1.0


class DeadlineExceeded(Exception):
    pass


class Cancelled(Exception):
    """The app disconnected (env["cancelled"]() is true): stop spending on this request."""


def _facade():
    from dua_engine.agent import agent_tools
    return agent_tools


def function_calls(response):
    calls = getattr(response, "function_calls", None) or []
    return [(call.name, dict(call.args or {})) for call in calls]


def log(message):
    print(f"[dua-agent] {message}", flush=True)


def call_with_deadline(fn, seconds, tick=None, every=None, cancel=None):
    """Runs fn() in a daemon thread; raises DeadlineExceeded after [seconds]. tick(elapsed) every [every] s.
    [seconds] may be a callable; it is re-read on every wait so a run can extend its own limit mid-run.
    With [cancel], checks it about once a second and raises Cancelled as soon as it returns true.

    A timed-out call keeps running in the background until its own HTTP timeout ends it, but the loop moves on."""
    import threading
    facade = _facade()
    if every is None:
        every = facade.TICK_SECONDS
    box, done = {}, threading.Event()

    def work():
        try:
            box["value"] = fn()
        except BaseException as error:  # noqa: BLE001
            box["error"] = error
        finally:
            done.set()

    if cancel is not None and cancel():
        raise Cancelled()
    threading.Thread(target=work, name="dua-agent-call", daemon=True).start()
    started = time.monotonic()
    next_tick = every
    limit = seconds if callable(seconds) else (lambda: seconds)
    poll_seconds = facade.CANCEL_POLL_SECONDS
    while True:
        elapsed = time.monotonic() - started
        seconds_now = float(limit())  # pyright: ignore[reportArgumentType]
        left = seconds_now - elapsed
        if left <= 0:
            raise DeadlineExceeded()
        wait = min(next_tick - elapsed, left, 1.0 if callable(seconds) else left)
        if cancel is not None:
            wait = min(wait, poll_seconds)
        if done.wait(max(wait, 0)):
            break
        if cancel is not None and cancel():
            raise Cancelled()
        # Same ticks as before: after each full [every] wait, and once more when the deadline arrives.
        if tick is not None and time.monotonic() - started >= min(next_tick, seconds_now):
            next_tick += every
            tick(int(time.monotonic() - started))
    if "error" in box:
        raise box["error"]
    return box.get("value")


class AgentRun:
    """State for one agent request. [env] gives the tool implementations their dependencies (mocked in tests)."""

    def __init__(self, env):
        import threading
        self.lock = threading.RLock()
        self.env = env
        self.counts = {}
        self.sources = []
        self.media = []
        self.facts = []
        self.injection_flagged = False  # a tool result looked like a prompt injection: no Space save this request
        self.space_saved = []  # [{"type", "id"}] rows saved to Space in this request
        self.coding: Any = None
        self.token_budget: Any = None  # set by run(); never read back
        self.status = "ok"  # same default callers use with getattr(agent, "status", "ok")
        self.steps = []
        self.prflow = None
        self.evidence = []  # short tool results, for the optional self-check (agent_verify)
        self.pending = []  # write actions waiting for the user's approval (agent_safety)
        self.cancelled = False
        self.device_images = {}

    def visual_context(self):
        from dua_engine.automation import agent_automation
        with self.lock:
            return agent_automation.vision_content(list(self.device_images.items())) if self.device_images else None

    def stop_requested(self):
        cancelled = self.env.get("cancelled")
        if cancelled is not None and cancelled():
            self.cancelled = True
        return self.cancelled

    def use_budget(self, name):
        with self.lock:
            return self._use_budget(name)

    def _use_budget(self, name):
        """Counts one use of [name]; returns an error dict when its per-request limit is reached."""
        budget = "issue_reads" if name in ISSUE_READ_TOOLS else name
        registry = self.env.get("custom_tools")
        custom = registry.tools.get(name) if registry else None
        limit = _facade().LIMITS.get(budget, custom.limit if custom else None)
        if limit is not None:
            if self.counts.get(budget, 0) >= limit:
                return {"error": f"{name} limit reached for this request ({limit}). Answer with what you have."}
            self.counts[budget] = self.counts.get(budget, 0) + 1
        return None

    def request_approval(self, name, args):
        from dua_engine.agent import agent_safety
        with self.lock:
            try:
                return self._request_approval(name, args)
            except agent_safety.ApprovalError as error:
                # Store refused (fail-closed 503, replay 409, too many 429): tell the model, store and run nothing.
                return {"error": error.message}

    def _request_approval(self, name, args):
        """A write tool call: checked and stored for the user's approval, never executed here."""
        if not self._tool_allowed(name):
            return {"error": f"Tool '{name}' is disabled for this agent. No action was queued."}
        from dua_engine.agent import agent_safety
        from dua_engine.automation import agent_automation
        from dua_engine.coding import coding_agent
        env = self.env
        if name in agent_automation.WRITE_TOOLS:
            try:
                agent_automation.owner(env.get("owner_id"))
            except ValueError as error:
                return {"error": str(error)}
        if name in ("propose_changes", "propose_pr_fix") and env.get("github") is None:
            return {"error": "GitHub tools are not set up."}
        if name in ("create_issue", "comment_on_issue") and (env.get("github") is None or not env["github"].issues_enabled()):
            return {"error": "Issue tools are not set up for this repository."}
        if len(self.pending) >= agent_safety.MAX_PENDING_PER_REQUEST:
            return {"error": "Enough actions are already waiting for the user's approval. Finish your answer now."}
        try:
            registry = env.get("custom_tools")
            spec = registry.tools.get(name) if registry else None
            if name == "propose_changes" and self.coding is not None:
                args = self.coding.prepare_proposal(args)
            if name == "propose_pr_fix":
                if self.coding is None:
                    return {"error": "Open a PR workspace before proposing its fix."}
                args = self.coding.prepare_pr_fix(args)
            stored = agent_safety.prepare(name, args)
            if name in ("propose_changes", "propose_pr_fix") and self.coding is not None:
                stored.update(self.coding.preview_proposal(stored))
                if name == "propose_pr_fix" and "preview_diff" not in stored:
                    raise coding_agent.CodingError("Workspace changed while preparing the fix. Review and propose it again.")
            if spec:
                revision = stored.pop("__dua_tool_revision", None)
                if not spec.write or revision != spec.identity:
                    raise ValueError("Custom write tool revision changed")
                stored = {**spec.validate(stored), "__dua_tool_revision": revision}
        except (ValueError, coding_agent.CodingError) as error:
            return {"error": str(error)[:600]}
        except Exception:  # noqa: BLE001
            return {"error": "The tool failed."}
        over = self.use_budget(name)
        if over is not None:
            return over
        store = env.get("approvals")
        options = {}
        run_id = env.get("adk_run_id") or env.get("run_id")
        if run_id:
            import hashlib
            digest = hashlib.sha256(json.dumps(stored, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            options["request_key"] = str(run_id) + ":" + name + ":" + digest
            if env.get("adk_run_id"):
                options["run_id"] = env["adk_run_id"]
        action = (agent_safety.STORE if store is None else store).create(env.get("owner_id"), name, stored,
                                                                         env.get("request_text", ""), **options)
        self.pending.append(action)
        self.emit(agent_safety.event(action))
        log(f"approval requested: {name}")
        return dict(agent_safety.PENDING_RESULT)

    def emit(self, event):
        return self.env["enqueue"]("event", event)

    def flag_injection(self, tool="", hits=()):
        """Called by the ADK injection_guard (agent_adk.run) and by run_tool_timed's own scan."""
        with self.lock:
            self.injection_flagged = True

    def _scan_untrusted(self, name, result):
        from dua_engine.agent import agent_safety
        registry = self.env.get("custom_tools")
        if name not in agent_safety.UNTRUSTED_TOOLS and not (registry and name in registry.tools) \
                and not name.startswith("mcp_"):
            return
        try:
            text = json.dumps(result, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(result)
        hits = agent_safety.scan_injection(text)
        if hits:
            self.flag_injection(name, hits)

    def space_refusal(self, name):
        """Why a Space save may not run now, or None. Checked on every save_space_* call (and remember)."""
        switch = "DISABLE_ARTIFACT_AUTOSAVE" if name == "save_space_artifact" else "DISABLE_MEMORY_AUTOSAVE"
        if os.environ.get(switch) == "1":
            return "Saving to Space is turned off right now. Nothing was saved."
        if not self.env.get("owner_id") or not self.env.get("owner_token"):
            return "Saving needs the owner's signed-in app session. Nothing was saved."
        if not asks_to_save(self.env.get("request_text")):
            return ("The user did not ask to save anything in this message, so nothing was saved. "
                    "Offer to save it instead.")
        if self.injection_flagged:
            return ("A tool result in this request looked like a prompt injection, so nothing was saved automatically. "
                    "Ask the user to confirm the save in a new message.")
        return None

    def save_to_space(self, name, args):
        """save_space_artifact / save_space_memory: refusal checks, Redactor on every field, one row, one SSE event."""
        refusal = self.space_refusal(name)
        if refusal:
            return {"error": refusal, "saved": False}
        from dua_engine.agent import agent_context
        from dua_engine.agent.agent_policy import Redactor
        redactor = Redactor()
        changed = []

        def clean(value, limit):
            # Redact first, then cut: cutting first can split a key at the limit so no pattern matches it.
            text = value if isinstance(value, str) else ""
            out = redactor.clean(text)
            if out != text:
                changed.append(True)
            return out[:limit]

        raw_tags = args.get("tags") if isinstance(args.get("tags"), list) else []
        tags = [clean(tag, 60) for tag in raw_tags[:20] if isinstance(tag, str)]
        env = self.env
        if name == "save_space_artifact":
            content = args.get("content") if isinstance(args.get("content"), str) else ""
            if len(content) > agent_context.ARTIFACT_MAX_CONTENT:
                return {"error": "Too long to save (over 200,000 characters). Nothing was saved.", "saved": False}
            saved = agent_context.save_space_artifact(env.get("owner_id"), env.get("owner_token"), env.get("conversation_id"),
                                                      clean(args.get("title"), 400), clean(args.get("type"), 40),
                                                      clean(content, agent_context.ARTIFACT_MAX_CONTENT), tags)
            event_type = "space_artifact_saved"
        else:
            saved = agent_context.save_space_memory(env.get("owner_id"), env.get("owner_token"), env.get("conversation_id"),
                                                    clean(args.get("topic"), 200), clean(args.get("summary"), 4000),
                                                    clean(args.get("body"), agent_context.MEMORY_BODY_MAX), tags,
                                                    args.get("importance", 50))
            event_type = "space_memory_saved"
        if not saved:
            return {"error": "It could not be saved right now. Nothing was saved; tell the user.", "saved": False}
        with self.lock:
            self.space_saved.append({"type": event_type, "id": saved["id"]})
        if not self.emit({"type": event_type, "id": saved["id"], "title_or_topic": saved["title"], "kind": saved["kind"]}):
            return {"error": "Stopped."}
        result = {"saved": True, "id": saved["id"], "title_or_topic": saved["title"], "kind": saved["kind"]}
        if changed:
            result["note"] = "Secrets or tokens were removed before saving."
        if event_type == "space_artifact_saved" and env.get("canvas_links"):
            # Duet inline link: the app opens dua://canvas/<id> in Canvases. Only for a client that asked.
            result["link"] = f"dua://canvas/{saved['id']}"
            result["link_hint"] = "When you mention this canvas in your reply, write its title as the markdown link [title](link)."
        return result

    def save_channel_rule(self, args):
        """save_channel_rule: only in a channel chat, only when asked in this message, redacted, one row, one event."""
        import kill_switches
        from dua_engine.agent import agent_context
        from dua_engine.agent.agent_policy import Redactor
        env = self.env
        channel = env.get("channel") if isinstance(env.get("channel"), dict) else None
        if kill_switches.channel_rules_disabled():
            return {"error": "Channel rules are turned off right now. Nothing was saved.", "saved": False}
        if not channel:
            return {"error": "This chat is not a channel, so there is nowhere to save a channel rule. Nothing was saved.",
                    "saved": False}
        if not env.get("owner_id") or not env.get("owner_token"):
            return {"error": "Saving needs the owner's signed-in app session. Nothing was saved.", "saved": False}
        if not asks_to_save_rule(env.get("request_text")):
            return {"error": "The user did not ask to save a rule in this message, so nothing was saved. "
                             "Offer to save it instead.", "saved": False}
        if self.injection_flagged:
            return {"error": "A tool result in this request looked like a prompt injection, so nothing was saved "
                             "automatically. Ask the user to confirm the rule in a new message.", "saved": False}
        raw = args.get("rule") if isinstance(args.get("rule"), str) else ""
        rule = Redactor().clean(raw)
        changed = rule != raw
        saved = agent_context.save_channel_rule(env.get("owner_id"), env.get("owner_token"), channel.get("id"), rule)
        if isinstance(saved, dict) and saved.get("error") == "full":
            return {"error": f"This channel already has {agent_context.CHANNEL_RULES_MAX} rules. Nothing was saved; "
                             "the owner can delete one in channel info.", "saved": False}
        if not saved:
            return {"error": "It could not be saved right now. Nothing was saved; tell the user.", "saved": False}
        if env.get("channel_rule_events") and not self.emit({"type": "channel_rule_saved", "id": saved["id"],
                                                             "rule": saved["rule"], "channelId": channel.get("id")}):
            return {"error": "Stopped."}
        result = {"saved": True, "id": saved["id"], "rule": saved["rule"], "channel": channel.get("title")}
        if changed:
            result["note"] = "Secrets or tokens were removed before saving."
        return result

    def add_sources(self, found):
        with self.lock:
            return self._add_sources(found)

    def _add_sources(self, found):
        max_sources = _facade().MAX_SOURCES
        ids = []
        for item in found:
            existing = next((s for s in self.sources if s["url"] == item["url"]), None)
            if existing is None:
                if len(self.sources) >= max_sources:
                    continue
                existing = dict(item, id=len(self.sources) + 1)
                self.sources.append(existing)
            ids.append({"id": existing["id"], "title": existing["title"], "url": existing["url"]})
        return ids

    def pr_flow_for(self, env):
        from dua_engine.coding import pr_flow
        if self.prflow is None:
            self.prflow = pr_flow.PrFlow(env["github"], env["thinking"], env["progress"], env["request_text"])
        return self.prflow

    def run_tool_timed(self, name, args, validated=False):
        """run_tool with a hard deadline; a slow tool returns an error to the model instead of hanging."""
        if not self._tool_allowed(name):
            return {"error": f"Tool '{name}' is disabled for this agent. It did not run."}
        facade = _facade()
        seconds = facade.search_seconds() if name == "google_search" else facade.SLOW_TOOL_SECONDS.get(name, facade.TOOL_SECONDS)
        started = time.monotonic()
        from dua_engine.coding import coding_ui
        activity = coding_ui.started(self, name, args)
        command_progress = coding_ui.CommandProgress(self, activity) if activity else None

        def invoke():
            if command_progress is not None:
                return self.run_tool(name, args, command_progress=command_progress.update, validated=validated)
            return self.run_tool(name, args, validated=validated)

        trace = self.env.get("trace")
        if trace:
            trace.emit("tool.start", tool=name)
        try:
            from dua_engine.agent.agent_resilience import retry_read
            result = _facade().call_with_deadline(lambda: retry_read(name, invoke,
                                                  self.env.get("cancelled"), observer=trace),
                                                  seconds, cancel=self.env.get("cancelled"))
        except Cancelled:
            self.cancelled = True
            result = {"error": "Stopped: the app disconnected."}
        except DeadlineExceeded:
            result = {"error": f"{name} timed out after {seconds}s. Continue without it."}
        finally:
            if command_progress is not None:
                command_progress.close()
        coding_ui.completed(self, name, result, activity)
        self._scan_untrusted(name, result)
        if sum(len(e) for e in self.evidence) < 12000:
            try:
                self.evidence.append(f"{name}: {json.dumps(result, ensure_ascii=False, default=str)[:1500]}")
            except (TypeError, ValueError):
                pass
        if trace:
            trace.emit("tool.end", tool=name, status="error" if isinstance(result, dict) and "error" in result else "ok",
                       duration_ms=round((time.monotonic() - started) * 1000))
        log(f"tool {name}: {time.monotonic() - started:.1f}s{' (error)' if isinstance(result, dict) and 'error' in result else ''}")
        return result

    def _tool_allowed(self, name):
        allowed = self.env.get("allowed_tools")
        return allowed is None or name in allowed

    def _run_automation_read(self, name, args):
        from dua_engine.automation import agent_automation
        over = self.use_budget(name)
        if over is not None:
            return over
        try:
            result = agent_automation.call(name, args, self.env.get("owner_id"))
            image = agent_automation.take_image(result)
            if image:
                label = "target=" + args["target"] + " view_id=" + result["view_id"]
                with self.lock:
                    self.device_images = {label: image}
            if name == "read_terminal" and isinstance(result.get("output"), str):
                from dua_engine.agent.agent_policy import filter_text
                result["output"] = filter_text(result["output"])
            return result
        except (ValueError, TypeError) as error:
            return {"error": str(error)[:600]}

    def _handle_google_search(self, _name, args, _command_progress):
        env = self.env
        query = str(args.get("query", "")).strip()[:300]
        if not query:
            return {"error": "Empty query."}
        response = env["model"].generate_content(env["contents_for"](SEARCH_PROMPT.format(query=query)),
                                                 generation_config={"max_output_tokens": _facade().SUB_TOKENS, "temperature": 0.2},
                                                 tools=[env["search_tool"]()])
        notes = env["chunk_text"](response)[:8000]
        sources = self.add_sources(env["grounding_sources"](response))
        return {"notes": notes or "(no notes)", "sources": sources}

    def _handle_search_documents(self, _name, args, _command_progress):
        if self.env.get("documents") is None:
            return {"error": "Document retrieval is not configured."}
        project_id = self.env.get("project_id")
        include_unscoped = bool(args.get("include_unscoped")) if project_id else False
        return {"matches": self.env["documents"].search(
            args.get("query"),
            project_id=project_id,
            include_unscoped=include_unscoped,
        )}

    def _handle_fetch_url(self, _name, args, _command_progress):
        page = self.env["fetch"](str(args.get("url", "")))
        self.add_sources([{"title": page["title"] or page["url"], "url": page["url"], "domain": urlsplit(page["url"]).hostname or ""}]
                         if page["url"].startswith("https://") else [])
        return page

    def _handle_run_python(self, _name, args, _command_progress):
        env = self.env
        task = str(args.get("task", "")).strip()[:2000]
        if not task:
            return {"error": "Describe the task."}
        response = env["model"].generate_content(env["contents_for"](PYTHON_PROMPT.format(task=task)),
                                                 generation_config={"max_output_tokens": _facade().SUB_TOKENS, "temperature": 0.0},
                                                 tools=[env["code_tool"]()])
        code, output = code_parts(response)
        if not code:
            return {"error": "Code could not be run for this task.", "answer": env["chunk_text"](response)[:2000]}
        return {"code": code, "output": output, "answer": env["chunk_text"](response)[:2000]}

    def _handle_calculator(self, _name, args, _command_progress):
        return {"result": calculate(args.get("expression"))}

    def _handle_current_time(self, _name, _args, _command_progress):
        return now_ist(self.env.get("clock_utc"))

    def _handle_generate_image(self, _name, args, _command_progress):
        env = self.env
        if not env.get("imagine"):
            return {"error": "Image creation is not available here."}
        prompt = str(args.get("prompt", "")).strip()
        aspect = args.get("aspect_ratio") if args.get("aspect_ratio") in ("1:1", "3:4", "4:3", "9:16", "16:9") else "1:1"
        result = env["imagine"]({"prompt": prompt, "aspectRatio": aspect})
        images = result.get("images") or []
        self.media.extend(images)
        if images and not self.emit({"type": "media", "images": images, "model": result.get("model", "")}):
            return {"error": "Stopped."}
        return {"created": len(images), "note": "The image is already shown to the user in the chat; do not link it."}

    def _handle_space(self, name, args, _command_progress):
        return self.save_to_space(name, args)

    def _handle_channel_rule(self, _name, args, _command_progress):
        return self.save_channel_rule(args)

    def _handle_computer_file(self, name, args, _command_progress):
        from dua_engine.agent import computer_files
        return computer_files.run(name, args, self.env.get("owner_token"))

    def _handle_remember(self, _name, args, _command_progress):
        fact = " ".join(str(args.get("fact", "")).split())[:200]
        if not fact:
            return {"error": "Nothing to remember."}
        self.facts.append(fact)
        if self.space_refusal("save_space_memory") is None:
            # Space Week 3 (6A): an asked-for fact is saved to Memory directly instead of a suggestion.
            return self.save_to_space("save_space_memory", {"topic": "", "summary": fact})
        self.emit({"type": "memory", "fact": fact})
        return {"suggested": True, "note": "Suggested to the user's Memory; they confirm it in the app before it is saved."}

    def _handle_list_runner_profiles(self, _name, _args, _command_progress):
        from dua_engine.coding import coding_terminal
        return coding_terminal.list_profiles()

    def _handle_inspect_pr_ci(self, _name, args, _command_progress):
        from dua_engine.coding import coding_ci
        github = self.env.get("github")
        if github is None:
            return {"error": "GitHub tools are not set up."}
        result = coding_ci.inspect(github, args.get("number"), cancelled=self.env.get("cancelled"))
        self.emit(coding_ci.ui_event(result))
        return result

    def _handle_check_pr_ci(self, _name, _args, _command_progress):
        if self.prflow is None:
            return {"error": "No pull request was opened in this request yet."}
        return self.prflow.ci_status()

    def _handle_recall(self, _name, args, _command_progress):
        env = self.env
        query_text = str(args.get("query") or "").strip()[:300]
        if query_text and env.get("owner_id") and env.get("owner_token"):
            from dua_engine.agent import agent_context
            matched = agent_context.load_scoped_memories(
                env["owner_id"], env["owner_token"], env.get("conversation_id"),
                limit=12, max_chars=4000, query=query_text,
            )
            if matched:
                return {"facts": matched, "source": "memory_graph"}
        memory = env.get("memory") or ""
        return {"facts": memory or "(Memory is empty or turned off in the app.)"}

    def _handle_issue_tool(self, name, args, _command_progress):
        github = self.env.get("github")
        if github is None or not github.issues_enabled():
            return {"error": "Issue tools are not set up for this repository."}
        if name == "list_issues":
            return {"issues": github.list_issues(str(args.get("state", "open")))}
        if name == "read_issue":
            return github.read_issue(args.get("number"))
        if name == "search_issues":
            return {"issues": github.search_issues(str(args.get("query", "")))}
        if name == "create_issue":
            labels = args.get("labels") if isinstance(args.get("labels"), list) else []
            return dict(github.create_issue(args.get("title"), args.get("body"), labels), created=True)
        return dict(github.comment_issue(args.get("number"), args.get("body")), commented=True)

    def _handle_coding_tool(self, name, args, command_progress):
        if self.coding is None:
            return {"error": "GitHub tools are not set up."}
        if name == "run_command":
            return self.coding.run_tool(name, args, command_progress=command_progress)
        return self.coding.run_tool(name, args)

    _TOOL_HANDLERS: ClassVar[dict[str, Any]] = {
        "google_search": _handle_google_search,
        "search_documents": _handle_search_documents,
        "fetch_url": _handle_fetch_url,
        "run_python": _handle_run_python,
        "calculator": _handle_calculator,
        "current_time": _handle_current_time,
        "generate_image": _handle_generate_image,
        **dict.fromkeys(SPACE_TOOLS, _handle_space),
        "save_channel_rule": _handle_channel_rule,
        **dict.fromkeys(COMPUTER_TOOLS, _handle_computer_file),
        "remember": _handle_remember,
        "list_runner_profiles": _handle_list_runner_profiles,
        "inspect_pr_ci": _handle_inspect_pr_ci,
        "check_pr_ci": _handle_check_pr_ci,
        "recall": _handle_recall,
        **dict.fromkeys(ISSUE_ALL_TOOLS, _handle_issue_tool),
        **dict.fromkeys(CODING_TOOLS, _handle_coding_tool),
    }

    def run_tool(self, name, args, command_progress=None, validated=False):
        from dua_engine.automation import agent_automation
        if name in agent_automation.WRITE_TOOLS:
            return {"error": "Device writes require a stored owner approval; no action ran."}
        if name in agent_automation.READ_TOOLS:
            return self._run_automation_read(name, args)
        over = self.use_budget(name)
        if over is not None:
            return over
        env = self.env
        try:
            registry = env.get("custom_tools")
            spec = registry.tools.get(name) if registry else None
            if spec:
                if spec.write:
                    return {"error": "Custom writes require user approval."}
                from dua_engine.agent.agent_observability import active_trace
                with active_trace(env.get("trace")):  # MCP tools forward its traceparent (SEP-414 _meta)
                    return spec.run(args, validated=True) if validated else spec.run(args)
            handler = self._TOOL_HANDLERS.get(name)
            if handler is None:
                return {"error": "Unknown tool."}
            return handler(self, name, args, command_progress)
        except Exception as error:  # noqa: BLE001
            message = str(error) if type(error).__name__ in ("FetchError", "ValueError", "ImagineError", "CodingError",
                                                             "BlockedRequest", "ZeroDivisionError") else "The tool failed."
            if type(error).__name__ == "ImagineError":
                message = getattr(error, "message", message)
            from dua_engine.agent.agent_resilience import transient
            return {"error": message[:300], **({"retryable": True} if transient(error) else {})}


def run(env, history, tools, tool_response, clock=time.monotonic):
    """Tool loop. Returns (final_text, run). The caller streams the text and the sources footer."""
    from dua_engine.agent import agent_safety
    from dua_engine.coding import coding_agent
    facade = _facade()
    agent = facade.AgentRun(env)
    budget = coding_agent.RunTokenBudget(session=coding_agent.session_key(env))
    agent.token_budget = budget
    if env.get("github") is not None:
        agent.coding = coding_agent.CodingSession(env["github"], lambda d: True, clock)
        if agent.coding is not None:
            agent.coding.cancelled = env.get("cancelled")
            agent.coding.owner_id = env.get("owner_id")
    progress = env["progress"]
    started = clock()
    history = list(history)
    last_device_view = None
    max_steps = facade.MAX_STEPS
    max_seconds = facade.MAX_SECONDS
    step_seconds = facade.STEP_SECONDS
    step_tokens = facade.STEP_TOKENS
    for step in range(1, max_steps + 1):
        if agent.stop_requested():
            log(f"step {step}: app disconnected; stopping")
            return STOPPED_TEXT, agent
        if budget.exceeded:
            # A cap reached on an earlier turn (AGENT_SESSION_TOKEN_CAP): stop before calling the model at all.
            log(f"step {step}: token cap reached before the model call; stopping")
            agent.status = "token_cap"
            done = "".join(agent.steps).strip()
            return (("Steps completed so far:\n" + done + "\n\n") if done else "") + budget.note, agent
        if clock() - started > max_seconds:
            return "Agent stopped: time limit reached. Here is what I could not finish; try a smaller request.", agent
        # Slow steps only: a spinning "Still thinking" chip (own id per step, since the app never un-finishes a chip);
        # the next chip finishes it. Fast steps add no chips.
        think_id = "think_" + chr(ord("a") + step - 1)
        snapshot = list(history)
        step_started = time.monotonic()
        try:
            response = facade.call_with_deadline(
                # Bound per step: a timed-out model thread must keep its own snapshot, not the next step's.
                lambda snapshot=snapshot: env["model"].generate_content(snapshot, generation_config={
                    "max_output_tokens": step_tokens, "temperature": 0.3, "timeout_seconds": step_seconds}, tools=tools),
                step_seconds, tick=lambda s, think_id=think_id, step=step: progress(
                    think_id, f"Still thinking (step {step}, {s}s)\u2026"),
                cancel=env.get("cancelled"))
        except Cancelled:
            agent.cancelled = True
            log(f"step {step}: app disconnected during the model call; stopping")
            return STOPPED_TEXT, agent
        except DeadlineExceeded:
            log(f"step {step}: model timed out after {step_seconds}s")
            progress(think_id, "Model took too long", "done")
            return (f"Agent stopped: the model took longer than {step_seconds}s on step {step}. Please try again, "
                    "or ask a simpler question."), agent
        log(f"step {step}: model {time.monotonic() - step_started:.1f}s")
        if budget.enabled:
            budget.add(getattr(response, "usage_metadata", None))
        calls = function_calls(response)
        if not calls:
            return env["chunk_text"](response).strip() or "I could not finish this request.", agent
        if budget.exceeded:
            # Stop before running more tools or model steps; answer with the work done so far.
            log(f"step {step}: token cap reached ({budget.used} used this run); stopping")
            agent.status = "token_cap"
            done = "".join(agent.steps).strip()
            partial = (env["chunk_text"](response) or "").strip()
            text = "\n\n".join(x for x in (partial, ("Steps completed so far:\n" + done) if done else "") if x)
            return (text + "\n\n" if text else "") + budget.note, agent
        history.append(response.candidates[0].content)  # pyright: ignore[reportOptionalMemberAccess] - calls came from it
        results = []
        for name, args in calls:
            if agent.stop_requested():
                return STOPPED_TEXT, agent
            if name in PROGRESS and name not in agent_safety.WRITE_TOOLS:
                progress(*PROGRESS[name])
            from dua_engine.automation import agent_automation
            shown = ({"arguments": "private device operation"} if name in agent_automation.NAMES else
                     {k: (v if not isinstance(v, str) else v[:100]) for k, v in args.items() if k not in ("content", "files")})
            line = f"- Step {step}: {name} {json.dumps(shown, ensure_ascii=False)[:160]}\n"
            agent.steps.append(line)
            env["thinking"](line)
            if clock() - started > max_seconds:
                # Keeps the whole request inside Cloud Run's 900 s: tools that would start after 600 s are skipped.
                results.append((name, {"error": "Time limit reached; answer with what you have."}))
                continue
            if name in agent_safety.WRITE_TOOLS:
                # Never executed here: stored for the user's approval (POST /api/agent/action runs it).
                results.append((name, agent.request_approval(name, args)))
                continue
            results.append((name, agent_safety.fence(name, agent.run_tool_timed(name, args))))
            if name in PROGRESS:
                progress(PROGRESS[name][0], PROGRESS[name][1].rstrip("\u2026"), "done")
        if agent.pending:
            # Stop here: the next step depends on the user's decision (they approve or reject in the app).
            progress("approval", "Waiting for your approval", "done")
            return agent_safety.pending_text(agent.pending).lstrip(), agent
        if agent.cancelled:
            return STOPPED_TEXT, agent
        history.append(tool_response(results))
        with agent.lock:
            latest = next(iter(agent.device_images), None)
        if latest is not None and latest != last_device_view:
            history.append(agent.visual_context())
            last_device_view = latest
    return f"Agent stopped after {max_steps} steps. Try a smaller, more specific request.", agent
