"""Owner-only Dua AI routes: capabilities, workspaces, documents and approved actions.

Moved from app.py without behaviour changes. Handlers import ``app`` at request time and read every
app-level helper or setting as ``engine.NAME``, so monkeypatching ``app`` in tests still applies.
"""

import copy
import os

from flask import g, jsonify, request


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
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "ADK configuration is invalid or an optional adapter is missing."}), 503)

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
            return engine.no_store(jsonify({"error": "ADK document storage/embeddings are not configured."}), 503)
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

    @app.route("/api/agent/action", methods=["POST"])
    def agent_action():
        """Owner approves or rejects ONE pending Agent write action by id. Only the stored args are used."""
        import app as engine
        import kill_switches
        from dua_engine.agent import agent_safety
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        if kill_switches.agent_disabled() or kill_switches.maintenance_message():
            # Nothing is executed or consumed; the approval can be retried once Agent is back.
            return engine.no_store(jsonify({"error": kill_switches.maintenance_message() or kill_switches.AGENT_PAUSED}), 503)
        data = request.get_json(silent=True)
        action_id = data.get("id") if isinstance(data, dict) else None
        decision = data.get("decision") if isinstance(data, dict) else None
        if not isinstance(action_id, str) or not engine.APPROVAL_ID.fullmatch(action_id) or decision not in ("approve", "reject"):
            return engine.no_store(jsonify({"error": "Invalid request."}), 400)
        from dua_engine.agent import agent_store
        owner_id = getattr(g, "owner_id", None)
        store = agent_store.approvals()
        try:
            action = store.take(action_id, owner_id)
        except agent_safety.ApprovalError as error:
            return engine.no_store(jsonify({"error": error.message}), error.status)
        except Exception:  # noqa: BLE001
            return engine.no_store(jsonify({"error": "Approval storage is unavailable. No action was executed."}), 503)
        if decision == "reject":
            app.logger.info("agent action rejected: %s", action["tool"])
            return engine.no_store(jsonify({"status": "rejected", "tool": action["tool"],
                                     "text": f"You declined: {action['title']}. Nothing was changed."}))
        original_args = copy.deepcopy(action["args"])
        outcome_uncertain = False
        try:
            ok, text = agent_safety.execute(action, engine.approval_env(owner_id, getattr(g, "owner_token", "")))
        except Exception as error:  # noqa: BLE001
            app.logger.error("agent action failed (%s)", type(error).__name__)
            ok, outcome_uncertain = False, True
            text = ""
        app.logger.info("agent action approved: %s (%s)", action["tool"], "done" if ok else "failed")
        if ok:
            return engine.no_store(jsonify({"status": "done", "tool": action["tool"], "text": text}))
        retry_action = None
        try:
            retry_action = agent_safety.reissue_retry(store, action, owner_id, args=original_args)
        except Exception as error:  # noqa: BLE001
            app.logger.warning("agent action retry reissue skipped (%s)", type(error).__name__)
        if outcome_uncertain:
            if retry_action is not None:
                text = (f"{action['title']} failed and the outcome could not be confirmed. "
                        "Check the destination before approving the retry card.")
            else:
                text = (f"{action['title']} failed and the outcome could not be confirmed. "
                        "Check the destination before asking the agent again.")
        payload = {
            "status": "failed",
            "tool": action["tool"],
            "text": text,
            "retryable": retry_action is not None,
            "outcomeUncertain": outcome_uncertain,
        }
        if retry_action is not None:
            payload["retryApproval"] = agent_safety.event(retry_action)
        return engine.no_store(jsonify(payload))
