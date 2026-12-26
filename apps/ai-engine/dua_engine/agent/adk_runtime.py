"""ADK agent execution runtime, callbacks, and decomposed pipeline stages."""
import asyncio
import json
import os
import re
import threading
import time
import uuid
from typing import Any

from dua_engine.agent.adk_planning import (
    CHIPS,
    DIRECT_LIMIT_TEXT,
    DIRECT_PROMPT,
    DIRECT_STEPS,
    DIRECT_TOKENS,
    MERGE_PROMPT,
    MERGE_TOKENS,
    PLAN_PROMPT,
    PLAN_TOKENS,
    REVIEW_PROMPT,
    REVIEW_TOKENS,
    REVISE_PROMPT,
    REVISE_TOKENS,
    SESSION_TOKENS_STATE,
    SPECIALISTS,
    SUB_TOKENS,
    _handoff_prefix,
    context_cache_config,
    final_text,
    helpers_sequential,
    parse_plan,
    parse_review,
    plan_waves,
    review_enabled,
)
from dua_engine.core.error_catalog import (
    agent_deadline_note,
    agent_mid_run_error_note,
    format_completed_steps,
    log_config_error,
)


def _facade():
    from dua_engine.agent import agent_adk
    return agent_adk


async def run_agent_async(adk, agent, message, max_calls, on_thought=None, cancelled=None,
                          on_text=None, observer=None, stream_author=None, session_options=None):
    """Run ADK's async invocation API with cancellation polling and resource cleanup.

    Consume events and emit thought updates as they arrive. Poll cancellation
    while waiting for the next event, then close the async stream and runner on
    the same task/event loop on every exit (including session/model failures).
    """
    from dua_engine.agent import agent_tools
    total_seconds = _facade().TOTAL_SECONDS

    async def collect():
        database = None
        lease = None
        cache = context_cache_config(adk)
        from dua_engine.agent import bq_analytics
        # BigQuery traces (DUA_ENABLE_BQ_TRACES, off by default): [] keeps every runner exactly as before.
        plugin_list = bq_analytics.plugins() if hasattr(adk, "Runner") else []
        plugins = {"plugins": plugin_list} if plugin_list else {}
        if session_options:
            from google.adk.apps import App, ResumabilityConfig

            from dua_engine.agent import agent_store
            database = agent_store.service()
            runner = adk.Runner(app=App(name="dua-agent", root_agent=agent, context_cache_config=cache,
                                        resumability_config=ResumabilityConfig(is_resumable=True), **plugins),
                                session_service=database)
        elif cache is not None or plugins:
            from google.adk.apps import App
            runner = adk.InMemoryRunner(app=App(name="dua-agent", root_agent=agent, context_cache_config=cache,
                                                **plugins))
        else:
            runner = adk.InMemoryRunner(agent=agent, app_name="dua-agent")
        stream = None
        from dua_engine.agent.agent_policy import Redactor
        redactor = Redactor()
        try:
            if session_options and not session_options.get("lease_held"):
                from dua_engine.agent import agent_store
                lease = await asyncio.to_thread(
                    agent_store.acquire, session_options["owner"], session_options["id"],
                    seconds=total_seconds + 600)
            if cancelled is not None and cancelled():
                raise agent_tools.Cancelled()
            user_id = session_options["owner"] if session_options else "owner"
            if session_options and session_options.get("resume"):
                session = await database.get_session(app_name="dua-agent", user_id=user_id,  # pyright: ignore[reportOptionalMemberAccess] - set with session_options
                                                     session_id=session_options["id"])
                if session is None:
                    raise ValueError("Owned session not found")
            else:
                options = {"session_id": session_options["id"], "state": session_options["state"]} if session_options else {}
                session = await runner.session_service.create_session(app_name="dua-agent", user_id=user_id, **options)
            content = adk.types.Content(role="user", parts=[adk.types.Part(text=message)])
            config = {"max_llm_calls": max_calls}
            if hasattr(adk, "Runner"):
                from google.adk.telemetry.context import ContentCapturingMode, TelemetryConfig
                config["telemetry"] = TelemetryConfig(capture_message_content=ContentCapturingMode.NO_CONTENT)
            if on_text is not None and hasattr(adk, "StreamingMode"):
                config["streaming_mode"] = adk.StreamingMode.SSE
            resume = bool(session_options and session_options.get("resume"))
            approval_message = session_options.get("approval_message") if session_options else None
            if resume and approval_message:
                invoke_options = {}
                new_message = adk.types.Content(role="user", parts=[adk.types.Part(text=str(approval_message))])
            elif resume:
                invocation = next((e.invocation_id for e in reversed(session.events) if e.invocation_id), None)
                if not invocation:
                    raise ValueError("This session has no interrupted invocation to resume")
                invoke_options = {"invocation_id": invocation}
                new_message = None
            else:
                invoke_options = {}
                new_message = content
            stream = runner.run_async(user_id=user_id, session_id=session.id, new_message=new_message,
                                      run_config=adk.RunConfig(**config), **invoke_options)
            emitted = ""
            events = []
            async for event in stream:
                if cancelled is not None and cancelled():
                    raise agent_tools.Cancelled()
                events.append(event)
                event_content = getattr(event, "content", None)
                if observer is not None and not getattr(observer, "sdk_metered", False) and not getattr(event, "partial", False) and (
                        getattr(event, "usage_metadata", None) is not None or getattr(event_content, "role", None) == "model"):
                    observer.usage(getattr(event, "id", None) or str(id(event)),
                                   getattr(event, "model_version", None) or getattr(observer, "models_by_agent", {}).get(
                                       getattr(event, "author", ""), "unknown"),
                                   getattr(event, "usage_metadata", None))
                if on_text is not None and getattr(event, "author", None) == stream_author:
                    visible = "".join(getattr(p, "text", None) or "" for p in
                                      (getattr(getattr(event, "content", None), "parts", None) or [])
                                      if not getattr(p, "thought", False))
                    if getattr(event, "partial", False):
                        delta = visible
                    else:
                        delta = visible[len(emitted):] if visible.startswith(emitted) else (visible if not emitted else "")
                    if delta:
                        emitted += delta
                        safe = redactor.feed(delta)
                        if safe and on_text(safe) is False:
                            raise agent_tools.Cancelled()
                if on_thought is not None:
                    parts = getattr(getattr(event, "content", None), "parts", None) or []
                    for part in parts:
                        text = getattr(part, "text", None) or ""
                        if getattr(part, "thought", False) and text.strip():
                            on_thought(text)
            if on_text is not None:
                safe = redactor.feed(final=True)
                if safe and on_text(safe) is False:
                    raise agent_tools.Cancelled()
            on_state = session_options.get("on_state") if session_options else None
            if callable(on_state) and database is not None:
                # Saved state after the run, e.g. a resumed team Workflow reads helpers that finished earlier.
                saved = await database.get_session(app_name="dua-agent", user_id=user_id, session_id=session.id)
                on_state(dict(getattr(saved, "state", None) or {}))
            if session_options and database is not None:
                awaiting_fn = session_options.get("is_awaiting_approval")
                awaiting = bool(awaiting_fn()) if callable(awaiting_fn) else False
                session_state = getattr(session, "state", None) or {}
                if awaiting or session_state.get("dua_awaiting_approval"):
                    from google.adk.events import Event, EventActions
                    latest = await database.get_session(app_name="dua-agent", user_id=user_id, session_id=session.id)
                    if latest is not None:
                        state_delta: dict[str, Any] = (
                            {"dua_awaiting_approval": True, "dua_answer": None}
                            if awaiting else {"dua_awaiting_approval": False}
                        )
                        await database.append_event(
                            latest,
                            Event(invocation_id=str(uuid.uuid4()), author="system",
                                  actions=EventActions(state_delta=state_delta)),
                        )
            return events
        finally:
            try:
                if stream is not None:
                    await stream.aclose()
            finally:
                try:
                    await runner.close()
                finally:
                    if database is not None:
                        try:
                            await database.close()
                        finally:
                            if lease:
                                from dua_engine.agent import agent_store
                                await asyncio.to_thread(
                                    agent_store.release, session_options["owner"], session_options["id"], lease)  # pyright: ignore[reportOptionalSubscript] - lease implies session_options

    async def invoke():
        # The resource owner also closes them, in the same asyncio task. The
        # parent only watches cancellation, including when no event arrives.
        task = asyncio.create_task(collect())
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=agent_tools.CANCEL_POLL_SECONDS)
                if cancelled is not None and cancelled():
                    raise agent_tools.Cancelled()
                if done:
                    try:
                        return await task
                    except asyncio.CancelledError as error:
                        raise RuntimeError("ADK invocation was cancelled") from error
        finally:
            if not task.done():
                task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    return await invoke()


