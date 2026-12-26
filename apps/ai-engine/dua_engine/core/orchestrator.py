"""Agent execution orchestration: tool_loop, _agent_producer, and agent_producer."""
import os
import uuid
from typing import Any

from dua_engine.core.error_catalog import log_config_error
from dua_engine.core.routing import (
    ADK_UNAVAILABLE,
    CODING_NOT_SET_UP,
    REPLY_CHART_HINT,
    VERIFY_SYSTEM,
    agent_route,
    context_actions_hint,
    last_user_text,
    reply_language_hint,
    sources_footer,
    with_contents_suffix,
    with_context_actions,
    with_reply_language,
)
from dua_engine.core.suggestions import (
    _auto_agent_on,
    _start_auto_pick,
    _with_agent_suggestion,
    _with_reply_suggestions,
)
from dua_engine.core.token_usage import TOKEN_LIMIT_MESSAGE, trace_tokens


def _engine():
    import app as engine
    return engine


class _Text:
    def __init__(self, text):
        self.text, self.candidates = text, []


def progress_event(step, label, state="active"):
    """Structured agent progress for the app's step UI. Older clients ignore unknown event types."""
    return {"type": "progress", "step": step, "label": label, "state": state}


def answered_by_event(kind, agents=()):
    """Who wrote this reply, for the app's label: "normal" (one plain model call), "agent" or "sub_agents" (with names)."""
    return {"type": "answered_by", "kind": kind, **({"agents": list(agents)} if kind == "sub_agents" else {})}


def _run_answered_by(run):
    """The label event of a finished agent run, or None when no complete run wrote the text (error, limit, stop)."""
    if run is None or getattr(run, "status", "ok") != "ok" or getattr(run, "reused_answer", False):
        return None
    sub_agents = getattr(run, "sub_agents", None)
    return answered_by_event("sub_agents", sub_agents) if sub_agents else answered_by_event("agent")


