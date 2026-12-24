"""POST /api/team/run: a lead plans, up to 3 team agents work, one merged answer. Off by default.

Fake ADK (adk_fakes style, no SDK needed) records every model call. One real-SDK test runs in CI's
production-dependency leg with a scripted offline model.
"""
import json
import os
import sys
import threading
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import app as engine
from dua_engine.agent import agent_adk
from dua_engine.team import team_run

AGENTS = [
    {"id": "research", "name": "Research", "systemPrompt": "You are Research. Find facts."},
    {"id": "writer", "name": "Writer", "systemPrompt": "You are Writer. Write clearly."},
    {"id": "coder", "name": "Coder", "systemPrompt": "You are Coder. Write code."},
]
TEAM_PLAN = {"route": "team", "subtasks": [
    {"agent_id": "research", "task": "find the prices"},
    {"agent_id": "writer", "task": "write the intro"},
    {"agent_id": "coder", "task": "write the script"},
]}
TOKENS_PER_CALL = 100


def fake_adk(lead_text, merge_text="MERGED ANSWER", fail=()):
    """Every LlmAgent run is one recorded model call that reports TOKENS_PER_CALL tokens."""
    calls, lock = [], threading.Lock()

    class Runner:
        def __init__(self, agent, app_name):
            self.agent = agent
            self.session_service = SimpleNamespace(create_session=self.create_session)

        async def create_session(self, **kwargs):
            return SimpleNamespace(id="s", events=[])

        async def close(self):
            pass

        async def run_async(self, user_id, session_id, new_message, run_config):
            agent = self.agent
            with lock:
                calls.append({"name": agent.name, "model": agent.model, "message": new_message["parts"][0]["text"],
                              "instruction": agent.instruction(None), "include_contents": agent.include_contents,
                              "config": agent.generate_content_config, "max_calls": run_config["max_llm_calls"]})
            if agent.name in fail:
                raise RuntimeError("provider down")
            if agent.name == "team_lead":
                text = lead_text
            elif agent.name == "team_merger":
                text = merge_text
            else:
                text = "DONE " + agent.name
            yield SimpleNamespace(
                id=uuid.uuid4().hex, author=agent.name, partial=False, model_version="fake",
                content=SimpleNamespace(role="model", parts=[SimpleNamespace(text=text)]),
                usage_metadata=SimpleNamespace(prompt_token_count=60, candidates_token_count=40,
                                               total_token_count=TOKENS_PER_CALL))

    adk = SimpleNamespace(LlmAgent=lambda **kw: SimpleNamespace(**kw), RunConfig=lambda **k: k, InMemoryRunner=Runner,
                          types=SimpleNamespace(Content=lambda **k: k, Part=lambda **k: k))
    return adk, calls


@pytest.fixture
def client(monkeypatch):
    for name in ("TEAM_RUN_MAX_TOKENS", "AGENT_DAILY_TOKEN_LIMIT", "ADK_SESSION_DB_URL", "ADK_MODELS_JSON",
                 "GEMINI_AUTH", "DUA_MAINTENANCE", "DUA_DISABLE_AGENT", "ADK_LITE_MODEL"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("TEAM_RUN_ENABLED", "1")
    monkeypatch.setenv("DUA_ALLOWED_EMAIL", "owner@example.com")
    monkeypatch.setenv("DUA_REQUIRE_LOGIN", "0")
    monkeypatch.setenv("ADK_GEMINI_RETRY", "0")  # plain model names, no SDK objects
    monkeypatch.setenv("ADK_FLASH_MODEL", "gemini-flash-tier")
    monkeypatch.setenv("ADK_PRO_MODEL", "gemini-pro-tier")
    monkeypatch.setattr(engine, "_TOKEN_USAGE", {})
    monkeypatch.setattr(engine, "verify_owner", lambda _auth="": "owner-1")
    monkeypatch.setattr(engine, "adk_config",
                        lambda name, tokens, json_out=False, thinking_level=None: {"model": name, "tokens": tokens,
                                                                                  "json": json_out})
    return engine.app.test_client()


def use(monkeypatch, lead_text, **kw):
    adk, calls = fake_adk(lead_text, **kw)
    monkeypatch.setattr(agent_adk, "load_adk", lambda: adk)
    return calls


def body(**overrides):
    data = {"message": "Plan my product launch", "agents": AGENTS, "stream": False}
    data.update(overrides)
    return data


def sse_events(response):
    events = []
    for block in response.get_data(as_text=True).split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    return events


def test_off_switch_gives_404_before_anything_else(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))

    def deny(_auth=""):
        raise engine.OwnerAuthError("Dua AI is only for the owner account.", 403)

    monkeypatch.setattr(engine, "verify_owner", deny)
    for value in (None, "0", "true", "yes"):
        if value is None:
            monkeypatch.delenv("TEAM_RUN_ENABLED", raising=False)
        else:
            monkeypatch.setenv("TEAM_RUN_ENABLED", value)
        response = client.post("/api/team/run", json=body())
        assert response.status_code == 404
        assert response.get_json() == {"error": "Team run is off."}
        assert response.headers["Cache-Control"] == "no-store"
    assert calls == []