def run_agent(adk, agent, message, max_calls, on_thought=None, cancelled=None,
              on_text=None, observer=None, stream_author=None, session_options=None):
    """Bridge the request thread to ADK's production async API."""
    return asyncio.run(run_agent_async(
        adk, agent, message, max_calls, on_thought=on_thought, cancelled=cancelled,
        on_text=on_text, observer=observer, stream_author=stream_author,
        session_options=session_options))


async def _invoke_agent(*args, **kwargs):
    """Run on the current loop unless agent_adk.run_agent was patched (e.g. in tests)."""
    facade_run = _facade().run_agent
    if facade_run is run_agent:
        return await run_agent_async(*args, **kwargs)
    return await asyncio.to_thread(facade_run, *args, **kwargs)


class Result:
    """Run-like object for the caller (sources footer, notes learning, approvals, cancel)."""

    def __init__(self, agent):
        self.sources = agent.sources
        self.steps = agent.steps
        self.evidence = agent.evidence
        self.pending = agent.pending
        self.cancelled = agent.cancelled
        self.status = getattr(agent, "status", "ok")
        self.streamed = getattr(agent, "streamed", False)
        self.sub_agents = getattr(agent, "sub_agents", [])  # titles of the helpers whose results were merged
        self.reused_answer = getattr(agent, "reused_answer", False)  # a resumed task's saved answer: nothing ran now
        self.usage = agent.trace.summary() if getattr(agent, "trace", None) is not None else None


def stop_model_callback(adk, cancelled):
    """ADK before_model_callback: once the app disconnected, answer "Stopped." without calling the model."""
    if cancelled is None or not hasattr(adk, "LlmResponse"):
        return None

    def callback(callback_context=None, llm_request=None, **_):
        if not cancelled():
            return None
        return adk.LlmResponse(content=adk.types.Content(role="model", parts=[adk.types.Part(text="Stopped.")]))
    return callback


def helper_model_callback(adk, cancelled, max_calls, on_limit, limit_text=None):
    """Enforce this helper's model-call budget before ADK calls the model.

    RunConfig caps the whole parallel run, not each helper. A synthetic final
    response ends just this helper without scheduling another model call, so
    the other helpers and merger retain their own remaining budget.
    """
    stop = stop_model_callback(adk, cancelled)
    calls, reported = 0, False

    def callback(callback_context=None, llm_request=None, **kwargs):
        nonlocal calls, reported
        state = getattr(callback_context, "state", None)
        state_key = "dua_calls_" + str(getattr(callback_context, "agent_name", "helper"))
        if state is not None:
            calls = max(calls, state.get(state_key, 0))
        if stop is not None:
            response = stop(callback_context=callback_context, llm_request=llm_request, **kwargs)
            if response is not None:
                return response
        if calls < max_calls:
            calls += 1
            if state is not None:
                state[state_key] = calls
            return None
        if not reported:
            reported = True
            on_limit()
        return adk.LlmResponse(content=adk.types.Content(role="model", parts=[adk.types.Part(
            text=limit_text or "Helper stopped: model call limit reached. This part is incomplete; "
                 "use only the results already obtained and do not claim the remaining work is done.")]))

    return callback