def tool_loop(messages, attachments, system, enqueue, owner, coding=False, cancelled=None):
    from dua_engine.agent import agent_adk, agent_safety, agent_store, agent_tools
    from dua_engine.automation import agent_automation
    from dua_engine.coding import coding_agent

    engine = _engine()
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    if coding and not token:
        enqueue("chunk", _Text(CODING_NOT_SET_UP))
        enqueue("done")
        return
    github, repo = None, ""
    try:
        if token:
            repo = coding_agent.repo_name()
            github = coding_agent.GitHubClient(token, repo)
    except coding_agent.CodingError:
        github = None
    issues = github is not None and github.issues_enabled()
    hint = (agent_tools.GITHUB_HINT.format(repo=repo) if github else "") + (agent_tools.ISSUES_HINT.format(repo=repo) if issues else "")
    prompt = agent_tools.AGENT_PROMPT.format(github=hint)
    if coding and github:
        prompt += "\n\n" + coding_agent.CODING_PROMPT.format(repo=repo, max_files=coding_agent.MAX_FILES_CHANGED)
    last = last_user_text(messages)
    prompt += agent_safety.SAFETY_PROMPT
    automation_hint = agent_automation.HINT if agent_automation.status()["configured"] else ""
    prompt += automation_hint
    level = engine.pick_thinking_level({"messages": messages, "thinkingLevel": owner.get("thinking_level")},
                                       route="code" if coding else "agent")
    level_token = engine._agent_request_level.set(level if engine.THINKING_ROUTER != "0" else None)
    try:
        model = engine.get_agent_model(system + "\n\n" + prompt)
    finally:
        engine._agent_request_level.reset(level_token)
    if not enqueue("event", progress_event("plan", "Planning\u2026")):
        return
    run_id = owner.get("adk_run_id") or str(uuid.uuid4())
    env = {
        "model": model, "enqueue": enqueue, "chunk_text": engine.chunk_text, "grounding_sources": engine.grounding_sources,
        "search_tool": engine.google_search_tool, "code_tool": agent_tools.code_tool, "fetch": agent_tools.fetch_page,
        "contents_for": lambda text: [engine.make_content("user", [engine.make_part(text=text)])],
        "imagine": engine.imagine_for_agent(owner), "memory": owner.get("memory", ""), "github": github, "request_text": last,
        "progress": lambda step, label, state="active": enqueue("event", progress_event(step, label, state)),
        "thinking": lambda delta: enqueue("event", {"type": "thinking", "delta": delta}),
        # Write tools wait for the owner's approval (agent_safety); a disconnect stops the loop.
        "owner_id": owner.get("id"), "owner_token": owner.get("token", ""),
        "conversation_id": owner.get("conversation_id"), "project_id": owner.get("project_id"),
        "approvals": agent_store.approvals(), "cancelled": cancelled,
        "run_id": run_id,
        "adk_run_id": owner.get("adk_run_id"), "adk_resume": owner.get("adk_resume", False),
        "adk_saved_session": owner.get("adk_saved_session"),
        "adk_request": owner.get("adk_request", {}),
        "adk_approval_message": owner.get("adk_approval_message"),
        "adk_lease_held": bool(owner.get("adk_lease_held", False)),
        "allowed_tools": owner.get("allowed_tools"),
        "canvas_links": owner.get("canvas_links", False),
        "channel": owner.get("channel"), "channel_rule_events": owner.get("channel_rule_events", False),
        "adk_system": system + "\n\n" + agent_safety.SAFETY_PROMPT + automation_hint,
    }
    adk_result = None
    if owner.get("token_cap") and owner.get("trace") is not None and not (agent_adk.enabled() and not coding):
        # Only when the daily token cap supplied a trace: count tool-loop model calls too.
        from dua_engine.agent.agent_observability import ObservedModel
        env["model"] = ObservedModel(model, owner["trace"])
    if agent_adk.enabled() and not coding:
        from dua_engine.agent import agent_documents, agent_toolkit
        from dua_engine.agent.agent_observability import ObservedModel, Trace
        env["custom_tools"] = agent_toolkit.configured()
        env["trace"] = owner.get("trace") or Trace(**(owner.get("trace_context") or {}))
        if agent_store.database_url():
            env["adk_run_id"] = env.get("adk_run_id") or run_id
        env["model"] = ObservedModel(model, env["trace"])
        if agent_documents.enabled():
            env["documents"] = agent_documents.Documents(owner.get("id"),
                                                         agent_documents.VertexEmbeddings(engine.get_adc_client(), env["trace"]))
        prebuilt = owner.get("built_contents") if isinstance(owner, dict) else None
        env["adk_contents"] = prebuilt if prebuilt is not None else engine.build_contents(messages, attachments)
        env["stream_text"] = (lambda delta: enqueue("event", {"type": "text", "delta": delta}))
        engine.prepare_adk_env()
        adk_result = agent_adk.run(env, last, engine.MODEL_NAME, engine.AGENT_MODEL,
                                   lambda name, tokens, json_out=False: engine.adk_config(name, tokens, json_out, thinking_level=level))
        import kill_switches
        if adk_result is None and not kill_switches.legacy_loop_enabled():
            # Unified ADK runtime: the old loop runs only with DUA_ENABLE_LEGACY_LOOP=1 (rollback).
            log_config_error(
                "AGENT_START_UNAVAILABLE",
                env_vars=("DUA_ENABLE_LEGACY_LOOP",),
                detail="adk_start_failed_legacy_loop_off",
                logger=engine.app.logger,
            )
            adk_result = (ADK_UNAVAILABLE, None)
    if adk_result is not None:
        text, run = adk_result
    else:
        from dua_engine.agent import agent_documents
        if env.get("documents") is None and agent_documents.enabled() and owner.get("id"):
            env["documents"] = agent_documents.Documents(owner.get("id"), agent_documents.VertexEmbeddings(engine.get_adc_client()))
        docs = env.get("documents") is not None
        if docs:
            tool_config = (agent_tools.default_tools(github is not None, issues, documents=True)
                           if env.get("allowed_tools") is None else
                           agent_tools.default_tools(github is not None, issues, documents=True,
                                                     allowed_tools=env.get("allowed_tools")))
        else:
            tool_config = (agent_tools.default_tools(github is not None, issues)
                           if env.get("allowed_tools") is None else
                           agent_tools.default_tools(github is not None, issues,
                                                     allowed_tools=env.get("allowed_tools")))
        loop_contents = env.get("adk_contents")
        if loop_contents is None:
            prebuilt = owner.get("built_contents") if isinstance(owner, dict) else None
            loop_contents = prebuilt if prebuilt is not None else engine.build_contents(messages, attachments)
        try:
            text, run = agent_tools.run(env, loop_contents, tool_config,
                                        coding_agent.default_tool_response)
        except coding_agent.CodingError as error:
            text, run = f"Stopped: {str(error)[:300]} No pull request was opened.", None
    if getattr(run, "cancelled", False) or (cancelled is not None and cancelled()):
        # The app is gone: no self-check, no notes learning, nothing more to stream.
        engine.app.logger.info("agent stopped: client disconnected")
        return
    sources = run.sources if run else []
    from dua_engine.agent import agent_verify
    if agent_verify.enabled() and not coding and run is not None and not getattr(run, "pending", None):
        verify_model = engine.get_model(VERIFY_SYSTEM)
        if env.get("trace"):
            from dua_engine.agent.agent_observability import ObservedModel
            verify_model = ObservedModel(verify_model, env["trace"])
        text = agent_verify.check(last, text, getattr(run, "evidence", None) or getattr(run, "steps", []), sources,
                                  verify_model, env["model"], engine.chunk_text,
                                  lambda step, label, state="active": enqueue("event", progress_event(step, label, state)),
                                  conversation=messages)
    if sources and not enqueue("event", {"type": "sources", "sources": sources}):
        return
    if not enqueue("event", progress_event("answer", "Writing the answer\u2026")):
        return
    if not getattr(run, "streamed", False) and not enqueue("chunk", _Text(text)):
        return
    footer = sources_footer(sources)
    if footer and not enqueue("event", {"type": "text", "delta": footer}):
        return
    if env.get("trace"):
        summary = env["trace"].summary()
        env["trace"].emit("request.end", status=getattr(run, "status", "ok"), calls=summary["calls"],
                          usage_complete=summary["usageComplete"])
        enqueue("event", {"type": "usage", **summary})
    answered_by = _run_answered_by(run) if owner.get("answered_by") else None
    if answered_by and not enqueue("event", answered_by):
        return
    enqueue("done")