def test_non_owner_gets_403_and_no_model_call(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))

    def deny(_auth=""):
        raise engine.OwnerAuthError("Dua AI is only for the owner account.", 403)

    monkeypatch.setattr(engine, "verify_owner", deny)
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 403
    assert calls == []


def test_kill_switches_pause_team_run(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.setenv("DUA_DISABLE_AGENT", "1")
    assert client.post("/api/team/run", json=body()).status_code == 503
    monkeypatch.delenv("DUA_DISABLE_AGENT")
    monkeypatch.setenv("DUA_MAINTENANCE", "1")
    assert client.post("/api/team/run", json=body()).status_code == 503
    assert calls == []


def test_four_agents_gives_400(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    four = AGENTS + [{"id": "extra", "name": "Extra", "systemPrompt": "x"}]
    response = client.post("/api/team/run", json=body(agents=four))
    assert response.status_code == 400
    assert response.get_json() == {"error": "Pick 1 to 3 agents."}
    assert calls == []


@pytest.mark.parametrize(("payload", "status"), [
    ([], 400),
    ({"agents": AGENTS}, 400),
    ({"message": "   ", "agents": AGENTS}, 400),
    ({"message": "x" * 4001, "agents": AGENTS}, 413),
    ({"message": "hi", "agents": []}, 400),
    ({"message": "hi", "agents": [{"name": "No id", "systemPrompt": "x"}]}, 400),
    ({"message": "hi", "agents": [{"id": "a"}, {"id": "a"}]}, 400),
    ({"message": "hi", "agents": [{"id": "a", "systemPrompt": 5}]}, 400),
    ({"message": "hi", "agents": AGENTS, "history": "nope"}, 400),
    ({"message": "hi", "agents": AGENTS, "history": [{"role": "system", "text": "x"}]}, 400),
    ({"message": "hi", "agents": AGENTS, "stream": "yes"}, 400),
])
def test_bad_bodies_are_rejected_without_model_calls(client, monkeypatch, payload, status):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    response = client.post("/api/team/run", json=payload)
    assert response.status_code == status
    assert "error" in response.get_json()
    assert calls == []


def test_single_route_makes_two_calls_max(client, monkeypatch):
    calls = use(monkeypatch, json.dumps({"route": "single", "agent_id": "writer"}))
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 200
    data = response.get_json()
    assert [c["name"] for c in calls] == ["team_lead", "team_agent_1"]
    assert len(calls) <= 2
    assert data["route"] == "single"
    assert data["plan"] == [{"agent_id": "writer", "agent_name": "Writer", "task": "Plan my product launch"}]
    assert data["answer"] == "DONE team_agent_1"
    assert data["usage"] == {"total_tokens": 2 * TOKENS_PER_CALL}
    agent_call = calls[1]
    assert agent_call["instruction"].startswith("You are Writer. Write clearly.")
    assert agent_call["message"] == "Plan my product launch"
    assert all(c["include_contents"] == "none" for c in calls)


def test_bad_lead_json_falls_back_to_first_agent(client, monkeypatch):
    for lead in ("not json at all", json.dumps({"route": "single", "agent_id": "ghost"}),
                 json.dumps({"route": "team", "subtasks": [{"agent_id": "ghost", "task": "x"}]})):
        calls = use(monkeypatch, lead)
        data = client.post("/api/team/run", json=body()).get_json()
        assert data["route"] == "single"
        assert data["plan"][0]["agent_id"] == "research"
        assert [c["name"] for c in calls] == ["team_lead", "team_agent_1"]


def test_parse_team_plan_is_strict():
    agents = [{"id": a["id"]} for a in AGENTS]
    fenced = "Plan:\n```json\n" + json.dumps(TEAM_PLAN) + "\n```"
    assert team_run.parse_team_plan(fenced, agents) == TEAM_PLAN
    dup = {"route": "team", "subtasks": [{"agent_id": "research", "task": "a"}, {"agent_id": "research", "task": "b"},
                                         {"agent_id": "writer", "task": "  "}]}
    assert team_run.parse_team_plan(json.dumps(dup), agents) == {"route": "single", "agent_id": "research"}
    assert team_run.parse_team_plan("[1, 2]", agents) == {"route": "single", "agent_id": "research"}
    assert team_run.parse_team_plan(json.dumps({"route": "other"}), agents)["route"] == "single"


def test_team_route_makes_lead_three_helpers_and_one_merger(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    history = [{"role": "user", "text": f"old turn {i}"} for i in range(8)]
    response = client.post("/api/team/run", json=body(history=history))
    assert response.status_code == 200
    data = response.get_json()
    names = [c["name"] for c in calls]
    assert names[0] == "team_lead" and names[-1] == "team_merger"
    assert sorted(names[1:4]) == ["team_agent_1", "team_agent_2", "team_agent_3"]
    assert len(calls) == 5
    assert data["route"] == "team"
    assert data["plan"] == [
        {"agent_id": "research", "agent_name": "Research", "task": "find the prices"},
        {"agent_id": "writer", "agent_name": "Writer", "task": "write the intro"},
        {"agent_id": "coder", "agent_name": "Coder", "task": "write the script"},
    ]
    assert data["answer"] == "MERGED ANSWER"
    assert data["usage"] == {"total_tokens": 5 * TOKENS_PER_CALL}
    by_name = {c["name"]: c for c in calls}
    # Each helper gets ONLY its own subtask plus its systemPrompt: no full message, no history.
    for index, (agent, task) in enumerate(zip(AGENTS, ["find the prices", "write the intro", "write the script"]),
                                         start=1):
        helper = by_name[f"team_agent_{index}"]
        assert helper["message"] == task
        assert helper["instruction"].startswith(agent["systemPrompt"])
        assert "old turn" not in helper["message"] + helper["instruction"]
        assert "Plan my product launch" not in helper["message"] + helper["instruction"]
    # History reaches the lead only, trimmed to the last 6 turns.
    lead = by_name["team_lead"]
    assert "old turn 7" in lead["message"] and "old turn 2" in lead["message"]
    assert "old turn 1" not in lead["message"]
    assert lead["config"]["json"] is True
    # Lead and helpers on the Flash tier, merger on the merger tier.
    assert {c["model"] for c in calls if c["name"] != "team_merger"} == {"gemini-flash-tier"}
    assert by_name["team_merger"]["model"] == "gemini-pro-tier"
    assert "Who did what" in by_name["team_merger"]["instruction"]
    assert "Research" in by_name["team_merger"]["instruction"]
    assert all(c["include_contents"] == "none" and c["max_calls"] == 1 for c in calls)


def test_team_helpers_run_in_parallel(client, monkeypatch):
    adk, calls = fake_adk(json.dumps(TEAM_PLAN))
    barrier = threading.Barrier(3, timeout=5)
    original = adk.InMemoryRunner

    class Waiting(original):
        async def run_async(self, user_id, session_id, new_message, run_config):
            if self.agent.name.startswith("team_agent_"):
                barrier.wait()  # only passes when all three helpers are running at the same time
            async for event in super().run_async(user_id, session_id, new_message, run_config):
                yield event

    adk.InMemoryRunner = Waiting
    monkeypatch.setattr(agent_adk, "load_adk", lambda: adk)
    data = client.post("/api/team/run", json=body()).get_json()
    assert data["answer"] == "MERGED ANSWER"
    assert len(calls) == 5


def test_daily_limit_reached_makes_zero_model_calls(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "500")
    engine.add_tokens("owner-1", 500)
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 200
    data = response.get_json()
    assert data["answer"] == engine.TOKEN_LIMIT_MESSAGE
    assert data["usage"] == {"total_tokens": 0}
    streamed = client.post("/api/team/run", json=body(stream=True))
    events = sse_events(streamed)
    assert events[0] == {"type": "text", "delta": engine.TOKEN_LIMIT_MESSAGE}
    assert events[-1]["type"] == "done"
    assert calls == []
    assert engine.tokens_used_today("owner-1") == 500


def test_tokens_are_added_after_a_run(client, monkeypatch):
    use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "100000")
    assert engine.tokens_used_today("owner-1") == 0
    client.post("/api/team/run", json=body())
    assert engine.tokens_used_today("owner-1") == 5 * TOKENS_PER_CALL  # lead + 3 helpers + merger
    use(monkeypatch, json.dumps({"route": "single", "agent_id": "coder"}))
    client.post("/api/team/run", json=body())
    assert engine.tokens_used_today("owner-1") == 7 * TOKENS_PER_CALL


def test_run_token_cap_stops_new_calls_and_merges_what_exists(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.setenv("TEAM_RUN_MAX_TOKENS", str(4 * TOKENS_PER_CALL))
    data = client.post("/api/team/run", json=body()).get_json()
    assert "team_merger" not in [c["name"] for c in calls]  # cap reached after the helpers: no merger call
    assert len(calls) == 4
    assert data["answer"].startswith(team_run.CAP_NOTE)
    assert "DONE team_agent_1" in data["answer"] and "Who did what" in data["answer"]
    assert data["usage"] == {"total_tokens": 4 * TOKENS_PER_CALL}

    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.setenv("TEAM_RUN_MAX_TOKENS", str(TOKENS_PER_CALL))
    data = client.post("/api/team/run", json=body()).get_json()
    assert [c["name"] for c in calls] == ["team_lead"]  # cap reached by the lead: no helper starts
    assert data["answer"].startswith(team_run.CAP_NOTE)
    assert "skipped" in data["answer"]


def test_max_run_tokens_default(monkeypatch):
    monkeypatch.delenv("TEAM_RUN_MAX_TOKENS", raising=False)
    assert team_run.max_run_tokens() == 20000
    for bad in ("0", "-5", "abc"):
        monkeypatch.setenv("TEAM_RUN_MAX_TOKENS", bad)
        assert team_run.max_run_tokens() == 20000
    monkeypatch.setenv("TEAM_RUN_MAX_TOKENS", "5000")
    assert team_run.max_run_tokens() == 5000


def test_failed_helper_is_reported_and_merger_still_runs(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN), fail=("team_agent_2",))
    data = client.post("/api/team/run", json=body()).get_json()
    merger = next(c for c in calls if c["name"] == "team_merger")
    assert "This agent's part failed" in merger["instruction"]
    assert data["answer"] == "MERGED ANSWER"


def test_single_agent_failure_is_a_generic_502(client, monkeypatch):
    use(monkeypatch, json.dumps({"route": "single", "agent_id": "writer"}), fail=("team_agent_1",))
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 502
    assert response.get_json() == {"error": engine.GENERIC_ERROR}


def test_stream_sends_plan_agent_done_text_done(client, monkeypatch):
    use(monkeypatch, json.dumps(TEAM_PLAN))
    response = client.post("/api/team/run", json=body(stream=True))
    assert response.status_code == 200
    assert response.content_type.startswith("text/event-stream")
    events = sse_events(response)
    types = [e["type"] for e in events]
    assert types[0] == "plan" and types[-1] == "done"
    assert events[0]["route"] == "team" and len(events[0]["plan"]) == 3
    assert sorted(e["agent_id"] for e in events if e["type"] == "agent_done") == ["coder", "research", "writer"]
    assert types.index("text") > max(i for i, t in enumerate(types) if t == "agent_done")
    assert "".join(e["delta"] for e in events if e["type"] == "text") == "MERGED ANSWER"
    assert events[-1]["usage"] == {"total_tokens": 5 * TOKENS_PER_CALL}


def test_real_adk_team_run_offline(client, monkeypatch):
    pytest.importorskip("google.adk")
    from google.adk.models import BaseLlm, LlmResponse
    from google.genai import types

    seen = []

    class Scripted(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            system = str(llm_request.config.system_instruction or "")
            user = " ".join(p.text or "" for c in llm_request.contents for p in (c.parts or []))
            seen.append((system, user))
            if "lead of the owner's agent team" in system:
                text = json.dumps(TEAM_PLAN)
            elif "Helper results" in system:
                text = "FINAL\nWho did what:\n- Research: prices"
            else:
                text = "part done"
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]),
                              usage_metadata=types.GenerateContentResponseUsageMetadata(
                                  prompt_token_count=30, candidates_token_count=20, total_token_count=50))

    model = Scripted(model="scripted")
    monkeypatch.setattr("dua_engine.agent.agent_models.resolve", lambda role, default, tiered=True: model)
    monkeypatch.setattr(engine, "adk_config",
                        lambda name, tokens, json_out=False, thinking_level=None: types.GenerateContentConfig(
                            max_output_tokens=tokens))
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 200
    data = response.get_json()
    assert data["route"] == "team"
    assert data["answer"].startswith("FINAL")
    assert data["usage"] == {"total_tokens": 250}
    assert engine.tokens_used_today("owner-1") == 250
    helper_users = [user for system, user in seen if system.startswith("You are Research")]
    assert helper_users == ["find the prices"]


