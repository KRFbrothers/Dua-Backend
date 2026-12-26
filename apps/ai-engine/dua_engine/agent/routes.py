"""Owner-only Dua AI routes: capabilities, workspaces, documents and approved actions.

Moved from app.py without behaviour changes. Handlers import ``app`` at request time and read every
app-level helper or setting as ``engine.NAME``, so monkeypatching ``app`` in tests still applies.
"""

import asyncio
import copy
import os
import uuid

from flask import Response, g, jsonify, request, stream_with_context


def _valid_run_id(value):
    if not isinstance(value, str) or not value:
        return False
    try:
        uuid.UUID(value)
        return True
    except ValueError:
        return False


def _prepare_approval_resume(engine, owner_id, owner_token, run_id, action, decision, ok, action_text, feedback, logger):
    """Acquire the run lease, append the redacted/fenced outcome to the ADK session, and build resume args."""
    from dua_engine.agent import agent_adk, agent_safety, agent_store

    try:
        lease = agent_store.acquire(owner_id, run_id, seconds=agent_adk.TOTAL_SECONDS + 600)
    except agent_store.TaskBusy:
        logger.info("agent action resume skipped: task busy")
        return None
    except Exception as error:  # noqa: BLE001
        logger.warning("agent action lease failed (%s)", type(error).__name__)
        return None

    try:
        saved = asyncio.run(agent_store.get_task(owner_id, run_id))
        if saved is None or saved.state.get("dua_schema") != 1 or not saved.state.get("dua_request"):
            agent_store.release(owner_id, run_id, lease)
            return None
        if saved.state.get("dua_answer") and not saved.state.get("dua_awaiting_approval"):
            agent_store.release(owner_id, run_id, lease)
            return None
        outcome_message = agent_safety.format_approval_outcome(action, decision, ok, action_text, feedback=feedback)
        stored_req = dict(saved.state["dua_request"])
        prior_messages = list(stored_req.get("messages") or [])
        updated_messages = (prior_messages + [{"role": "user", "text": outcome_message}])[-24:]
        stored_req["messages"] = updated_messages
        updated_session = asyncio.run(agent_store.append_approval_outcome(
            owner_id, run_id, outcome_message,
            state_delta={"dua_awaiting_approval": False, "dua_answer": None, "dua_request": stored_req},
        ))
        if updated_session is None:
            agent_store.release(owner_id, run_id, lease)
            return None
        system = engine.system_text(stored_req, engine.custom_skills_for(stored_req, owner_token))
        conversation_id = stored_req.get("conversation_id") or stored_req.get("conversationId")
        allowed_tools = stored_req.get("allowedTools")
        owner_ctx = {
            "id": owner_id,
            "token": owner_token,
            "conversation_id": conversation_id,
            "memory": stored_req.get("memory") if isinstance(stored_req.get("memory"), str) else "",
            "allowed_tools": list(allowed_tools) if isinstance(allowed_tools, list) else None,
            "agent_mode": "agentic",
            "context_actions": [],
            "reply_language": None,
            "thinking_level": None,
            "suggest_agents": [],
            "auto_agent": False,
            "previous_agent": None,
            "resume_agent": stored_req.get("autoAgentId"),
            "reply_suggestions": False,
            "canvas_links": False,
            "answered_by": False,
            "reply_charts": False,
            "channel": None,
            "channel_rule_events": False,
            "requested_skills": [],
            "adk_run_id": run_id,
            "adk_resume": True,
            "adk_approval_message": outcome_message,
            "adk_lease_held": True,
            "trace_context": engine.incoming_trace_context(),
            "adk_request": stored_req,
        }
        return lease, updated_messages, system, owner_ctx
    except Exception as error:  # noqa: BLE001
        logger.warning("agent action resume setup failed (%s)", type(error).__name__)
        try:
            agent_store.release(owner_id, run_id, lease)
        except Exception:  # noqa: BLE001, S110 - best-effort lease cleanup
            pass
        return None