def agent_producer(messages, attachments, system, owner=None, cancelled=None):
    """Dua AI: route -> (direct reply) or one general tool-calling loop (agent_tools).
    [cancelled]() turns true when the app disconnected; the loop then stops calling the model and tools."""
    engine = _engine()
    limit = engine.daily_token_limit()
    owner_id = (owner or {}).get("id")
    inner = engine._agent_producer(messages, attachments, system, owner, cancelled, observe=limit > 0 and bool(owner_id))
    if _auto_agent_on(owner):
        # The choice already ran before the reply (agent_selected), so the same reply never also suggests an agent.
        owner = {**(owner or {}), "suggest_agents": []}
    if limit <= 0 or not owner_id:
        return _with_agent_suggestion(_with_reply_suggestions(inner, messages, owner), messages, owner)

    def produce(enqueue):
        if engine.tokens_used_today(owner_id) >= limit:
            engine.app.logger.info("agent daily token limit reached")
            enqueue("chunk", _Text(TOKEN_LIMIT_MESSAGE))
            enqueue("done")
            return
        try:
            inner(enqueue)
        finally:
            engine.add_tokens(owner_id, trace_tokens(inner.trace) if getattr(inner, "trace", None) is not None else 0)
    return _with_agent_suggestion(_with_reply_suggestions(produce, messages, owner), messages, owner)