def scripted_team_model(fail=(), wait_for=0):
    """Real-SDK offline model for the TEAM_RUN_WORKFLOW=1 tests. 50 tokens per call.

    fail: helper names ("Research", ...) whose model call raises. wait_for: helpers block until that many are
    running at once (proves the Workflow fans out), with a timeout so a serial run fails instead of hanging.
    """
    import asyncio

    from google.adk.models import BaseLlm, LlmResponse
    from google.genai import types

    seen, running = [], {"n": 0}

    class Scripted(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            system = str(llm_request.config.system_instruction or "")
            user = " ".join(p.text or "" for c in llm_request.contents for p in (c.parts or []))
            seen.append((system, user))
            if "lead of the owner's agent team" in system:
                text = json.dumps(TEAM_PLAN)
            elif "Helper results" in system:
                text = "FINAL\nWho did what:\n- Research: prices"
            else:
                agent = next(a["name"] for a in AGENTS if system.startswith(f"You are {a['name']}"))
                if wait_for:
                    running["n"] += 1
                    for _ in range(200):
                        if running["n"] >= wait_for:
                            break
                        await asyncio.sleep(0.01)
                    assert running["n"] >= wait_for, "helpers did not run at the same time"
                if agent in fail:
                    raise RuntimeError("provider down")
                text = f"{agent} part done"
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]),
                              usage_metadata=types.GenerateContentResponseUsageMetadata(
                                  prompt_token_count=30, candidates_token_count=20, total_token_count=50))

    return Scripted(model="scripted"), seen