HELPER_ERROR_TEXT = ("Helper failed: its model call returned an error. This part is incomplete; use only the "
                     "results already obtained and do not claim this part is done.")


def helper_error_callback(adk, on_error, error_text=None):
    """ADK on_model_error_callback for one helper: a model error ends only that helper.

    Without it, one helper whose model call still fails after FallbackModel raises out of the whole Workflow:
    the other helpers' results are lost and the merger never runs (ADK 2.16, checked offline in
    test_real_adk_one_helper_model_error_keeps_other_helpers_and_merges). The synthetic final response becomes
    that helper's output, so the merger sees which part failed. A stop (agent_tools.Cancelled) or a cancelled
    task (asyncio.CancelledError, which ADK also passes to this callback during cleanup) is never swallowed.
    """
    from dua_engine.agent import agent_tools
    reported = False

    def callback(callback_context=None, llm_request=None, error=None, **_):
        nonlocal reported
        if not isinstance(error, Exception) or isinstance(error, agent_tools.Cancelled):
            return None
        if not reported:
            reported = True
            on_error(type(error).__name__)
        return adk.LlmResponse(content=adk.types.Content(role="model", parts=[adk.types.Part(
            text=error_text or HELPER_ERROR_TEXT)]))

    return callback


def token_cap_callbacks(adk, budget):
    """(gate, meter) wrappers for the token caps shared by the controller, helpers, merger and direct lane:
    the per-request cap (AGENT_RUN_TOKEN_CAP / MAX_RUN_TOTAL_TOKENS) and the per-conversation burn cap
    (AGENT_SESSION_TOKEN_CAP, carried across turns by coding_agent.SESSION_TOKENS).
    gate(cb): before_model_callback that answers budget.note without calling the model once a cap is hit.
    meter(cb): after_model_callback that adds the response's usage (0 when missing), records the conversation
    total in session state (SESSION_TOKENS_STATE), then runs cb."""

    def gate(callback):
        if not budget.enabled:
            return callback

        def before(callback_context=None, llm_request=None, **kwargs):
            if budget.exceeded and hasattr(adk, "LlmResponse"):
                return adk.LlmResponse(content=adk.types.Content(role="model", parts=[adk.types.Part(
                    text=budget.note)]))
            return callback(callback_context=callback_context, llm_request=llm_request, **kwargs) if callback else None
        return before

    def meter(callback):
        if not budget.enabled:
            return callback

        def after(callback_context=None, llm_response=None, **kwargs):
            if not getattr(llm_response, "partial", False):
                budget.add(getattr(llm_response, "usage_metadata", None))
                state = getattr(callback_context, "state", None)
                if budget.session_cap > 0 and state is not None:
                    state[SESSION_TOKENS_STATE] = budget.session_used
            return callback(callback_context=callback_context, llm_response=llm_response, **kwargs) if callback else None
        return after
    return gate, meter


def with_pending(answer, shared):
    from dua_engine.agent import agent_safety
    pending = agent_safety.pending_text(shared.pending) if shared.pending else ""
    if getattr(shared, "streamed", False):
        # Normal success appends only the approval footer; errors append an explicit
        # terminal notice, not a second copy of the already-streamed answer.
        if answer.startswith("Agent stopped:"):
            shared.env["stream_text"]("\n\n" + answer + pending)
        elif pending:
            shared.env["stream_text"](pending)
    return answer + pending


# ---------------------------------------------------------------- decomposed stages of run() / pipeline()

def _resolve_allowed_specialists(env, registry, selected_tools, legacy):
    """Determine (allowed_kinds, direct_only, fallback_to_legacy) for this request."""
    from dua_engine.agent import agent_models
    direct_only = False
    if selected_tools is not None and not selected_tools:
        if legacy:
            return None, False, True
        direct_only = True  # no tools enabled for this agent: a plain direct answer
    has_connectors = bool(registry and any(spec.kind == "connectors" for spec in registry.tools.values()))
    if selected_tools is None:
        allowed = ["research"] + (["code"] if env.get("github") is not None else []) + (
            ["connectors"] if has_connectors else []
        )
    else:
        selected = set(selected_tools)
        allowed = []
        for kind, (_, names, _) in SPECIALISTS.items():
            custom_names = {name for name, spec in (registry.tools.items() if registry else ()) if spec.kind == kind}
            if not selected.intersection(set(names) | custom_names):
                continue
            if kind == "code" and env.get("github") is None and not selected.intersection(custom_names):
                continue
            allowed.append(kind)
    extensions = bool(agent_models.routes()) or env.get("documents") is not None or bool(registry and registry.tools)
    if selected_tools is not None:
        selected = set(selected_tools)
        extensions = bool(selected & set(registry.tools if registry else ())) or (
            env.get("documents") is not None and "search_documents" in selected
        )
    if len(allowed) < 2 and not extensions:
        if legacy:
            return None, False, True
        direct_only = True
    if selected_tools is None:
        allowed.append("actions")  # legacy requests retain the engine's previous action routing.
    return allowed, direct_only, False


