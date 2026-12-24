import json
import os
import re
import sys
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.core.routing import REPLY_CHART_HINT

BODY = {"model": "Dua", "messages": [{"role": "user", "text": "Mon 400, Tue 700, make a chart"}], "stream": True,
        "mode": "agent", "agentMode": "instant"}


@pytest.fixture
def systems(monkeypatch):
    """The system text of every model the turn asked for."""
    seen = []

    class Model:
        def generate_content(self, contents, stream=False, generation_config=None, tools=None):
            return iter([SimpleNamespace(text="Done", candidates=[])]) if stream else SimpleNamespace(text="{}")

    def get_model(system=engine.SYSTEM_PROMPT):
        seen.append(system)
        return Model()
    monkeypatch.setattr(engine, "get_model", get_model)
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.delenv("DUA_APP_TOKEN", raising=False)
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    return seen


def post(body):
    response = engine.app.test_client().post("/api/chat", json=body)
    assert response.status_code == 200
    lines = response.get_data(as_text=True).splitlines()
    assert json.loads([line[6:] for line in lines if line.startswith("data: ")][-1])["type"] == "done"


def test_a_client_that_draws_charts_gets_the_instruction(systems):
    post({**BODY, "replyCharts": True})
    assert systems[-1].count(REPLY_CHART_HINT) == 1


@pytest.mark.parametrize("extra", [{}, {"replyCharts": False}, {"replyCharts": "yes"}, {"replyCharts": 1}])
def test_any_other_client_never_hears_of_charts(systems, extra):
    post({**BODY, **extra})
    assert systems and all("dua-chart" not in system for system in systems)


def test_outside_agent_mode_the_opt_in_is_ignored(systems):
    post({"model": "Dua", "messages": BODY["messages"], "stream": True, "replyCharts": True})
    assert all("dua-chart" not in str(system) for system in systems)


@pytest.mark.parametrize(("route", "expected"), [("agent", True), ("code", False)])
def test_the_tool_loop_gets_it_and_the_coding_agent_does_not(systems, monkeypatch, route, expected):
    seen = []
    monkeypatch.setattr(engine, "route_agent", lambda *a, **k: route)
    monkeypatch.setattr(engine, "tool_loop", lambda turn, attachments, system, enqueue, owner, **k:
                        seen.append((turn, system)) or enqueue("done"))
    produce = engine._agent_producer(BODY["messages"], [], "sys", {"agent_mode": "auto", "reply_charts": True})
    produce(lambda kind, chunk=None: True)
    turn, system = seen[0]
    assert ("dua-chart" in system) is expected
    # The user's own words stay as they were: routing and the thinking level read them.
    assert turn == BODY["messages"]


def test_the_example_is_a_chart_the_app_can_draw():
    block = re.search(r"```dua-chart\n(.*?)\n```", REPLY_CHART_HINT, re.DOTALL)
    assert block is not None
    chart = json.loads(block.group(1))
    assert chart["type"] in ("bar", "line") and chart["title"] and len(chart["unit"]) <= 8
    assert 2 <= len(chart["points"]) <= 12
    assert all(isinstance(name, str) and number >= 0 for name, number in chart["points"])
    assert "Never invent" in REPLY_CHART_HINT