def use_workflow(monkeypatch, model):
    from google.genai import types
    monkeypatch.setenv("TEAM_RUN_WORKFLOW", "1")
    monkeypatch.setattr("dua_engine.agent.agent_models.resolve", lambda role, default, tiered=True: model)
    monkeypatch.setattr(engine, "adk_config",
                        lambda name, tokens, json_out=False, thinking_level=None: types.GenerateContentConfig(
                            max_output_tokens=tokens))

    def no_pool(*_args, **_kwargs):
        raise AssertionError("TEAM_RUN_WORKFLOW=1 must not use the thread pool")

    monkeypatch.setattr(team_run, "ThreadPoolExecutor", no_pool)


def test_workflow_switch_is_off_by_default(monkeypatch):
    monkeypatch.delenv("TEAM_RUN_WORKFLOW", raising=False)
    assert team_run.workflow_enabled() is False
    for value in ("0", "true", "yes", ""):
        monkeypatch.setenv("TEAM_RUN_WORKFLOW", value)
        assert team_run.workflow_enabled() is False
    monkeypatch.setenv("TEAM_RUN_WORKFLOW", "1")
    assert team_run.workflow_enabled() is True


def test_real_adk_workflow_team_run_offline(client, monkeypatch):
    pytest.importorskip("google.adk")
    model, seen = scripted_team_model(wait_for=3)
    use_workflow(monkeypatch, model)
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 200
    data = response.get_json()
    assert data["route"] == "team"
    assert data["answer"].startswith("FINAL")
    assert data["usage"] == {"total_tokens": 250}  # lead + 3 helpers + merger, 50 each
    assert engine.tokens_used_today("owner-1") == 250
    for agent, task in (("Research", "find the prices"), ("Writer", "write the intro"), ("Coder", "write the script")):
        assert [user for system, user in seen if system.startswith(f"You are {agent}")] == [task]
    merger = next(system for system, _ in seen if "Helper results" in system)
    assert "Research part done" in merger and "Writer part done" in merger and "Coder part done" in merger