def _make_context_wrapper(env, request_text, shared):
    from dua_engine.agent import agent_context
    from dua_engine.agent.dua_agent_skills import without_skill_instruction

    def context(callback, skills=True):
        """skills=False leaves out the enabled skill bodies (thousands of tokens) for a step that only routes."""
        system = env.get("adk_system", "")
        base = agent_context.callback(env.get("adk_contents", []), system if skills else without_skill_instruction(system),
                                      callback, request_text=request_text, observer=shared.trace)

        def with_vision(callback_context=None, llm_request=None, **kwargs):
            result = base(callback_context=callback_context, llm_request=llm_request, **kwargs)
            if result is None and llm_request is not None:
                visual = shared.visual_context()
                if visual is not None:
                    # Per-model-request only; do not persist screenshots in ADK session events.
                    llm_request.contents = list(llm_request.contents or []) + [visual]
            return result
        return with_vision
    return context


def _make_specialist_call(env, shared, registry, selected_tools, cancelled, index, title, letter):
    from dua_engine.agent import agent_safety, agent_tools
    progress, thinking = env["progress"], env["thinking"]

    async def call(name, args, validated=False):
        if cancelled() or shared.stop_requested():
            raise agent_tools.Cancelled()
        if selected_tools is not None and name not in selected_tools:
            return {"error": f"Tool '{name}' is disabled for this agent. It did not run."}
        label = agent_tools.PROGRESS.get(name, ("", name))[1].rstrip("\u2026")
        custom = registry.tools.get(name) if registry else None
        if name in agent_safety.WRITE_TOOLS or (custom and custom.write):
            label = "Waiting for your approval"
        progress(CHIPS[index], f"{title}: {label}\u2026")
        from dua_engine.automation import agent_automation
        shown = ({"arguments": "private device operation"} if name in agent_automation.NAMES else
                 {k: (v if not isinstance(v, str) else v[:100]) for k, v in args.items() if k not in ("files",)})
        line = f"- {name} {json.dumps(shown, ensure_ascii=False)[:160]}\n"
        shared.steps.append(f"[{letter}] {line}")
        thinking(f"[{letter}] {line}")
        custom = registry.tools.get(name) if registry else None
        if name in agent_safety.WRITE_TOOLS or (custom and custom.write):
            # Never executed here: stored server-side for the user's approval in the app.
            return await asyncio.to_thread(shared.request_approval, name,
                                           {**args, "__dua_tool_revision": custom.identity} if custom else args)
        result = await (asyncio.to_thread(shared.run_tool_timed, name, args, validated=True)
                        if validated else asyncio.to_thread(shared.run_tool_timed, name, args))
        if shared.cancelled:
            raise agent_tools.Cancelled()
        return agent_safety.fence(name, result, untrusted=True) if custom else agent_safety.fence(name, result)
    return call


def _resolve_model(adk, shared, role, default, tiered=True):
    from dua_engine.agent import agent_models
    # Two-argument call by default: the long-standing resolve(role, default) contract.
    model = agent_models.resolve(role, default) if tiered else agent_models.resolve(role, default, tiered=False)
    return agent_models.observed(model, shared.trace) if shared.trace is not None and hasattr(adk, "Runner") else model


def _attach_helper_task(adk, cb, task_text, sub_spec):
    def wrapped(callback_context=None, llm_request=None, **kwargs):
        if (llm_request is not None and not getattr(llm_request, "_dua_helper_task_applied", False)
                and getattr(llm_request, "contents", None) is not None):
            state = getattr(callback_context, "state", None)
            handoff = _handoff_prefix(sub_spec, state)
            part = adk.types.Part(text=f"{handoff}{task_text}")
            llm_request.contents.append(adk.types.Content(role="user", parts=[part]))
            object.__setattr__(llm_request, "_dua_helper_task_applied", True)
        return cb(callback_context=callback_context, llm_request=llm_request, **kwargs) if cb else None
    return wrapped


async def _run_direct_lane(ctx, saved=None):
    """ADK direct lane: one LlmAgent with the allowed tools and every guard, no controller/merger call."""
    from dua_engine.agent import agent_models, agent_safety, agent_store, agent_verify
    adk, env, shared = ctx["adk"], ctx["env"], ctx["shared"]
    allowed, selected_tools, registry = ctx["allowed"], ctx["selected_tools"], ctx["registry"]
    progress, thinking = env["progress"], env["thinking"]

    kinds = list(dict.fromkeys(allowed + (["actions"] if selected_tools is None and "actions" not in allowed else [])))
    if selected_tools is not None and not selected_tools:
        kinds = []
    names = list(dict.fromkeys(n for k in kinds for n in SPECIALISTS[k][1]))
    call = _make_specialist_call(env, shared, registry, selected_tools, ctx["cancelled"], 0, "Dua", "A")
    tools = _facade().make_tools(names, call, documents=env.get("documents") is not None, allowed_tools=selected_tools) \
        if names or env.get("documents") is not None else []
    if registry:
        for kind in kinds:
            tools += [t for t in registry.wrappers(kind, call) if selected_tools is None or t.__name__ in selected_tools]
    areas = "".join(f"- {SPECIALISTS[k][0]}: {SPECIALISTS[k][2]}\n" for k in kinds) or "- none: answer from the conversation.\n"
    text = DIRECT_PROMPT + areas + agent_safety.SAFETY_PROMPT

    def on_limit():
        progress(CHIPS[0], "Dua: model call limit reached", "done")

    lane_model = agent_models.tier_model("direct", ctx["flash_model"])
    agent = adk.LlmAgent(
        name="dua_direct", model=_resolve_model(adk, shared, "direct", ctx["flash_model"]), include_contents="none",
        generate_content_config=ctx["config_for"](lane_model, DIRECT_TOKENS), output_key="dua_answer",
        instruction=lambda _ctx: text,
        before_model_callback=ctx["guard_in"](ctx["gate"](ctx["context"](helper_model_callback(
            adk, ctx["cancelled"], DIRECT_STEPS, on_limit, limit_text=DIRECT_LIMIT_TEXT)))),
        after_model_callback=ctx["after_cb"], after_tool_callback=ctx["tool_guard"], tools=tools)
    live = ctx["stream_text"] if env.get("stream_text") is not None and not agent_verify.enabled() else None
    session_options = None
    if agent_store.database_url() and env.get("owner_id"):
        env.setdefault("adk_run_id", str(uuid.uuid4()))
        session_options = {
            "id": env["adk_run_id"],
            "owner": env["owner_id"],
            "resume": saved is not None,
            "state": {"dua_schema": 1, "dua_plan": [], "dua_lane": "direct", "dua_request": env.get("adk_request", {})},
            "is_awaiting_approval": lambda: bool(shared.pending),
        }
        if env.get("adk_lease_held"):
            session_options["lease_held"] = True
        if env.get("adk_approval_message"):
            session_options["approval_message"] = env["adk_approval_message"]
        env["enqueue"]("event", {"type": "agent_session", "runId": env["adk_run_id"], "resumable": True})
    lane_started = time.monotonic()
    events = await _invoke_agent(adk, agent, ctx["request_text"], DIRECT_STEPS + 1, on_thought=thinking,
                                 cancelled=ctx["cancelled"], on_text=live, stream_author="dua_direct",
                                 observer=shared.trace, session_options=session_options)
    ctx["log"](f"[dua-agent] adk direct {time.monotonic() - lane_started:.1f}s")
    if shared.steps:
        progress(CHIPS[0], "Dua: done", "done")
    return final_text(events, "dua_direct")