def _stream_action_resume(engine, action_event, owner_id, run_id, resume_state, logger):
    """Stream the approval outcome event followed by the resumed ADK agent SSE stream."""
    from dua_engine.agent import agent_store

    def events():
        yield engine.sse(action_event)
        if resume_state is None:
            yield engine.sse({"type": "done"})
            return
        lease, updated_messages, system, owner_ctx = resume_state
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

        def worker_fn():
            try:
                engine.agent_producer(updated_messages, [], system, owner_ctx, cancelled=stopped.is_set)(enqueue)
            except Exception as error:  # noqa: BLE001
                logger.warning("agent action stream resume failed (%s)", type(error).__name__)
                enqueue("error")
            finally:
                try:
                    agent_store.release(owner_id, run_id, lease)
                except Exception:  # noqa: BLE001, S110 - best-effort lease cleanup
                    pass

        worker = engine.threading.Thread(target=worker_fn, name="dua-action-resume", daemon=True)
        worker.start()
        stream_done = False
        try:
            while True:
                try:
                    kind, chunk = chunks.get(timeout=engine.HEARTBEAT_SECONDS)
                except engine.queue.Empty:
                    yield ": heartbeat\n\n"
                    yield engine.sse(engine.progress_event("wait", "Still working\u2026"))
                    continue
                if kind == "error":
                    yield engine.sse({"type": "error", "message": engine.GENERIC_ERROR, "status": 502})
                    return
                if kind == "fail":
                    message, status = chunk
                    yield engine.sse({"type": "error", "message": message, "status": status})
                    return
                if kind == "done":
                    break
                if kind == "event":
                    yield engine.sse(chunk)
                    continue
                text = engine.chunk_text(chunk)
                if text:
                    yield engine.sse({"type": "text", "delta": text})
            stream_done = True
            yield engine.sse({"type": "done"})
        finally:
            stopped.set()
            if stream_done:
                worker.join(timeout=15)

    return Response(stream_with_context(events()), headers=engine.SSE_HEADERS,
                    content_type="text/event-stream; charset=utf-8")

from dua_engine.core.error_catalog import ENGINE_ERRORS, log_config_error