def test_real_adk_workflow_one_helper_error_keeps_the_others_and_merges(client, monkeypatch):
    pytest.importorskip("google.adk")
    model, seen = scripted_team_model(fail=("Writer",))
    use_workflow(monkeypatch, model)
    events = sse_events(client.post("/api/team/run", json=body(stream=True)))
    done = {e["agent_id"]: e["status"] for e in events if e["type"] == "agent_done"}
    assert done == {"research": "done", "writer": "failed", "coder": "done"}
    merger = next(system for system, _ in seen if "Helper results" in system)
    assert "This agent's part failed" in merger and "Research part done" in merger and "Coder part done" in merger
    assert "".join(e["delta"] for e in events if e["type"] == "text").startswith("FINAL")
    assert events[-1]["type"] == "done"


def test_real_adk_workflow_token_cap_skips_helpers_and_merges_locally(client, monkeypatch):
    pytest.importorskip("google.adk")
    model, seen = scripted_team_model()
    use_workflow(monkeypatch, model)
    monkeypatch.setenv("TEAM_RUN_MAX_TOKENS", "50")  # the lead alone reaches it
    events = sse_events(client.post("/api/team/run", json=body(stream=True)))
    assert len(seen) == 1  # only the lead: no helper and no merger model call
    done = {e["agent_id"]: e["status"] for e in events if e["type"] == "agent_done"}
    assert done == {"research": "skipped", "writer": "skipped", "coder": "skipped"}
    answer = "".join(e["delta"] for e in events if e["type"] == "text")
    assert answer.startswith(team_run.CAP_NOTE) and "skipped" in answer
    assert events[-1] == {"type": "done", "route": "team", "usage": {"total_tokens": 50}}