async def _restore_resumed_task(env, shared):
    """Load a saved ADK task (reusing env['adk_saved_session'] when present) and replay its counts and sources."""
    from dua_engine.agent import agent_safety, agent_store, agent_tools
    saved = env.get("adk_saved_session")
    if saved is None:
        saved = await agent_store.get_task(env["owner_id"], env["adk_run_id"])
    if saved is None or saved.state.get("dua_schema") != 1:
        raise ValueError("Compatible owned task not found")
    if saved.state.get("dua_answer") and not saved.state.get("dua_awaiting_approval"):
        return saved, str(saved.state["dua_answer"])
    for event in getattr(saved, "events", None) or ():
        for part in getattr(getattr(event, "content", None), "parts", None) or []:
            fc = getattr(part, "function_call", None)
            if fc is not None:
                name = "issue_reads" if fc.name in agent_tools.ISSUE_READ_TOOLS else fc.name
                shared.counts[name] = shared.counts.get(name, 0) + 1
            fr = getattr(part, "function_response", None)
            if fr is not None and isinstance(fr.response, dict):
                try:
                    result = agent_safety.unfence(fr.name, fr.response)
                    shared.add_sources(result.get("sources", []))
                except (ValueError, TypeError, KeyError):
                    pass
    return saved, None


def _build_helper_waves(ctx, subtasks):
    """Build ADK LlmAgent nodes for each planned wave."""
    from dua_engine.agent import agent_models, agent_safety
    adk, env, shared = ctx["adk"], ctx["env"], ctx["shared"]
    selected_tools, registry = ctx["selected_tools"], ctx["registry"]
    progress = env["progress"]
    sub_steps = _facade().SUB_STEPS

    waves = plan_waves(subtasks)
    helpers, wave_helpers, limited = [], [], set()
    failed = ctx["failed_helpers"] = set()
    chip_index = 0
    for wave in waves:
        current_wave = []
        for sub in wave:
            i = chip_index
            chip_index += 1
            title, names, role = SPECIALISTS[sub["kind"]]
            progress(CHIPS[i], f"{title}: starting\u2026")
            text = (f"{role}{agent_safety.SAFETY_PROMPT}\nYour part of the user's request is in the user message.\n"
                    "Finish with a short summary of results.")

            def on_limit(index=i, kind=sub["kind"], helper_title=title):
                limited.add(kind)
                progress(CHIPS[index], f"{helper_title}: model call limit reached", "done")

            def on_error(error_name, index=i, kind=sub["kind"], helper_title=title):
                failed.add(kind)
                progress(CHIPS[index], f"{helper_title}: failed", "done")
                ctx["log"](f"[dua-agent] adk helper {kind} model error {error_name}")

            call = _make_specialist_call(env, shared, registry, selected_tools, ctx["cancelled"], i, title, "ABC"[i])
            tools = (_facade().make_tools(names, call, documents=True, allowed_tools=selected_tools)
                     if env.get("documents") is not None
                     else _facade().make_tools(names, call, allowed_tools=selected_tools))
            if registry:
                wrappers = registry.wrappers(sub["kind"], call)
                tools += [tool for tool in wrappers if selected_tools is None or tool.__name__ in selected_tools]
            task_fenced = f"Assigned task:\n```\n{sub['task']}\n```"
            helper_cb = helper_model_callback(adk, ctx["cancelled"], sub_steps, on_limit)
            before_cb = ctx["guard_in"](ctx["gate"](ctx["context"](_attach_helper_task(adk, helper_cb, task_fenced, sub))))
            agent_node = adk.LlmAgent(
                name=f"{sub['kind']}_agent", model=_resolve_model(adk, shared, "helper", ctx["flash_model"]),
                include_contents="none",
                generate_content_config=ctx["config_for"](agent_models.tier_model("helper", ctx["flash_model"]), SUB_TOKENS),
                output_key=f"{sub['kind']}_result",
                instruction=(lambda t: (lambda _ctx: t))(text),  # noqa: PLC3002
                before_model_callback=before_cb,
                after_model_callback=ctx["after_cb"], after_tool_callback=ctx["tool_guard"], tools=tools,
                on_model_error_callback=helper_error_callback(adk, on_error))
            helpers.append(agent_node)
            current_wave.append(agent_node)
        wave_helpers.append(current_wave)
    return helpers, wave_helpers, limited


