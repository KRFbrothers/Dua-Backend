"""Chat routes: /api/chat (JSON or SSE stream, plain chat and Agent mode), /api/title, /api/brief and /api/page.

Moved from app.py without behaviour changes. Handlers import ``app`` at request time and read every
app-level helper or setting as ``engine.NAME``, so monkeypatching ``app`` in tests still applies.
"""

import json
import os
from concurrent.futures import ThreadPoolExecutor

from flask import Response, g, jsonify, request, stream_with_context

from dua_engine.core.error_catalog import ENGINE_ERRORS, log_config_error

_PRE_STREAM_POOL = ThreadPoolExecutor(max_workers=12, thread_name_prefix="dua-prestream")
_SAVE_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="dua-msg-save")
PRE_STREAM_MEMORY_TIMEOUT = 6.0
PRE_STREAM_CHANNEL_TIMEOUT = 10.0
PRE_STREAM_PROJECT_TIMEOUT = 6.0
PRE_STREAM_SUMMARY_TIMEOUT = 4.0
USER_SAVE_SYNC_TIMEOUT = 6.0
STOP_POLL_SECONDS = 2.0  # how often a running reply checks for the owner's Stop (STOP_POLL_MS in dua-api)


def register_chat_routes(app):
    @app.route("/api/chat", methods=["POST"])
    def api_chat():
        import app as engine
        # Owner only: Dua AI is locked to the owner; friends and invited members get 403.
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return jsonify({"error": "Invalid request."}), 400
        temporary = data.get("temporary", False)
        if not isinstance(temporary, bool):
            return engine.no_store(jsonify({"error": "Invalid temporary option."}), 400)
        use_memory = data.get("useMemory", True)
        if not isinstance(use_memory, bool):
            return engine.no_store(jsonify({"error": "Invalid useMemory option."}), 400)
        resume_id = data.get("resumeRun")
        raw_conv_id = data.get("conversation_id")
        if raw_conv_id is None:
            raw_conv_id = data.get("conversationId")
        if temporary:
            if resume_id is not None:
                return engine.no_store(jsonify({"error": "Temporary chat cannot be combined with resumeRun."}), 400)
            if raw_conv_id is not None and raw_conv_id != "":
                return engine.no_store(jsonify({"error": "Temporary chat cannot be combined with conversation_id."}), 400)
            if data.get("persistence") is not None:
                return engine.no_store(jsonify({"error": "Temporary chat cannot be combined with persistence."}), 400)
        memory_enabled = use_memory and not temporary
        saved = None
        if resume_id is not None:
            import asyncio

            from dua_engine.agent import agent_adk, agent_store
            if not agent_store.database_url() or not agent_adk.enabled():
                log_config_error(
                    "RESUMABLE_SESSIONS_UNCONFIGURED",
                    env_vars=("ADK_SESSION_DB_URL",),
                    logger=app.logger,
                )
                return engine.no_store(jsonify({"error": ENGINE_ERRORS.RESUMABLE_SESSIONS_UNAVAILABLE}), 503)
            try:
                if not isinstance(resume_id, str):
                    raise TypeError()
                saved = asyncio.run(agent_store.get_task(g.owner_id, resume_id))
                if saved is None or saved.state.get("dua_schema") != 1 or not saved.state.get("dua_request"):
                    return engine.no_store(jsonify({"error": "Owned task not found."}), 404)
                if saved.state.get("dua_answer") and not saved.state.get("dua_awaiting_approval"):
                    return engine.no_store(jsonify({"error": "This task already completed. No work was repeated."}), 409)
                data = {**saved.state["dua_request"], "mode": "agent", "stream": True}
            except (ValueError, TypeError):
                return engine.no_store(jsonify({"error": "Invalid task ID."}), 400)
            except Exception:  # noqa: BLE001 - any storage failure is a 503, never details
                return engine.no_store(jsonify({"error": "Task storage is unavailable."}), 503)
        conversation_id = data.get("conversation_id")
        if conversation_id is None:
            conversation_id = data.get("conversationId")
        if conversation_id is not None and conversation_id != "":
            from dua_engine.agent import agent_context
            if not agent_context.valid_conversation_id(conversation_id):
                return engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_CONVERSATION_ID}), 400)
        else:
            conversation_id = None
        # The client's own id for this reply, so its Stop button can name it (agent_context.run_stopped).
        run_id = data.get("runId")
        if run_id is not None:
            from dua_engine.agent import agent_context
            if not agent_context.valid_conversation_id(run_id):
                return engine.no_store(jsonify({"error": "Invalid runId."}), 400)
            run_id = run_id.lower()
        # dua-api's plain chat (chat-engine.mjs) saves the chat itself, so it sends no conversation_id; this one is
        # only read to notice the owner's Stop. Nothing is loaded from it or saved to it.
        stop_conversation_id = conversation_id
        if conversation_id is None and data.get("stopConversationId") is not None:
            from dua_engine.agent import agent_context
            stop_conversation_id = data["stopConversationId"]
            if not agent_context.valid_conversation_id(stop_conversation_id):
                return engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_CONVERSATION_ID}), 400)
        if "projectInstructions" in data or "projectMemory" in data:
            return engine.no_store(jsonify({"error": "Invalid project context."}), 400)
        project_id = data.get("projectId")
        if project_id is None:
            project_id = data.get("project_id")
        if project_id is not None and project_id != "":
            from dua_engine.agent import agent_context
            if not agent_context.valid_project_id(project_id):
                return engine.no_store(jsonify({"error": "Invalid projectId."}), 400)
        else:
            project_id = None
        if data.get("persistence") is not None:
            return jsonify({"error": "Server reply saving is not available on the Google Cloud engine."}), 400
        if data.get("model") is not None and data.get("model") not in engine.APP_MODELS:
            return jsonify({"error": ENGINE_ERRORS.UNSUPPORTED_MODEL}), 400
        owner_id = getattr(g, "owner_id", None)
        owner_token = getattr(g, "owner_token", "")
        memories_future = None
        channel_future = None
        project_future = None
        summary_future = None

        def _cancel_prestream():
            if memories_future is not None:
                memories_future.cancel()
            if summary_future is not None:
                summary_future.cancel()
            if channel_future is not None:
                channel_future.cancel()
            if project_future is not None:
                project_future.cancel()

        def _abort(response):
            _cancel_prestream()
            return response

        try:
            attachments = engine.decode_attachments(data.get("attachments"))
            contents = engine.build_contents(data.get("messages"), attachments)
            if owner_id and owner_token:
                from dua_engine.agent import agent_context
                if memory_enabled:
                    query_text = agent_context.last_user_text(data.get("messages"))
                    memories_future = _PRE_STREAM_POOL.submit(
                        agent_context.load_scoped_memories, owner_id, owner_token, conversation_id, query=query_text
                    )
                if conversation_id:
                    channel_future = _PRE_STREAM_POOL.submit(
                        agent_context.load_channel_context, owner_id, owner_token, conversation_id
                    )
                    # Chat summary (DUA_ENABLE_CHAT_SUMMARY, default off): the older turns the app no longer sends.
                    from dua_engine.agent import chat_summary
                    if not temporary and chat_summary.enabled():
                        summary_future = _PRE_STREAM_POOL.submit(
                            chat_summary.load_summary, owner_id, owner_token, conversation_id
                        )
                if project_id and agent_context.supabase_config():
                    chat_ctx_id = data.get("context", {}).get("id") if isinstance(data.get("context"), dict) else None
                    project_future = _PRE_STREAM_POOL.submit(
                        agent_context.load_project_context, owner_id, owner_token, project_id, chat_id=chat_ctx_id
                    )
            # Custom skill bodies are read with the owner's own token (RLS); starter-only requests skip Supabase.
            # When loading authoritative project context from Supabase, omit client-supplied memory so server notes win.
            system_data = {**data, "memory": ""} if project_future is not None else data
            system = engine.system_text(system_data, engine.custom_skills_for(data, owner_token))
        except engine.BadRequest as error:
            return _abort((jsonify({"error": error.message}), error.status))

        agent = data.get("mode") == "agent"
        # Dua AI composer mode (Teamily-style Auto / Instant / Agentic); Agent mode only, default "auto".
        agent_mode = data.get("agentMode", "auto")
        if "agentMode" in data and (not agent or agent_mode not in engine.AGENT_MODES):
            return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_AGENT_MODE}), 400))
        # Dua AI composer Quick Actions Memory / Recall (#4); Agent mode only.
        context_actions = data.get("contextActions", [])
        if "contextActions" in data and (
                not agent or not isinstance(context_actions, list) or len(context_actions) > len(engine.CONTEXT_ACTIONS) or
                any(action not in engine.CONTEXT_ACTIONS for action in context_actions) or
                len(set(context_actions)) != len(context_actions)):
            return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_CONTEXT_ACTIONS}), 400))
        if "remember" in context_actions and not memory_enabled:
            return _abort(engine.no_store(jsonify({"error": "remember context action is not allowed when temporary is true or useMemory is false."}), 400))
        # Dua AI chat info drawer "Reply language" (#7); Agent mode only, one of engine.REPLY_LANGUAGES.
        reply_language = data.get("replyLanguage")
        if "replyLanguage" in data and (not agent or reply_language not in engine.REPLY_LANGUAGES):
            return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_REPLY_LANGUAGE}), 400))
        # Dua AI composer Think pill (Low / Medium / High); Agent mode only. Absent: the engine picks the level.
        thinking_hint = data.get("thinkingLevel")
        if "thinkingLevel" in data and (not agent or thinking_hint not in engine.THINKING_LEVELS):
            return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_THINKING_LEVEL}), 400))
        allowed_tools = None
        if "allowedTools" in data:
            selected = data.get("allowedTools")
            if not agent:
                return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.TOOLS_REQUIRE_AGENT_MODE}), 400))
            if (not isinstance(selected, list) or len(selected) > 128 or
                    any(not isinstance(name, str) or not name or len(name) > 64 for name in selected) or
                    len(set(selected)) != len(selected)):
                return _abort(engine.no_store(jsonify({"error": ENGINE_ERRORS.INVALID_ALLOWED_TOOLS}), 400))
            allowed_tools = set(selected)
            try:
                import kill_switches
                from dua_engine.agent import agent_adk, agent_documents, agent_toolkit, agent_tools
                from dua_engine.coding import coding_agent
                token = os.environ.get("GITHUB_TOKEN", "").strip()
                github = coding_agent.GitHubClient(token, coding_agent.repo_name()) if token else None
                names = {item["name"] for item in agent_tools.declarations(
                    github is not None, github is not None and github.issues_enabled(),
                    agent_documents.enabled())}
                if agent_adk.enabled() and not kill_switches.agent_disabled() and kill_switches.maintenance_message() is None:
                    names.update(agent_toolkit.configured().tools)
                import imagine
                if not imagine.enabled() or not g.owner_id or not getattr(g, "owner_token", ""):
                    names.discard("generate_image")
                unavailable = sorted(allowed_tools - names)
                if unavailable:
                    return _abort(engine.no_store(jsonify({"code": "tool_unavailable", "error": "One or more selected tools are unavailable.",
                                             "tools": unavailable}), 422))
            except Exception:
                app.logger.exception("agent tool capability validation failed")
                return _abort(engine.no_store(jsonify({"error": "Agent tool capabilities are unavailable."}), 503))
        import kill_switches
        paused = kill_switches.maintenance_message()
        if paused:
            return _abort(engine.no_store(jsonify({"error": paused, "maintenance": True}), 503))
        if agent and kill_switches.agent_disabled():
            return _abort(engine.no_store(jsonify({"error": kill_switches.AGENT_PAUSED, "paused": "agent"}), 503))
        import openrouter
        free_model = data.get("openrouter")
        if free_model is not None and (not openrouter.enabled() or not openrouter.allowed(free_model)):
            return _abort((jsonify({"error": "This free model is not available. Choose another model."}), 400))
        # Free models answer plain chat only; Agent, web, code and Build stay on Gemini.
        use_free = free_model is not None and data.get("stream") is True and not agent and data.get("mode") in (None, "auto", "reasoning") \
            and not data.get("web") and not data.get("code")
        if agent and data.get("stream") is not True:
            return _abort((jsonify({"error": "Agent mode needs streaming. Update the app."}), 400))
        chat_config = {}
        if not agent and not use_free:
            level = engine.pick_thinking_level(data)
            app.logger.info("thinking level: %s", level)
            if engine.THINKING_ROUTER != "0":
                chat_config["generation_config"] = {"thinking_level": level}
            if data.get("stream") is True and engine.CHAT_THINKING_EVENTS != "0":
                chat_config.setdefault("generation_config", {})["include_thoughts"] = True
            if engine.CHAT_MAX_OUTPUT_TOKENS > 0:
                chat_config.setdefault("generation_config", {})["max_output_tokens"] = engine.CHAT_MAX_OUTPUT_TOKENS
            try:
                tools = engine.plain_chat_tools(data)
            except Exception:  # noqa: BLE001 - plain chat tool configuration failure is 502
                app.logger.warning("plain chat tool configuration unavailable")
                return _abort((jsonify({"error": engine.GENERIC_ERROR}), 502))
            if tools:
                chat_config["tools"] = tools
        # Server-verified project context (dua_cloud_snapshots): authoritative project instructions and memory notes.
        project_ctx = None
        project_memory_text = None
        if project_future is not None:
            from dua_engine.agent import agent_context
            try:
                project_ctx = project_future.result(timeout=PRE_STREAM_PROJECT_TIMEOUT)
            except agent_context.ProjectContextError as error:
                return _abort(engine.no_store(jsonify({"error": error.message}), error.status))
            except Exception:  # noqa: BLE001 - fail closed when project lookup fails
                project_future.cancel()
                return _abort(engine.no_store(jsonify({"error": "Project could not be loaded. Sync and retry."}), 503))
            if project_ctx is not None:
                use_personal_mem = bool(isinstance(data.get("memory"), str) and data["memory"].strip())
                project_memory_text = agent_context.format_project_context(project_ctx, use_personal_memory=use_personal_mem)
                system += agent_context.project_context_block(project_ctx, use_personal_memory=use_personal_mem)
        # Scoped Living Memory (global + group:<conversation_id>), read with the owner's token under RLS.
        # A separate system block, so the client "memory" 8192 cap is untouched; fails open to "" within the timeout.
        scoped_memory = ""
        if memories_future is not None:
            from dua_engine.agent import agent_context
            try:
                scoped_memory = memories_future.result(timeout=PRE_STREAM_MEMORY_TIMEOUT) or ""
            except Exception:  # noqa: BLE001 - fail open within timeout
                memories_future.cancel()
                scoped_memory = ""
            system += agent_context.scoped_memory_block(scoped_memory)
        # Chat channels (202701020001): a channel chat follows its saved rules; the Everything channel also knows the
        # owner's other channels. dua://channel/<id> links only for a client that opens them (`channelLinks: true`).
        channel = None
        if channel_future is not None:
            from dua_engine.agent import agent_context
            try:
                channel = channel_future.result(timeout=PRE_STREAM_CHANNEL_TIMEOUT)
            except Exception:  # noqa: BLE001 - fail open within timeout
                channel_future.cancel()
                channel = None
            system += agent_context.channel_block(channel, links=bool(agent) and data.get("channelLinks") is True,
                                                  can_save=bool(agent))
        if summary_future is not None:
            from dua_engine.agent import chat_summary
            try:
                summary_row = summary_future.result(timeout=PRE_STREAM_SUMMARY_TIMEOUT)
            except Exception:  # noqa: BLE001 - fail open within timeout: the reply goes on without a summary
                summary_future.cancel()
                summary_row = None
            system += chat_summary.summary_block(summary_row)
        include_code = not agent and not use_free and bool(data.get("code")) and engine.CHAT_CODE_EXECUTION == "1"
        # Plain chat only: Agent (route_agent + tool loop) and OpenRouter free models keep their own models.
        chat_model = None if agent or use_free else engine.get_chat_model(system, data)
        if data.get("stream") is not True:
            try:
                try:
                    response = chat_model.generate_content(contents, **chat_config)  # pyright: ignore[reportOptionalMemberAccess]
                except Exception as error:
                    if not engine.wait_for_chat_retry(error):
                        raise
                    response = chat_model.generate_content(contents, **chat_config)  # pyright: ignore[reportOptionalMemberAccess]
                text = engine.chat_chunk_text(response, include_code)
                grounding = engine.grounding_metadata(response)
                sources = grounding["sources"]
            except Exception as error:
                app.logger.exception("api chat failed")
                info = engine.classify_upstream_error(error)
                payload = {"error": info["message"], "code": info["code"], "retryable": info["retryable"]}
                if "retryAfterSeconds" in info:
                    payload["retryAfterSeconds"] = info["retryAfterSeconds"]
                resp = jsonify(payload)
                if "retryAfterSeconds" in info:
                    resp.headers["Retry-After"] = str(info["retryAfterSeconds"])
                return engine.no_store(resp, info["status"])
            if not text.strip() and not engine.finish_truncated(response):
                return engine.no_store(jsonify({
                    "error": engine.GENERIC_ERROR,
                    "code": "empty_reply",
                    "retryable": True,
                }), 502)
            result = {"text": text + engine.sources_footer(sources)}
            if sources:
                result["sources"] = sources
                if grounding["queries"]:
                    result["queries"] = grounding["queries"]
                if grounding["citations"]:
                    result["citations"] = grounding["citations"]
            notice = engine.unsupported_notice(data)
            if notice:
                result["notice"] = notice
            if engine.finish_truncated(response):
                result.update(truncated=True, hint=engine.CONTINUE_HINT)
            return jsonify(result)

        notice = engine.unsupported_notice(data)
        if use_free:
            has_files = bool(attachments) or any(isinstance(m, dict) and m.get("attachments") for m in data.get("messages") or [])
            notice = "Free models read text only; attached images and audio were not sent." if has_files else None

        def _trim_adk_request(raw):
            clean = {}
            for k in ("messages", "attachments", "memory", "personality", "model", "allowedTools",
                      "conversation_id", "conversationId", "projectId", "project_id"):
                if k not in raw:
                    continue
                if k == "attachments" and isinstance(raw[k], list):
                    clean[k] = [{"name": a.get("name"), "mimeType": a.get("mimeType")} for a in raw[k] if isinstance(a, dict)]
                elif k == "messages" and isinstance(raw[k], list):
                    clean[k] = raw[k][-24:]
                else:
                    clean[k] = raw[k]
            return clean

        from dua_engine.agent import agent_suggest
        trace_context = engine.incoming_trace_context()
        if agent and not trace_context.get("trace_id"):
            # Fixed up front so the agent's Trace and the saved reply (dua_messages.trace_id) share one id.
            import uuid
            trace_context = {"trace_id": uuid.uuid4().hex}
        base_memory = project_memory_text if project_memory_text is not None else (
            data.get("memory") if isinstance(data.get("memory"), str) else ""
        )
        owner = {"id": getattr(g, "owner_id", None), "token": getattr(g, "owner_token", ""),
                 "conversation_id": conversation_id,
                 "project_id": project_id,
                 "memory": "\n\n".join(part for part in (base_memory, scoped_memory) if part),
                 "allowed_tools": sorted(allowed_tools) if allowed_tools is not None else None,
                 "agent_mode": agent_mode,
                 "context_actions": list(context_actions),
                 "reply_language": reply_language if agent else None,
                 "thinking_level": thinking_hint if agent else None,
                 # #3: the caller's own agents Dua AI may suggest, added by dua-api's gateway (agent_suggest.py).
                 "suggest_agents": agent_suggest.clean_agents(data.get("agents")) if agent else [],
                 # Auto agent: only for a client that asks (`agentAuto: true`); one of `agents` may answer this message.
                 "auto_agent": bool(agent) and data.get("agentAuto") is True,
                 "previous_agent": data.get("previousAgentId") if agent else None,
                 # Set by the engine in a saved run (app._agent_producer), never read from a normal request.
                 "resume_agent": data.get("autoAgentId") if resume_id is not None else None,
                 # Duet quick replies, only for a client that asks (`replySuggestions: true`, reply_suggest.py).
                 "reply_suggestions": bool(agent) and data.get("replySuggestions") is True,
                 # Duet inline canvas links, only for a client that opens `dua://canvas/<id>` (`canvasLinks: true`).
                 "canvas_links": bool(agent) and data.get("canvasLinks") is True,
                 # Who wrote the reply (`answered_by`), only for a client that shows it (`answeredBy: true`).
                 "answered_by": bool(agent) and data.get("answeredBy") is True,
                 # Charts inside the reply, only for a client that draws a `dua-chart` block (`replyCharts: true`).
                 "reply_charts": bool(agent) and data.get("replyCharts") is True,
                 # Chat channels: the channel this chat is (save_channel_rule needs it), and a `channel_rule_saved`
                 # event only for a client that shows it (`channelRules: true`).
                 "channel": {"id": channel["id"], "title": channel["title"]} if agent and channel else None,
                 "channel_rule_events": bool(agent) and data.get("channelRules") is True,
                 # Skill ids the app sent; only the shadow skill router reads them (skill_router.py).
                 "requested_skills": list(data.get("skills") or []) if agent and isinstance(data.get("skills"), list) else [],
                 "adk_run_id": resume_id, "adk_resume": resume_id is not None,
                 "adk_saved_session": saved,
                 "trace_context": trace_context,
                 "adk_request": _trim_adk_request(data),
                 "built_contents": contents}

        # Save this turn in the owner's conversation (dua_messages) when the app sent a conversation_id:
        # the user turn starts asynchronously alongside the stream, and the reply waits for its outcome
        # after "done", like Node's /api/chat. Fails open (a storage problem never breaks chat), needs
        # the owner's token (RLS), and a resumed run is not saved twice.
        save_reply = None  # pyright: ignore[reportAssignmentType]
        user_save_future = None
        auto_agent = []  # events() puts the id of the agent that answers here (agent_selected), else the reply is Dua AI's
        space_artifact_saved = []  # events() marks it when save_space_artifact already saved this reply's artifact
        if not temporary and conversation_id and resume_id is None and owner_id and owner_token:
            from dua_engine.agent import agent_context
            save_owner = (owner_id, owner_token)
            save_user_text = agent_context.last_user_text(data.get("messages"))
            future = _SAVE_POOL.submit(
                agent_context.save_conversation_message,
                save_owner[0], save_owner[1], conversation_id, "user", save_user_text,
            )
            user_save_future = future
            reply_agent = "dua-ai" if agent else None
            # The newest saved turns the app sends itself (its messages plus this reply), left out of the summary.
            summary_window = len(data.get("messages") or []) + 1
            reply_trace = trace_context.get("trace_id") if agent else None

            def save_reply(text, status="completed", sources=None):
                try:
                    user_saved = bool(future.result(timeout=USER_SAVE_SYNC_TIMEOUT))
                except Exception:  # noqa: BLE001 - fail open if user-turn save timed out or failed
                    user_saved = False
                if not user_saved:
                    return
                author = auto_agent[0] if auto_agent else reply_agent
                extra = {}
                if status == "partial":
                    extra["status"] = "partial"
                if sources is not None:
                    extra["sources"] = sources
                saved = agent_context.save_conversation_message(
                    save_owner[0], save_owner[1], conversation_id, "assistant", text,
                    agent_id=author, trace_id=reply_trace, **extra,
                )
                if saved and status != "partial":
                    # Chat summary (off by default): merge older turns in the background; the reply never waits.
                    from dua_engine.agent import chat_summary
                    chat_summary.refresh_later(save_owner[0], save_owner[1], conversation_id, summary_window)
                if saved and status != "partial" and not space_artifact_saved:
                    # Artifacts v2: a page, image or long document in the reply goes into the library,
                    # unless save_space_artifact already saved it in this request (no second copy).
                    agent_context.save_chat_artifact(save_owner[0], save_owner[1], conversation_id, text,
                                                     save_user_text, agent_id=author)

        def events():
            chunks = engine.queue.Queue(maxsize=16)
            stopped = engine.threading.Event()

            def enqueue(kind, chunk=None):
                while not stopped.is_set():
                    try:
                        chunks.put((kind, chunk), timeout=0.5)
                        return True
                    except engine.queue.Full:
                        continue
                return False

            def vertex_stream():
                iterator = None
                try:
                    if agent:
                        engine.agent_producer(data.get("messages"), attachments, system, owner, cancelled=stopped.is_set)(enqueue)
                        return
                    if use_free:
                        openrouter.stream(free_model, system, data.get("messages"), enqueue, reasoning=data.get("mode") == "reasoning")
                        return
                    retried = False
                    while True:
                        received = False
                        try:
                            iterator = iter(chat_model.generate_content(contents, stream=True, **chat_config))  # pyright: ignore[reportOptionalMemberAccess]
                            for chunk in iterator:
                                received = True
                                if not enqueue("chunk", chunk):
                                    break
                            break
                        except Exception as error:
                            # Retry 429 once, only before any chunk reached the client; never after partial output.
                            if retried or received or stopped.is_set() or not engine.wait_for_chat_retry(error):
                                raise
                            retried = True
                            if iterator is not None and hasattr(iterator, "close"):
                                try:
                                    iterator.close()
                                except Exception:  # noqa: BLE001, S110 - best-effort close of an abandoned stream
                                    pass
                            iterator = None
                    enqueue("done")
                except Exception as error:
                    app.logger.exception("api chat stream failed")
                    enqueue("error", engine.classify_upstream_error(error))
                finally:
                    if iterator is not None and hasattr(iterator, "close"):
                        try:
                            iterator.close()
                        except Exception:
                            app.logger.exception("Vertex stream cleanup failed")

            worker = engine.threading.Thread(target=vertex_stream, name="dua-vertex-stream", daemon=True)
            worker.start()

            def watch_stop():
                # The owner's Stop is read from storage: a closed connection does not reliably reach this
                # process, and the stop request may land on another instance.
                from dua_engine.agent import agent_context
                while not stopped.wait(STOP_POLL_SECONDS):
                    answer = agent_context.run_stopped(owner_id, owner_token, stop_conversation_id, run_id)
                    if answer is None:
                        return
                    if answer:
                        app.logger.info("chat stopped by the owner")
                        stopped.set()
                        try:
                            chunks.put(("stopped", None), timeout=30)  # wakes the loop below
                        except engine.queue.Full:
                            pass
                        return

            if run_id and stop_conversation_id and owner_id and owner_token:
                engine.threading.Thread(target=watch_stop, name="dua-stop-watch", daemon=True).start()
            user_stopped = False
            truncated = False
            sent = False
            plain_grounding = {"sources": [], "queries": [], "citations": []}
            emitted_sources = None
            # Plain Gemini chat only, and only for a client that asks (`replyUsage: true`): `done` names the model and its
            # tokens. The engine does not add them to the daily count; dua-api, which asks, does (chat-token-limit.mjs).
            reply_usage = {} if data.get("replyUsage") is True and not agent and not use_free else None
            reply_parts = []
            stream_done = False

            def keepalive():
                # Comment keeps older clients and tests alive; Agent mode also sends the existing
                # progress event shape so Android's data: parser can reset its read timeout.
                yield ": heartbeat\n\n"
                if agent:
                    yield engine.sse(engine.progress_event("wait", "Still working\u2026"))

            try:
                # Flush headers promptly; the worker also covers delays obtaining the iterator itself.
                yield from keepalive()
                if notice:
                    yield engine.sse({"type": "notice", "message": notice})
                while True:
                    try:
                        kind, chunk = chunks.get(timeout=engine.HEARTBEAT_SECONDS)
                    except engine.queue.Empty:
                        yield from keepalive()
                        continue
                    if kind == "stopped":
                        user_stopped = True
                        return
                    if kind == "error":
                        info = chunk if isinstance(chunk, dict) else {}
                        event = {
                            "type": "error",
                            "message": info.get("message") or engine.GENERIC_ERROR,
                            "status": info.get("status") if isinstance(info.get("status"), int) else 502,
                            "code": info.get("code") or "upstream_error",
                            "retryable": info.get("retryable") if isinstance(info.get("retryable"), bool) else True,
                        }
                        if isinstance(info.get("retryAfterSeconds"), int) and info["retryAfterSeconds"] > 0:
                            event["retryAfterSeconds"] = info["retryAfterSeconds"]
                        yield engine.sse(event)
                        return
                    if kind == "fail":  # friendly, already-safe message (e.g. free model rate limit)
                        message, status = chunk
                        code = "rate_limited" if status == 429 else "upstream_error"
                        retryable = status in (429, 500, 502, 503, 504)
                        yield engine.sse({
                            "type": "error",
                            "message": message,
                            "status": status,
                            "code": code,
                            "retryable": retryable,
                        })
                        return
                    if kind == "done":
                        truncated = truncated or chunk is True
                        break
                    if kind == "event":
                        sent = sent or chunk.get("type") == "text"
                        if chunk.get("type") == "agent_selected":
                            auto_agent.append(chunk["agentId"])
                        if chunk.get("type") == "space_artifact_saved":
                            space_artifact_saved.append(True)
                        if chunk.get("type") == "sources" and isinstance(chunk.get("sources"), list) and chunk["sources"]:
                            emitted_sources = {
                                "sources": chunk["sources"],
                                "queries": chunk.get("queries") if isinstance(chunk.get("queries"), list) else [],
                                "citations": chunk.get("citations") if isinstance(chunk.get("citations"), list) else [],
                            }
                        if chunk.get("type") == "text" and isinstance(chunk.get("delta"), str):
                            reply_parts.append(chunk["delta"])
                        yield engine.sse(chunk)
                        continue
                    truncated = truncated or engine.finish_truncated(chunk)
                    thought = ""
                    if not agent and not use_free:
                        if reply_usage is not None:
                            reply_usage.update(engine.chunk_usage(chunk))
                        engine.merge_chat_grounding(plain_grounding, chunk)
                        thought = engine.chunk_thoughts(chunk) if engine.CHAT_THINKING_EVENTS != "0" else ""
                        if thought:
                            yield engine.sse({"type": "thinking", "delta": thought})
                    text = engine.chat_chunk_text(chunk, include_code) if not agent and not use_free else engine.chunk_text(chunk)
                    if text:
                        sent = True
                        reply_parts.append(text)
                        yield engine.sse({"type": "text", "delta": text})
                    elif not thought:
                        # Metadata-only chunks must not reset queue polling without emitting any bytes.
                        yield from keepalive()
                if not sent and not truncated:
                    yield engine.sse({
                        "type": "error",
                        "message": engine.GENERIC_ERROR,
                        "status": 502,
                        "code": "empty_reply",
                        "retryable": True,
                    })
                    return
                if plain_grounding["sources"]:
                    sources_event = {"type": "sources", "sources": plain_grounding["sources"]}
                    if plain_grounding["queries"]:
                        sources_event["queries"] = plain_grounding["queries"]
                    if plain_grounding["citations"]:
                        sources_event["citations"] = plain_grounding["citations"]
                    emitted_sources = {
                        "sources": plain_grounding["sources"],
                        "queries": plain_grounding["queries"],
                        "citations": plain_grounding["citations"],
                    }
                    yield engine.sse(sources_event)
                    footer = engine.sources_footer(plain_grounding["sources"])
                    reply_parts.append(footer)
                    yield engine.sse({"type": "text", "delta": footer})
                if truncated:
                    yield engine.sse({"type": "notice", "message": engine.CONTINUE_HINT,
                               "truncated": True, "hint": engine.CONTINUE_HINT})
                stream_done = True
                done_event = {"type": "done", **({"truncated": True} if truncated else {})}
                if reply_usage:
                    done_event.update(usage=reply_usage, model=chat_model.model_name)  # pyright: ignore[reportOptionalMemberAccess]
                yield engine.sse(done_event)
            finally:
                # On client disconnect (GeneratorExit at a yield) or normal end: stop enqueuing, close the iterator on its
                # owning worker, and tell the Agent loop to stop calling the model and tools (stopped.is_set).
                stopped.set()
                # Save reply in finally so both a client closing immediately on "done" (GeneratorExit)
                # and a mid-stream disconnect or failure after emitting text persist the assistant row.
                reply_text = "".join(reply_parts) if reply_parts else ""
                if save_reply is not None and reply_text.strip():
                    reply_status = "completed" if stream_done else "partial"
                    try:
                        save_reply(reply_text, status=reply_status, sources=emitted_sources)
                    except Exception:
                        app.logger.exception("post-stream save_reply failed")
                elif user_save_future is not None:
                    # Wait for the in-flight background user-turn save even on early error/disconnect
                    # so Cloud Run does not throttle CPU before it finishes and callers observe consistent state.
                    try:
                        user_save_future.result(timeout=USER_SAVE_SYNC_TIMEOUT)
                    except Exception:  # noqa: BLE001, S110 - fail open on background user-turn save
                        pass
                # After a completed stream, join so post-done work (notes.learn) still has CPU:
                # Cloud Run allocates CPU only during the request. Mid-stream disconnect skips
                # the wait and stops the worker immediately.
                if stream_done:
                    worker.join(timeout=15)
                elif user_stopped:
                    # The agent loop checks `stopped` about once a second: give it CPU to end its model call.
                    worker.join(timeout=5)

        return Response(stream_with_context(events()), headers=engine.SSE_HEADERS,
                        content_type="text/event-stream; charset=utf-8")

    @app.route("/api/title", methods=["POST"])
    def api_title():
        """Short chat title for the drawer: one cheap call (low thinking, small cap, JSON), owner-only."""
        import app as engine
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        import kill_switches
        paused = kill_switches.maintenance_message()
        if paused:
            return engine.no_store(jsonify({"error": paused, "maintenance": True}), 503)
        data = request.get_json(silent=True) or {}
        user = str(data.get("user", "")).strip()[:4000]
        reply = str(data.get("reply", "")).strip()[:4000]
        if not user:
            return jsonify({"error": "Message is empty"}), 400
        try:
            response = engine.get_model(engine.SYSTEM_PROMPT).generate_content(
                f"{engine.TITLE_PROMPT}\n\nUser: {user}\n\nAssistant: {reply}",
                generation_config={"max_output_tokens": engine.TITLE_TOKENS, "temperature": 0.2, "thinking_level": "low",
                                   "response_mime_type": "application/json",
                                   "response_schema": {"type": "OBJECT", "properties": {"title": {"type": "STRING"}}, "required": ["title"]}})
            title = engine.clean_title(json.loads(engine.chunk_text(response) or "{}").get("title"))
        except Exception:  # noqa: BLE001 - any provider failure is a generic 502
            app.logger.warning("title generation failed")
            return jsonify({"error": engine.GENERIC_ERROR}), 502
        if not title:
            return jsonify({"error": engine.GENERIC_ERROR}), 502
        return jsonify({"title": title})

    @app.route("/api/brief", methods=["POST"])
    def api_brief():
        """One short model call for Dua AI's daily Morning brief, owner-only with AGENT_DAILY_TOKEN_LIMIT."""
        import app as engine
        import kill_switches
        from dua_engine.chat import brief as brief_mod

        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        paused = kill_switches.maintenance_message()
        if paused:
            return engine.no_store(jsonify({"error": paused, "maintenance": True}), 503)
        if kill_switches.agent_disabled():
            return engine.no_store(jsonify({"error": kill_switches.AGENT_PAUSED, "paused": "agent"}), 503)
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return engine.no_store(jsonify({"error": "Invalid request."}), 400)
        summary = str(data.get("summary", "")).strip()
        if not summary:
            return engine.no_store(jsonify({"error": "Brief summary data is required."}), 400)
        if len(summary) > brief_mod.BRIEF_MAX_INPUT_CHARS:
            return engine.no_store(jsonify({"error": "Brief summary data is too long."}), 413)
        try:
            text = brief_mod.generate_brief(summary, getattr(g, "owner_id", None))
        except brief_mod.BriefTokenLimitError:
            return engine.no_store(jsonify({"error": "Daily agent token limit reached.", "code": "token_limit"}), 429)
        except Exception:  # noqa: BLE001 - provider failure is masked as a generic 502
            app.logger.warning("morning brief generation failed")
            return engine.no_store(jsonify({"error": engine.GENERIC_ERROR}), 502)
        if not text:
            return engine.no_store(jsonify({"error": engine.GENERIC_ERROR}), 502)
        return engine.no_store(jsonify({"text": text}), 200)

    @app.route("/api/page", methods=["POST"])
    def api_page():
        """One HTML page (or, with kind "slides", one slide deck) for an artifact, owner-only, with AGENT_DAILY_TOKEN_LIMIT. No retry."""
        import app as engine
        import kill_switches
        from dua_engine.chat import page as page_mod

        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        paused = kill_switches.maintenance_message()
        if paused:
            return engine.no_store(jsonify({"error": paused, "maintenance": True}), 503)
        if kill_switches.agent_disabled():
            return engine.no_store(jsonify({"error": kill_switches.AGENT_PAUSED, "paused": "agent"}), 503)
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            return engine.no_store(jsonify({"error": "Invalid request."}), 400)
        topic = str(data.get("topic", "")).strip()
        if not topic:
            return engine.no_store(jsonify({"error": "Page topic is required."}), 400)
        if len(topic) > page_mod.PAGE_MAX_INPUT_CHARS:
            return engine.no_store(jsonify({"error": "Page topic is too long."}), 413)
        kind = data.get("kind", "website")
        if kind not in page_mod.PAGE_KINDS:
            return engine.no_store(jsonify({"error": "Invalid request."}), 400)
        try:
            html = page_mod.generate_page(topic, getattr(g, "owner_id", None), kind)
        except page_mod.PageTokenLimitError:
            return engine.no_store(jsonify({"error": "Daily agent token limit reached.", "code": "token_limit"}), 429)
        except Exception:  # noqa: BLE001 - provider failure is one 502, never a second model call
            app.logger.warning("website page generation failed")
            return engine.no_store(jsonify({"error": engine.GENERIC_ERROR}), 502)
        if not html:
            return engine.no_store(jsonify({"error": engine.GENERIC_ERROR}), 502)
        return engine.no_store(jsonify({"html": html}), 200)
