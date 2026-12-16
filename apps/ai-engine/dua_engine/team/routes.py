"""Team run route: POST /api/team/run (lead plans, up to 3 agents work, one merged answer).

Off by default: unless TEAM_RUN_ENABLED=1 the route answers 404 {"error": "Team run is off."} before anything
else. Owner only (app.owner_access_error, same as /api/chat). DUA_MAINTENANCE and DUA_DISABLE_AGENT pause it
(503), same as /api/brief. The work itself lives in dua_engine/team/team_run.py.
"""

import queue
import threading

from flask import Response, g, jsonify, request, stream_with_context

HEARTBEAT_SECONDS = 15


def register_team_routes(app):
    @app.route("/api/team/run", methods=["POST"])
    def api_team_run():
        import app as engine
        import kill_switches
        from dua_engine.team import team_run

        if not team_run.enabled():
            return engine.no_store(jsonify({"error": team_run.OFF_MESSAGE}), 404)
        # Owner only: Dua AI is locked to the owner; friends and invited members get 403.
        denied = engine.owner_access_error()
        if denied is not None:
            return denied
        paused = kill_switches.maintenance_message()
        if paused:
            return engine.no_store(jsonify({"error": paused, "maintenance": True}), 503)
        if kill_switches.agent_disabled():
            return engine.no_store(jsonify({"error": kill_switches.AGENT_PAUSED, "paused": "agent"}), 503)
        payload, error = team_run.parse_body(request.get_json(silent=True))
        if error is not None:
            return engine.no_store(jsonify({"error": error[0]}), error[1])
        assert payload is not None
        owner_id = getattr(g, "owner_id", None)
        stream = payload["stream"]

        limit = engine.daily_token_limit()
        if limit > 0 and owner_id and engine.tokens_used_today(owner_id) >= limit:
            # Same reply chat gives at the daily limit: TOKEN_LIMIT_MESSAGE as the answer, no model call.
            app.logger.info("team run daily token limit reached")
            usage = {"total_tokens": 0}
            if stream:
                body = engine.sse({"type": "text", "delta": engine.TOKEN_LIMIT_MESSAGE}) + engine.sse(
                    {"type": "done", "route": None, "usage": usage, "code": "token_limit"})
                return Response(body, headers=engine.SSE_HEADERS, content_type="text/event-stream; charset=utf-8")
            return engine.no_store(jsonify({"route": None, "plan": [], "answer": engine.TOKEN_LIMIT_MESSAGE,
                                            "usage": usage, "code": "token_limit"}), 200)

        from dua_engine.agent import agent_adk
        from dua_engine.agent.agent_observability import Trace
        try:
            adk = agent_adk.load_adk()
        except ImportError:
            app.logger.warning("team run: ADK is not installed")
            return engine.no_store(jsonify({"error": team_run.UNAVAILABLE_MESSAGE}), 503)
        # Same Vertex env the normal agent path sets, for both stream and non-stream team runs.
        engine.prepare_adk_env()
        trace = Trace(**engine.incoming_trace_context())
        log = app.logger.info

        if not stream:
            try:
                result = team_run.run_team(payload, owner_id, trace, adk, log=log)
            except Exception:  # noqa: BLE001 - TeamRunError or provider failure: one generic 502, no details
                app.logger.warning("team run failed")
                return engine.no_store(jsonify({"error": engine.GENERIC_ERROR}), 502)
            return engine.no_store(jsonify(result), 200)

        out = queue.Queue()
        stopped = threading.Event()

        def events():
            worker = team_run.start_stream_worker(payload, owner_id, trace, adk, out, stopped, log)
            finished = False
            try:
                while True:
                    try:
                        item = out.get(timeout=HEARTBEAT_SECONDS)
                    except queue.Empty:
                        yield ": heartbeat\n\n"
                        continue
                    if item is None:
                        finished = True
                        break
                    yield engine.sse(item)
            finally:
                # Client left: tell the worker to stop calling the model. Tokens already used are still added.
                stopped.set()
                if finished:
                    worker.join(timeout=15)

        return Response(stream_with_context(events()), headers=engine.SSE_HEADERS,
                        content_type="text/event-stream; charset=utf-8")