def _build_merger_stage(ctx, subtasks, limited, stage_marks):
    from dua_engine.agent import agent_models
    adk, env, shared = ctx["adk"], ctx["env"], ctx["shared"]
    progress = env["progress"]

    def merge_instruction(call_ctx):
        if "merge" not in stage_marks and "helpers" in stage_marks:
            stage_marks["merge"] = time.monotonic()
            ctx["log"](f"[dua-agent] adk helpers {stage_marks['merge'] - stage_marks['helpers']:.1f}s")
        for i, sub in enumerate(subtasks):
            status = "model call limit reached" if sub["kind"] in limited else "done"
            progress(CHIPS[i], f"{sub['title']}: {status}", "done")
        # What really ran, for the app's "2 sub-agents" label: a failed or empty helper is left out.
        shared.sub_agents = [s["title"] for s in subtasks if s["kind"] not in ctx["failed_helpers"]
                             and call_ctx.state.get(s["kind"] + "_result")]
        progress("merge", "Combining results\u2026")
        results = "\n\n".join(f"## {s['title']}\nTask: {s['task']}\nResult:\n"
                              f"{str(call_ctx.state.get(s['kind'] + '_result') or '(no result)')[:6000]}"
                              for s in subtasks)
        return MERGE_PROMPT.format(request=ctx["request_text"][:4000], results=results)

    return adk.LlmAgent(
        name="merger", model=_resolve_model(adk, shared, "merger", ctx["agent_model"]), include_contents="none",
        generate_content_config=ctx["config_for"](agent_models.tier_model("merger", ctx["agent_model"]), MERGE_TOKENS),
        output_key="dua_answer", instruction=merge_instruction, **ctx["extra"])


def _build_review_stages(ctx, subtasks):
    from dua_engine.agent import agent_models
    adk, env, shared = ctx["adk"], ctx["env"], ctx["shared"]
    progress = env["progress"]
    # An explicit DUA_AGENT_REVIEW_MODEL wins over the Pro tier; otherwise ADK_PRO_MODEL, else Flash.
    explicit_review = os.environ.get("DUA_AGENT_REVIEW_MODEL", "").strip()
    review_model = explicit_review or agent_models.tier_model("reviewer", ctx["flash_model"])
    if shared.trace is not None:
        shared.trace.models_by_agent.update({"reviewer": review_model, "reviser": review_model})

    def helper_results(call_ctx):
        return "\n\n".join(f"## {s['title']}\n{str(call_ctx.state.get(s['kind'] + '_result') or '(no result)')[:4000]}"
                             for s in subtasks)

    def review_instruction(call_ctx):
        progress("review", "Reviewing answer\u2026")
        return REVIEW_PROMPT.format(request=ctx["request_text"][:4000], results=helper_results(call_ctx),
                                    draft=str(call_ctx.state.get("dua_answer") or "")[:12000])

    def revise_instruction(call_ctx):
        verdict = parse_review(call_ctx.state.get("dua_review")) or {"issues": []}
        return REVISE_PROMPT.format(issues="\n".join("- " + i for i in verdict["issues"]),
                                    request=ctx["request_text"][:4000], draft=str(call_ctx.state.get("dua_answer") or "")[:12000])

    revisions = []
    stop_cb = ctx["stop_cb"]

    def revise_gate(callback_context=None, llm_request=None, **kwargs):
        # At most ONE revision call, and only when the reviewer asked for a fix.
        if stop_cb is not None:
            response = stop_cb(callback_context=callback_context, llm_request=llm_request, **kwargs)
            if response is not None:
                return response
        state = getattr(callback_context, "state", None) or {}
        verdict = parse_review(state.get("dua_review"))
        if verdict is None or verdict["verdict"] != "needs_fix" or revisions:
            return adk.LlmResponse(content=adk.types.Content(role="model", parts=[adk.types.Part(text="")]))
        revisions.append(1)
        progress("review", "Improving answer\u2026")
        return None

    reviewer = adk.LlmAgent(
        name="reviewer", model=_resolve_model(adk, shared, "reviewer", review_model, tiered=False),
        include_contents="none",
        generate_content_config=ctx["config_for"](review_model, REVIEW_TOKENS, json_out=True),
        output_key="dua_review", instruction=review_instruction, **ctx["extra"])
    reviser = adk.LlmAgent(
        name="reviser", model=_resolve_model(adk, shared, "reviser", review_model, tiered=False),
        include_contents="none",
        generate_content_config=ctx["config_for"](review_model, REVISE_TOKENS),
        output_key="dua_revised", instruction=revise_instruction,
        before_model_callback=ctx["gate"](revise_gate), after_model_callback=ctx["after_cb"])
    return [reviewer, reviser]