def test_real_adk_workflow_all_helpers_failing_is_a_generic_502(client, monkeypatch):
    pytest.importorskip("google.adk")
    model, _ = scripted_team_model(fail=("Research", "Writer", "Coder"))
    use_workflow(monkeypatch, model)
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 502
    assert response.get_json() == {"error": engine.GENERIC_ERROR}


GENAI_ENV = ("GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_ENTERPRISE", "GOOGLE_CLOUD_LOCATION")


def clear_genai_env(monkeypatch):
    for name in GENAI_ENV + ("GOOGLE_API_KEY",):
        monkeypatch.delenv(name, raising=False)


def genai_env_snapshot():
    return {name: os.environ.get(name) for name in GENAI_ENV}


def test_team_route_sets_vertex_env_before_run_team(client, monkeypatch):
    clear_genai_env(monkeypatch)
    use(monkeypatch, json.dumps(TEAM_PLAN))
    seen = {}

    def fake_run_team(payload, owner_id, trace, adk, log=None):
        seen.update(genai_env_snapshot())
        return {"route": "team", "plan": [], "answer": "ok", "usage": {"total_tokens": 0}}

    monkeypatch.setattr(team_run, "run_team", fake_run_team)
    response = client.post("/api/team/run", json=body())
    assert response.status_code == 200
    assert seen["GOOGLE_GENAI_USE_VERTEXAI"] == "TRUE"
    assert seen["GOOGLE_GENAI_USE_ENTERPRISE"] == "TRUE"
    assert seen["GOOGLE_CLOUD_LOCATION"] == engine.LOCATION