def register_agent_routes(app):
    @app.route("/api/agent/capabilities", methods=["GET"])
    def agent_capabilities():
        import app as engine
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        import kill_switches
        from dua_engine.agent import agent_adk, agent_documents, agent_models, agent_store, agent_toolkit
        from dua_engine.automation import agent_automation
        from dua_engine.coding import coding_checkpoints, coding_terminal
        try:
            agent_available = not kill_switches.agent_disabled() and kill_switches.maintenance_message() is None
            routes = agent_models.routes()
            agent_models.check_adapters()
            custom_tools = agent_toolkit.configured()
            token = os.environ.get("GITHUB_TOKEN", "").strip()
            github = None
            if token:
                try:
                    from dua_engine.coding import coding_agent
                    github = coding_agent.GitHubClient(token, coding_agent.repo_name())
                except Exception:  # noqa: BLE001
                    github = None
            from dua_engine.agent import agent_tools
            documents_enabled = agent_documents.enabled()
            available_tools = agent_tools.declarations(
                github is not None, github is not None and github.issues_enabled(), documents_enabled)
            names = {item["name"] for item in available_tools}
            if agent_adk.enabled() and agent_available:
                names.update(custom_tools.tools)
            import imagine
            if not imagine.enabled() or not g.owner_id or not getattr(g, "owner_token", ""):
                names.discard("generate_image")
            if not agent_available:
                names.clear()
            from dua_engine.coding import coding_agent, pr_flow
            catalog = {item["name"] for item in agent_tools.BASE_TOOLS + agent_automation.TOOLS +
                       agent_tools.ISSUE_TOOLS + coding_agent.TOOLS}
            catalog.add("search_documents")
            from dua_engine.agent import computer_files
            catalog.update(computer_files.NAMES)
            if pr_flow.enabled():
                catalog.add("check_pr_ci")
            if agent_adk.enabled():
                catalog.update(custom_tools.tools)
            return engine.no_store(jsonify({"adkEnabled": agent_adk.enabled() and agent_available, "storage": agent_store.status(),
                "embeddingConfigured": agent_documents.enabled(), "providerRoutes": routes,
                "customTools": sorted(custom_tools.tools), "tools": sorted(names),
                "toolCatalog": [{"id": name, "available": name in names,
                                 "reason": None if name in names else "Required service or provider is not configured."}
                                for name in sorted(catalog)], "answerStreaming": True,
                "codingExecution": coding_terminal.status(),
                "codingCheckpoints": {"configured": coding_checkpoints.enabled(), "liveVerified": False},
                "deviceAutomation": agent_automation.status(),
                "liveProvidersVerified": False, "build": os.environ.get("DUA_BUILD_SHA","unknown")}))
        except Exception as error:  # noqa: BLE001
            log_config_error(
                "AGENT_CAPABILITIES_UNAVAILABLE",
                detail=type(error).__name__,
                logger=app.logger,
            )
            return engine.no_store(jsonify({"error": ENGINE_ERRORS.AGENT_CAPABILITIES_UNAVAILABLE}), 503)

    @app.route("/api/agent/connectors", methods=["GET"])
    def agent_connectors():
        """Names of the external MCP servers the operator configured (ADK_MCP_SERVERS), never URLs, headers or env."""
        import app as engine
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        from dua_engine.agent import agent_mcp
        try:
            servers = agent_mcp.parse_servers(os.environ.get("ADK_MCP_SERVERS", ""))
        except Exception:  # noqa: BLE001
            servers = {}
        return engine.no_store(jsonify({"connectors": [
            {"name": name, "kind": server.get("kind", "research"), "write": bool(server.get("write"))}
            for name, server in sorted(servers.items())]}))

    @app.route("/api/agent/workspaces", methods=["GET"])
    def agent_workspaces_api():
        import app as engine
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        from dua_engine.coding import coding_agent, coding_checkpoints
        if not coding_checkpoints.enabled():
            return engine.no_store(jsonify({"code": "not_configured", "error": "Workspace checkpoints are not configured."}), 503)
        try:
            return engine.no_store(jsonify(coding_checkpoints.list_owned(g.owner_id, coding_agent.repo_name())))
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "Workspace checkpoints are unavailable."}), 503)

    @app.route("/api/agent/documents", methods=["GET", "POST", "DELETE"])
    def agent_documents_api():
        import app as engine
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        import kill_switches
        if request.method != "GET":
            paused = kill_switches.maintenance_message()
            if paused:
                return engine.no_store(jsonify({"error": paused, "maintenance": True}), 503)
            if kill_switches.agent_disabled():
                return engine.no_store(jsonify({"error": kill_switches.AGENT_PAUSED, "paused": "agent"}), 503)
        from dua_engine.agent import agent_documents
        if not agent_documents.enabled():
            log_config_error(
                "AGENT_DOCUMENTS_UNCONFIGURED",
                env_vars=("ADK_SESSION_DB_URL",),
                logger=app.logger,
            )
            return engine.no_store(jsonify({"error": ENGINE_ERRORS.AGENT_DOCUMENTS_UNAVAILABLE}), 503)
        try:
            store = agent_documents.Documents(g.owner_id, agent_documents.VertexEmbeddings(engine.get_adc_client()))
            if request.method == "GET":
                project_id = request.args.get("project_id")
                if project_id is None:
                    project_id = request.args.get("projectId")
                file_path = request.args.get("file_path")
                if file_path is None:
                    file_path = request.args.get("filePath")
                docs = store.list() if project_id is None and file_path is None else store.list(project_id=project_id, file_path=file_path)
                return engine.no_store(jsonify({"documents": docs}))
            data = request.get_json(silent=True)
            if not isinstance(data, dict):
                raise TypeError("Invalid document request")
            project_id = data.get("project_id")
            if project_id is None:
                project_id = data.get("projectId")
            file_path = data.get("file_path")
            if file_path is None:
                file_path = data.get("filePath")
            if request.method == "DELETE":
                return engine.no_store(jsonify(store.delete(data.get("id"), project_id=project_id, file_path=file_path)))
            if "query" in data:
                include_unscoped = data.get("include_unscoped")
                if include_unscoped is None:
                    include_unscoped = data.get("includeUnscoped", False)
                if not isinstance(include_unscoped, bool):
                    raise ValueError("Invalid include_unscoped flag")
                return engine.no_store(jsonify({"matches": store.search(
                    data["query"], project_id=project_id, include_unscoped=include_unscoped)}))
            return engine.no_store(jsonify(store.add(
                data.get("name"), data.get("text"), data.get("id"),
                project_id=project_id, file_path=file_path)))
        except (ValueError, TypeError):
            return engine.no_store(jsonify({"error": "Invalid document ID, text, name, project_id, file_path or query."}), 400)
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "Document storage or embeddings are unavailable."}), 503)

    @app.route("/api/agent/actions", methods=["GET"])
    def agent_actions():
        """List unexpired pending Agent write actions for the authenticated owner without claiming them."""
        import app as engine
        from dua_engine.agent import agent_safety, agent_store

        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        try:
            items = agent_store.approvals().list(getattr(g, "owner_id", None))
        except agent_safety.ApprovalError as error:
            return engine.no_store(jsonify({"error": error.message}), error.status)
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "Approval storage is unavailable."}), 503)
        return engine.no_store(jsonify({"actions": [agent_safety.summary(item) for item in items]}))

    @app.route("/api/agent/action", methods=["POST"])
    def agent_action():
        """Owner approves or rejects ONE pending Agent write action by id. Only the stored args are used."""
        import app as engine
        import kill_switches
        from dua_engine.agent import agent_adk, agent_safety, agent_store

        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        if kill_switches.agent_disabled() or kill_switches.maintenance_message():
            # Nothing is executed or consumed; the approval can be retried once Agent is back.
            return engine.no_store(jsonify({"error": kill_switches.maintenance_message() or kill_switches.AGENT_PAUSED}), 503)
        data = request.get_json(silent=True)
        action_id = data.get("id") if isinstance(data, dict) else None
        decision = data.get("decision") if isinstance(data, dict) else None
        feedback = data.get("feedback") if isinstance(data, dict) else None
        resume_flag = data.get("resume") if isinstance(data, dict) else None
        if (not isinstance(action_id, str) or not engine.APPROVAL_ID.fullmatch(action_id)
                or decision not in ("approve", "reject")
                or (feedback is not None and (not isinstance(feedback, str) or len(feedback) > agent_safety.MAX_FEEDBACK_CHARS))
                or (resume_flag is not None and not isinstance(resume_flag, bool))):
            return engine.no_store(jsonify({"error": "Invalid request."}), 400)
        clean_feedback = feedback.strip() if decision == "reject" and isinstance(feedback, str) else ""
        owner_id = getattr(g, "owner_id", None)
        owner_token = getattr(g, "owner_token", "")
        store = agent_store.approvals()
        try:
            action = store.take(action_id, owner_id)
        except agent_safety.ApprovalError as error:
            return engine.no_store(jsonify({"error": error.message}), error.status)
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "Approval storage is unavailable. No action was executed."}), 503)
        outcome_uncertain = False
        retry_action = None
        if decision == "reject":
            ok = False
            action_status = "rejected"
            action_text = f"You declined: {action['title']}. Nothing was changed."
            app.logger.info("agent action rejected: %s (feedback=%s)", action["tool"], bool(clean_feedback))
        else:
            original_args = copy.deepcopy(action["args"])
            try:
                ok, action_text = agent_safety.execute(action, engine.approval_env(owner_id, owner_token))
            except Exception as error:  # noqa: BLE001
                app.logger.error("agent action failed (%s)", type(error).__name__)
                ok, outcome_uncertain = False, True
                action_text = ""
            action_status = "done" if ok else "failed"
            app.logger.info("agent action approved: %s (%s)", action["tool"], action_status)
            if not ok:
                try:
                    retry_action = agent_safety.reissue_retry(store, action, owner_id, args=original_args)
                except Exception as error:  # noqa: BLE001
                    app.logger.warning("agent action retry reissue skipped (%s)", type(error).__name__)
                if outcome_uncertain:
                    if retry_action is not None:
                        action_text = (f"{action['title']} failed and the outcome could not be confirmed. "
                                       "Check the destination before approving the retry card.")
                    else:
                        action_text = (f"{action['title']} failed and the outcome could not be confirmed. "
                                       "Check the destination before asking the agent again.")

        run_id = action.get("run_id") if _valid_run_id(action.get("run_id")) else None
        should_resume = bool(
            run_id and (resume_flag is not False) and owner_id
            and agent_store.database_url() and agent_adk.enabled()
        )
        wants_sse = "text/event-stream" in (request.headers.get("Accept") or "").lower()
        resume_state = (
            _prepare_approval_resume(
                engine, owner_id, owner_token, run_id, action, decision, ok, action_text, clean_feedback, app.logger
            )
            if should_resume else None
        )
        if wants_sse:
            action_event = {"type": "action", "status": action_status, "tool": action["tool"], "text": action_text}
            if run_id:
                action_event["runId"] = run_id
            if action_status == "failed":
                action_event["retryable"] = retry_action is not None
                action_event["outcomeUncertain"] = outcome_uncertain
                if retry_action is not None:
                    action_event["retryApproval"] = agent_safety.event(retry_action)
            return _stream_action_resume(engine, action_event, owner_id, run_id, resume_state, app.logger)

        payload = {"status": action_status, "tool": action["tool"], "text": action_text}
        if action_status == "failed":
            payload["retryable"] = retry_action is not None
            payload["outcomeUncertain"] = outcome_uncertain
            if retry_action is not None:
                payload["retryApproval"] = agent_safety.event(retry_action)
        if run_id:
            payload["runId"] = run_id
        if resume_state is not None:
            lease, updated_messages, system, owner_ctx = resume_state
            text_parts = []
            pending_actions = []

            def collect(kind, chunk=None):
                if kind == "event" and isinstance(chunk, dict):
                    if chunk.get("type") == "text" and isinstance(chunk.get("delta"), str):
                        text_parts.append(chunk["delta"])
                    elif chunk.get("type") == "approval":
                        pending_actions.append(chunk)
                elif kind == "chunk":
                    text = engine.chunk_text(chunk)
                    if text:
                        text_parts.append(text)
                return True

            try:
                engine.agent_producer(updated_messages, [], system, owner_ctx)(collect)
            except Exception as error:  # noqa: BLE001
                app.logger.warning("agent action resume failed (%s)", type(error).__name__)
            finally:
                try:
                    agent_store.release(owner_id, run_id, lease)
                except Exception:  # noqa: BLE001, S110 - best-effort lease cleanup
                    pass
            resumed_text = "".join(text_parts)
            if resumed_text:
                payload["resumedText"] = resumed_text
            if pending_actions:
                payload["pendingActions"] = pending_actions
        return engine.no_store(jsonify(payload))