async def _run_pipeline_async(ctx):
    from dua_engine.agent import agent_models, agent_store, agent_verify
    adk, env, shared = ctx["adk"], ctx["env"], ctx["shared"]
    allowed, request_text = ctx["allowed"], ctx["request_text"]
    progress, thinking = env["progress"], env["thinking"]

    saved = None
    if env.get("adk_resume"):
        saved, finished_answer = await _restore_resumed_task(env, shared)
        if finished_answer is not None:
            shared.reused_answer = True
            return finished_answer
    if ctx["direct_only"] and saved is None:
        ctx["lane"] = "direct"
        return await _run_direct_lane(ctx)
    if saved is not None:
        subtasks = saved.state.get("dua_plan") or []
    elif len([k for k in allowed if k != "actions"]) < 2 or _facade().is_simple_direct_prompt(request_text, allowed):
        subtasks = []
    else:
        cfg_plan = ctx["config_for"](agent_models.tier_model("controller", ctx["agent_model"]), PLAN_TOKENS, json_out=True)
        # The controller only decides whether to split; helpers, merger and the direct lane keep the skill text.
        plan_extra = {**ctx["extra"], "before_model_callback": ctx["guard_in"](ctx["gate"](ctx["context"](
            stop_model_callback(adk, ctx["cancelled"]), skills=False)))}
        planner = adk.LlmAgent(
            name="controller", model=_resolve_model(adk, shared, "controller", ctx["agent_model"]),
            generate_content_config=cfg_plan, **plan_extra,
            instruction=lambda _ctx: PLAN_PROMPT.format(
                code_note="" if "code" in allowed else "; NOT available now",
                connectors_note="" if "connectors" in allowed else "; NOT available now"))
        plan_started = time.monotonic()
        plan_events = await _invoke_agent(
            adk, planner, request_text, 2,
            on_thought=lambda t: thinking(f"[Plan] {t}"), cancelled=ctx["cancelled"], observer=shared.trace)
        subtasks = parse_plan(final_text(plan_events, "controller"), allowed)
        ctx["log"](f"[dua-agent] adk plan {time.monotonic() - plan_started:.1f}s")
    if not subtasks:
        if saved is not None:
            ctx["lane"] = "direct"
            return await _run_direct_lane(ctx, saved=saved)
        if ctx["legacy"]:
            return None
        ctx["lane"] = "direct"
        return await _run_direct_lane(ctx)
    ctx["lane"] = "parallel"
    ctx["log"](f"[dua-agent] adk plan: {', '.join(s['kind'] for s in subtasks)}")
    helpers, wave_helpers, limited = _build_helper_waves(ctx, subtasks)
    stage_marks: dict[str, float] = {}
    stages = [_build_merger_stage(ctx, subtasks, limited, stage_marks)]
    review = review_enabled()
    if review:
        stages.extend(_build_review_stages(ctx, subtasks))
    root = _facade().workflow_root(adk, wave_helpers, stages, not helpers_sequential(), request_text)
    # A critic must see the full draft before any answer is published.
    live = ctx["stream_text"] if env.get("stream_text") is not None and not agent_verify.enabled() and not review else None
    session_options = None
    if agent_store.database_url() and env.get("owner_id"):
        env.setdefault("adk_run_id", str(uuid.uuid4()))
        session_options = {
            "id": env["adk_run_id"], "owner": env["owner_id"], "resume": saved is not None,
            "state": {"dua_schema": 1, "dua_plan": subtasks, "dua_request": env.get("adk_request", {})},
            "is_awaiting_approval": lambda: bool(shared.pending),
        }
        if env.get("adk_lease_held"):
            session_options["lease_held"] = True
        if env.get("adk_approval_message"):
            session_options["approval_message"] = env["adk_approval_message"]
        env["enqueue"]("event", {"type": "agent_session", "runId": env["adk_run_id"], "resumable": True})
    stage_marks["helpers"] = time.monotonic()
    sub_steps = _facade().SUB_STEPS
    events = await _invoke_agent(
        adk, root, request_text, sub_steps * len(helpers) + 2 + (2 if review else 0),
        on_thought=lambda t: thinking(f"[Merge] {t}"), cancelled=ctx["cancelled"],
        on_text=live, stream_author="merger", observer=shared.trace, session_options=session_options)
    if "merge" in stage_marks:
        ctx["log"](f"[dua-agent] adk merge {time.monotonic() - stage_marks['merge']:.1f}s")
    draft = final_text(events, "merger")
    if not review:
        return draft
    verdict = parse_review(final_text(events, "reviewer"))
    ctx["log"](f"[dua-agent] adk review: {verdict['verdict'] if verdict else 'no verdict'}")
    progress("review", "Answer reviewed", "done")
    if verdict is None or verdict["verdict"] != "needs_fix":
        return draft
    revised = final_text(events, "reviser")
    links = set(re.findall(r"https://github\.com/\S+/pull/\d+", draft))
    return revised if revised and all(link in revised for link in links) else draft


def _run_pipeline(ctx):
    return asyncio.run(_run_pipeline_async(ctx))


def _deadline_seconds(shared):
    """The CI wait budget is added only once this request really uses the PR flow."""
    from dua_engine.coding import pr_flow
    uses_pr = pr_flow.enabled() and shared.prflow is not None
    return _facade().TOTAL_SECONDS + (pr_flow.CI_SECONDS if uses_pr else 0)