def test_team_stream_sets_vertex_env_before_worker(client, monkeypatch):
    clear_genai_env(monkeypatch)
    use(monkeypatch, json.dumps(TEAM_PLAN))
    seen = {}
    real_start = team_run.start_stream_worker

    def spy_start(*args, **kwargs):
        seen.update(genai_env_snapshot())
        return real_start(*args, **kwargs)

    monkeypatch.setattr(team_run, "start_stream_worker", spy_start)
    response = client.post("/api/team/run", json=body(stream=True))
    assert response.status_code == 200
    response.get_data()
    assert seen["GOOGLE_GENAI_USE_VERTEXAI"] == "TRUE"
    assert seen["GOOGLE_GENAI_USE_ENTERPRISE"] == "TRUE"


@pytest.mark.parametrize("stream", [False, True])
def test_team_route_key_mode_does_not_set_enterprise_env(client, monkeypatch, stream):
    clear_genai_env(monkeypatch)
    monkeypatch.setenv("GEMINI_AUTH", "apikey")
    monkeypatch.setenv("GOOGLE_API_KEY", "dummy-key-not-real")
    use(monkeypatch, json.dumps(TEAM_PLAN))
    seen = {}
    real_start = team_run.start_stream_worker

    def fake_run_team(payload, owner_id, trace, adk, log=None):
        seen.update(genai_env_snapshot())
        return {"route": "team", "plan": [], "answer": "ok", "usage": {"total_tokens": 0}}

    def spy_start(*args, **kwargs):
        seen.update(genai_env_snapshot())
        return real_start(*args, **kwargs)

    monkeypatch.setattr(team_run, "run_team", fake_run_team)
    monkeypatch.setattr(team_run, "start_stream_worker", spy_start)
    response = client.post("/api/team/run", json=body(stream=stream))
    assert response.status_code == 200
    response.get_data()
    assert seen["GOOGLE_GENAI_USE_VERTEXAI"] == "TRUE"
    assert seen["GOOGLE_GENAI_USE_ENTERPRISE"] is None
    assert seen["GOOGLE_CLOUD_LOCATION"] is None


# ---------------------------------------------------------------- TEAM_RUN_RESUME=1: a stopped team run goes on
RUN_ID = "7b6f1c2e-4d3a-4f5b-9a8c-1e2d3c4b5a69"


def test_resume_switch_is_off_by_default_and_needs_the_workflow(monkeypatch):
    monkeypatch.delenv("TEAM_RUN_RESUME", raising=False)
    monkeypatch.setenv("TEAM_RUN_WORKFLOW", "1")
    assert team_run.resume_enabled() is False
    monkeypatch.setenv("TEAM_RUN_RESUME", "1")
    assert team_run.resume_enabled() is True
    monkeypatch.delenv("TEAM_RUN_WORKFLOW", raising=False)
    assert team_run.resume_enabled() is False


def test_bad_resume_run_id_is_400_without_model_calls(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    response = client.post("/api/team/run", json=body(resumeRunId="not-a-uuid"))
    assert response.status_code == 400
    assert response.get_json() == {"error": "Invalid resumeRunId."}
    assert calls == []


def test_resume_run_id_while_resume_is_off_is_502_without_model_calls(client, monkeypatch):
    calls = use(monkeypatch, json.dumps(TEAM_PLAN))
    monkeypatch.delenv("TEAM_RUN_RESUME", raising=False)
    response = client.post("/api/team/run", json=body(resumeRunId=RUN_ID))
    assert response.status_code == 502
    assert calls == []


class Crash(BaseException):
    """Stands in for the engine process dying mid run: not an Exception, so nothing in the run catches it."""


def resume_team_model(crash=None):
    """Real-SDK offline model, 50 tokens per call. crash: helper name that waits until the other two helpers have
    answered, then raises Crash."""
    import asyncio

    from google.adk.models import BaseLlm, LlmResponse
    from google.genai import types

    seen, answered = [], {"n": 0}

    class Scripted(BaseLlm):
        async def generate_content_async(self, llm_request, stream=False):
            system = str(llm_request.config.system_instruction or "")
            seen.append(system)
            if "lead of the owner's agent team" in system:
                text = json.dumps(TEAM_PLAN)
            elif "Helper results" in system:
                text = "FINAL\nWho did what:\n- Research: prices"
            else:
                agent = next(a["name"] for a in AGENTS if system.startswith(f"You are {a['name']}"))
                if agent == crash:
                    for _ in range(300):
                        if answered["n"] >= 2:
                            break
                        await asyncio.sleep(0.01)
                    await asyncio.sleep(0.5)  # let the other helpers' events reach the session DB
                    raise Crash()
                answered["n"] += 1
                text = f"{agent} part done"
            yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]),
                              usage_metadata=types.GenerateContentResponseUsageMetadata(
                                  prompt_token_count=30, candidates_token_count=20, total_token_count=50))

    return Scripted(model="scripted"), seen