def _agent_producer(messages, attachments, system, owner=None, cancelled=None, observe=False):
    def produce(enqueue):
        from dua_engine.agent import agent_adk, agent_models, agent_suggest
        engine = _engine()
        current_owner = dict(owner or {})
        trace = current_owner.get("trace")
        trace_context = current_owner.get("trace_context") or {}
        if observe and trace is None:
            from dua_engine.agent.agent_observability import Trace
            trace = current_owner["trace"] = Trace(**trace_context)
        if observe:
            current_owner["token_cap"] = True
        produce.trace = trace
        if agent_adk.enabled():
            from dua_engine.agent.agent_observability import Trace
            trace = trace or Trace(**trace_context)
            current_owner["trace"] = trace
            produce.trace = trace
        engine.get_model(system)
        if not current_owner.get("adk_resume"):
            # Phase 1 shadow skill router: logs a ranking on its own thread, never changes this turn.
            from dua_engine.agent import skill_router
            if skill_router.enabled():
                from dua_engine.agent import agent_documents
                shadow_trace = current_owner.get("trace")
                skill_router.shadow(shadow_trace, last_user_text(messages), current_owner.get("requested_skills"),
                                    lambda: agent_documents.VertexEmbeddings(engine.get_adc_client(), shadow_trace))
        # Started before the route decision so the two overlap: the message waits only for what is left of the choice.
        auto_pick = _start_auto_pick(messages, current_owner, trace)
        if current_owner.get("adk_resume"):
            route = "agent"
        elif agent_adk.enabled() and agent_models.routes():
            route = agent_route(current_owner.get("agent_mode"), lambda: "agent")
        elif agent_adk.enabled():
            # Unified ADK pre-answer routing: deterministic heuristics first (zero LLM calls),
            # then let ADK's single planning path decide instead of paying route_agent + controller serially.
            route = agent_route(current_owner.get("agent_mode"), lambda: engine.heuristic_route(messages) or "agent")
        else:
            route = agent_route(current_owner.get("agent_mode"), lambda: (
                engine.route_agent(messages, attachments, system, observer=trace) if trace
                else engine.route_agent(messages, attachments, system)))
        chosen, reason, reply_system = None, "", system
        if auto_pick is not None:
            chosen, reason = auto_pick.wait(), auto_pick.reason
            if chosen and route == "code":
                # A coding request stays with Dua AI's coding agent, unless it continues the agent's own reply.
                if auto_pick.kept:
                    route = "agent"
                else:
                    chosen = None
            if trace is not None:
                # Ids and timing only. app.logger.info lines never reach the Cloud Run log; trace lines do.
                trace.emit("auto_agent.pick", agent=chosen["id"] if chosen else "dua-ai", status=auto_pick.outcome,
                           route=route, duration_ms=auto_pick.ms, added_ms=auto_pick.added_ms)
        elif current_owner.get("adk_resume") and current_owner.get("resume_agent"):
            chosen = agent_suggest.load_own_agent(current_owner.get("id"), current_owner.get("token"),
                                                  current_owner["resume_agent"])
        if chosen:
            reply_system += agent_suggest.agent_block(chosen)
            # A durable run that is resumed later must continue as the same agent.
            current_owner["adk_request"] = {**(current_owner.get("adk_request") or {}), "autoAgentId": chosen["id"]}
            if not enqueue("event", agent_suggest.selected_event(chosen, reason)):
                return
        if current_owner.get("reply_charts") and route != "code":
            reply_system += REPLY_CHART_HINT
        built_contents = current_owner.get("built_contents")
        turn = messages
        if not current_owner.get("adk_resume"):
            route, turn = with_context_actions(route, messages, current_owner.get("context_actions"))
            ctx_hint = context_actions_hint(current_owner.get("context_actions"))
            if ctx_hint and built_contents is not None:
                built_contents = with_contents_suffix(built_contents, ctx_hint)
            turn = with_reply_language(turn, current_owner.get("reply_language"))
            lang_hint = reply_language_hint(current_owner.get("reply_language"))
            if lang_hint and built_contents is not None:
                built_contents = with_contents_suffix(built_contents, lang_hint)
        if built_contents is not None:
            current_owner["built_contents"] = built_contents
        engine.app.logger.info("agent route: %s", route)
        level = engine.pick_thinking_level({"messages": turn, "thinkingLevel": current_owner.get("thinking_level")}, route=route)
        if route == "chat":
            level = engine.direct_reply_level(level, current_owner.get("agent_mode"), current_owner.get("thinking_level"), last_user_text(turn))
        engine.app.logger.info("thinking level: %s", level)
        if route == "chat":
            # Casual message: one streamed reply with full history, no Search/tools.
            # Casual replies keep identity and scoped memory, without the full skill bodies.
            from dua_engine.agent.dua_agent_skills import without_skill_instruction
            casual_system = without_skill_instruction(reply_system)
            casual = engine.get_model(casual_system)
            if trace:
                from dua_engine.agent.agent_observability import ObservedModel
                casual = ObservedModel(casual, trace)
            show_thoughts = engine.CHAT_THINKING_EVENTS != "0"
            casual_contents = built_contents if built_contents is not None else engine.build_contents(turn, attachments)
            for chunk in casual.generate_content(
                casual_contents,
                generation_config={
                    "max_output_tokens": engine.AGENT_ANSWER_TOKENS,
                    **({"thinking_level": level} if engine.THINKING_ROUTER != "0" else {}),
                    **({"include_thoughts": True} if show_thoughts else {}),
                },
                stream=True,
            ):
                # Same "thinking" event as plain chat (routes.py), sent before this chunk's answer text.
                thought = engine.chunk_thoughts(chunk) if show_thoughts else ""
                if thought and not enqueue("event", {"type": "thinking", "delta": thought}):
                    return
                if not enqueue("chunk", chunk):
                    return
            if trace:
                summary = trace.summary()
                with trace.lock:
                    thinking_tokens = trace.calls[-1].get("thinking") if trace.calls else None
                # Level actually sent in generation_config; thoughts_token_count of the reply call.
                trace.emit("request.end", status="ok", calls=summary["calls"], usage_complete=summary["usageComplete"],
                           thinking_level=level if engine.THINKING_ROUTER != "0" else None, thinking_tokens=thinking_tokens)
                enqueue("event", {"type": "usage", **summary})
            # One model call without tools; it counts as an agent only when the user's own agent answers.
            if current_owner.get("answered_by"):
                enqueue("event", answered_by_event("agent" if chosen else "normal"))
            enqueue("done")
            return
        if cancelled is not None and cancelled():
            return
        engine.tool_loop(turn, attachments, reply_system, enqueue, current_owner, coding=route == "code", cancelled=cancelled)

    produce_fn: Any = produce
    return produce_fn