def run(env, request_text, flash_model, agent_model, config_for, adk=None, log=print):
    """Returns (text, Result), or None when app.py should decide: ADK is missing or failed before any tool
    ran, or DUA_ENABLE_LEGACY_LOOP=1 and the request is simple (the old agent_tools loop answers it)."""
    import kill_switches
    from dua_engine.agent import agent_models, agent_safety, agent_tools
    from dua_engine.agent.agent_policy import Redactor
    from dua_engine.coding import coding_agent

    legacy = kill_switches.legacy_loop_enabled()
    try:
        adk = adk or _facade().load_adk()
    except ImportError:
        log("[dua-agent] ADK not installed; using the normal loop")
        return None
    shared: Any = agent_tools.AgentRun(env)  # also carries ADK-only fields (streamed, trace)
    shared.streamed = False
    shared.trace = env.get("trace")
    if shared.trace is not None:
        shared.trace.models_by_agent = {
            "controller": agent_models.tier_model("controller", agent_model),
            "merger": agent_models.tier_model("merger", agent_model),
            "dua_direct": agent_models.tier_model("direct", flash_model),
            **{k + "_agent": agent_models.tier_model("helper", flash_model) for k in SPECIALISTS},
        }
    if env.get("github") is not None:
        shared.coding = coding_agent.CodingSession(env["github"], lambda d: True, time.monotonic)
    registry = env.get("custom_tools")
    selected_tools = env.get("allowed_tools")
    allowed, direct_only, fallback = _resolve_allowed_specialists(env, registry, selected_tools, legacy)
    if fallback:
        return None
    started = time.monotonic()
    pr_text: list[str] = []  # kept for old in-run PR results; write tools now only ask for approval
    finished = threading.Event()
    app_cancelled = env.get("cancelled")

    def cancelled():
        return finished.is_set() or (app_cancelled is not None and app_cancelled())

    if shared.coding is not None:
        shared.coding.cancelled = cancelled  # pyright: ignore[reportAttributeAccessIssue] - instance hook, set per run
        shared.coding.owner_id = env.get("owner_id")

    budget = coding_agent.RunTokenBudget(session=coding_agent.session_key(env))
    shared.token_budget = budget
    if budget.session_exceeded:
        # The conversation already burned its AGENT_SESSION_TOKEN_CAP on earlier turns: stop before any model call.
        shared.status = "token_cap"
        log("[dua-agent] adk session token cap reached; no model call")
        log_config_error("AGENT_SESSION_TOKEN_CAP_REACHED", env_vars=("AGENT_SESSION_TOKEN_CAP",))
        return budget.note, Result(shared)
    gate, meter = token_cap_callbacks(adk, budget)
    redactor = Redactor()
    context = _make_context_wrapper(env, request_text, shared)

    def trusted_text():
        return request_text + "\n" + "\n".join(str(s.get("url") or "") for s in list(shared.sources))

    def on_injection(tool, hits):
        log(f"[dua-agent] injection guard: tool={tool} patterns={','.join(hits)}")
        shared.flag_injection(tool, hits)  # Space Week 3: no Space save for the rest of this request

    def guard_in(callback):
        return agent_safety.injection_guard(callback, on_flag=on_injection)

    stop_cb = guard_in(gate(context(stop_model_callback(adk, cancelled))))
    after_cb = agent_safety.output_guard(meter(shared.trace.end_model if shared.trace is not None else None),
                                         redactor, trusted_text)
    extra: dict[str, Any] = {"before_model_callback": stop_cb, "after_model_callback": after_cb}
    # Custom tools and every MCP tool (McpToolset-backed, agent_mcp.py) are untrusted: redacted and fenced.
    tool_guard = agent_safety.after_tool_guard(
        lambda name: bool(registry and name in registry.tools) or name.startswith("mcp_"), redactor)

    def stream_text(delta):
        shared.streamed = True
        return env["stream_text"](delta)

    ctx = {
        "adk": adk, "env": env, "shared": shared, "request_text": request_text,
        "flash_model": flash_model, "agent_model": agent_model, "config_for": config_for,
        "log": log, "legacy": legacy, "allowed": allowed, "direct_only": direct_only,
        "lane": "direct" if direct_only else "agent",
        "registry": registry, "selected_tools": selected_tools, "cancelled": cancelled,
        "gate": gate, "context": context, "guard_in": guard_in, "stop_cb": stop_cb,
        "after_cb": after_cb, "extra": extra, "tool_guard": tool_guard, "stream_text": stream_text,
    }
    try:
        answer = agent_tools.call_with_deadline(lambda: _run_pipeline(ctx), lambda: _deadline_seconds(shared), cancel=cancelled)
    except agent_tools.Cancelled:
        shared.cancelled = True
        shared.status = "cancelled"
        log("[dua-agent] adk stopped: the app disconnected")
        return agent_tools.STOPPED_TEXT, Result(shared)
    except agent_tools.DeadlineExceeded:
        shared.status = "deadline"
        log(f"[dua-agent] adk deadline {_deadline_seconds(shared)}s reached")
        answer = agent_deadline_note(ctx["lane"])
        completed = format_completed_steps(shared.steps)
        if completed:
            answer += "\n\n" + completed
        if pr_text:
            answer += "\n\n" + pr_text[0]
        elif shared.prflow is not None and shared.prflow.pr:
            answer += f"\n\nA pull request was opened: {shared.prflow.pr['url']}"
        return with_pending(answer, shared), Result(shared)
    except Exception as error:  # noqa: BLE001
        shared.status = "error"
        if shared.steps or pr_text or shared.streamed or env.get("adk_resume") or os.environ.get("ADK_MODELS_JSON"):
            log(f"[dua-agent] adk failed mid-run ({type(error).__name__})")
            answer = agent_mid_run_error_note(ctx["lane"])
            completed = format_completed_steps(shared.steps)
            if completed:
                answer += "\n\n" + completed
            return with_pending(answer + ("\n\n" + pr_text[0] if pr_text else ""), shared), Result(shared)
        log(f"[dua-agent] adk failed ({type(error).__name__}); using the normal loop")
        return None
    finally:
        finished.set()
        if shared.trace is not None:
            shared.trace.fail_pending()
    if answer is None:
        return None
    log(f"[dua-agent] adk total {time.monotonic() - started:.1f}s")
    if pr_text and "/pull/" not in answer:
        answer += "\n\n" + pr_text[0]
    if shared.cancelled:
        return agent_tools.STOPPED_TEXT, Result(shared)
    if budget.exceeded:
        # Graceful stop: keep any real answer, else list the steps done, and add the note once.
        shared.status = "token_cap"
        log(f"[dua-agent] adk token cap reached ({budget.used} used this run)")
        if budget.session_exceeded:
            log_config_error("AGENT_SESSION_TOKEN_CAP_REACHED", env_vars=("AGENT_SESSION_TOKEN_CAP",))
        else:
            log_config_error("AGENT_RUN_TOKEN_CAP_REACHED", env_vars=("AGENT_RUN_TOKEN_CAP", "MAX_RUN_TOTAL_TOKENS"))
        note = budget.note
        body = (answer or "").replace(note, "").strip()
        if not body and shared.steps:
            body = format_completed_steps(shared.steps)
        if shared.streamed and note not in (answer or ""):
            env["stream_text"]("\n\n" + note)
        answer = (body + "\n\n" if body else "") + note
    return with_pending(answer or "I could not combine the results.", shared), Result(shared)