def use_resume(monkeypatch, tmp_path, model):
    pytest.importorskip("google.adk")
    pytest.importorskip("sqlalchemy")
    pytest.importorskip("aiosqlite")
    from dua_engine.agent import agent_store
    use_workflow(monkeypatch, model)
    monkeypatch.setenv("TEAM_RUN_RESUME", "1")
    monkeypatch.setenv("ADK_SESSION_DB_URL", "sqlite:///" + str(tmp_path / "team.sqlite"))
    agent_store.initialize()
    monkeypatch.setattr(team_run, "uuid", SimpleNamespace(uuid4=lambda: RUN_ID, UUID=uuid.UUID))


def helper_names(seen):
    return sorted(a["name"] for system in seen for a in AGENTS if system.startswith(f"You are {a['name']}"))


def test_real_adk_resume_reruns_only_the_unfinished_helper(client, monkeypatch, tmp_path):
    pytest.importorskip("google.adk")
    model, seen = resume_team_model(crash="Coder")
    use_resume(monkeypatch, tmp_path, model)
    with pytest.raises(Crash):
        client.post("/api/team/run", json=body())
    assert helper_names(seen) == ["Coder", "Research", "Writer"]

    model, seen = resume_team_model()
    monkeypatch.setattr("dua_engine.agent.agent_models.resolve", lambda role, default, tiered=True: model)
    response = client.post("/api/team/run", json=body(resumeRunId=RUN_ID))
    assert response.status_code == 200
    data = response.get_json()
    assert data["route"] == "team" and data["answer"].startswith("FINAL")
    assert not any("lead of the owner's agent team" in system for system in seen)  # no second lead call
    assert helper_names(seen) == ["Coder"]  # Research and Writer finished before the stop
    merger = next(system for system in seen if "Helper results" in system)
    assert "Research part done" in merger and "Writer part done" in merger and "Coder part done" in merger
    assert data["usage"] == {"total_tokens": 100}  # Coder + merger only

    # A late resume of a merged run sends the saved answer with no model call.
    model, seen = resume_team_model()
    monkeypatch.setattr("dua_engine.agent.agent_models.resolve", lambda role, default, tiered=True: model)
    again = client.post("/api/team/run", json=body(resumeRunId=RUN_ID, stream=True))
    events = sse_events(again)
    assert seen == []
    assert {"type": "team_session", "runId": RUN_ID, "resumable": True} in events
    assert "".join(e["delta"] for e in events if e["type"] == "text") == data["answer"]


def test_real_adk_new_run_sends_team_session_event(client, monkeypatch, tmp_path):
    pytest.importorskip("google.adk")
    model, _ = resume_team_model()
    use_resume(monkeypatch, tmp_path, model)
    events = sse_events(client.post("/api/team/run", json=body(stream=True)))
    assert {"type": "team_session", "runId": RUN_ID, "resumable": True} in events
    assert events[-1]["type"] == "done"


def test_real_adk_resume_of_another_owners_run_is_502(client, monkeypatch, tmp_path):
    pytest.importorskip("google.adk")
    model, _ = resume_team_model()
    use_resume(monkeypatch, tmp_path, model)
    assert client.post("/api/team/run", json=body()).status_code == 200
    model, seen = resume_team_model()
    monkeypatch.setattr("dua_engine.agent.agent_models.resolve", lambda role, default, tiered=True: model)
    monkeypatch.setattr(engine, "verify_owner", lambda _auth="": "owner-2")
    response = client.post("/api/team/run", json=body(resumeRunId=RUN_ID))
    assert response.status_code == 502
    assert seen == []
