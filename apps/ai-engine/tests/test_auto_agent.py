"""Auto agent (`agentAuto: true`): one of the owner's agents answers in place of Dua AI (agent_suggest.py)."""
import io
import json
import os
import sys
import time
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import app as engine
from dua_engine.agent import agent_context, agent_suggest

AGENTS = [{"id": "writer", "name": "Writer", "about": "Blog posts and captions"},
          {"id": "coach", "name": "Coach", "about": "Fitness plans"}]
CONVERSATION = "11111111-2222-3333-4444-555555555555"
HISTORY = [{"role": "user", "text": "Ek caption likho"}, {"role": "model", "text": "Roshni bhari shaam!"}]


def says(agent_id, reason="fits"):
    return lambda prompt, schema: json.dumps({"agentId": agent_id, "reason": reason})


def no_call(prompt, schema):
    pytest.fail("no model call expected")


def user(text, history=()):
    return [*history, {"role": "user", "text": text}]


# ---- the choice

@pytest.mark.parametrize("text", ["hi", "Hello Dua!", "thanks a lot", "shukriya bhai", "good morning", "👍", "ok", "@Writer do it"])
def test_small_talk_and_mentions_need_no_model_call(text):
    assert agent_suggest.choose(user(text), AGENTS, None, no_call) == ("small_talk", None, "")


def test_no_agents_needs_no_model_call():
    assert agent_suggest.choose(user("Blog likho"), [], "writer", no_call) == ("none", None, "")


@pytest.mark.parametrize("text", ["haan", "ok", "Haan ji!", "continue", "theek hai", "haan karo"])
def test_a_bare_yes_keeps_the_previous_agent_without_a_call(text):
    assert agent_suggest.choose(user(text, HISTORY), AGENTS, "writer", no_call) == ("kept", "writer", "")


def test_thanks_after_an_agent_goes_back_to_dua():
    assert agent_suggest.choose(user("thanks", HISTORY), AGENTS, "writer", no_call)[1] is None


@pytest.mark.parametrize("text", ["thoda chhota karo", "aur funny", "ok shorten", "nice, ek aur", "2"])
def test_a_short_follow_up_is_decided_with_the_earlier_turns(text):
    seen = []

    def generate(prompt, schema):
        seen.append(prompt)
        return json.dumps({"agentId": "writer"})
    assert agent_suggest.choose(user(text, HISTORY), AGENTS, "writer", generate) == ("kept", "writer", "")
    assert "Ek caption likho" in seen[0] and "Roshni bhari shaam!" in seen[0]
    assert "Answered the previous message: writer" in seen[0]


def test_a_topic_change_can_switch_or_go_back_to_dua():
    assert agent_suggest.choose(user("Gym plan do", HISTORY), AGENTS, "writer", says("coach")) == ("picked", "coach", "fits")
    assert agent_suggest.choose(user("Aabadi kitni hai?", HISTORY), AGENTS, "writer", says("none")) == ("none", None, "")


@pytest.mark.parametrize("previous", ["someone-else", "dua-ai", 7, ["writer"], None])
def test_a_previous_agent_outside_the_list_is_ignored(previous):
    assert agent_suggest.choose(user("haan", HISTORY), AGENTS, previous, no_call) == ("small_talk", None, "")


@pytest.mark.parametrize("answer", ["not json", "[]", "{}", '{"agentId": "someone-else"}', '{"agentId": ["writer"]}'])
def test_a_bad_answer_means_dua(answer):
    assert agent_suggest.choose(user("Blog likho"), AGENTS, None, lambda p, s: answer) == ("error", None, "")


def test_a_slow_choice_is_given_up_and_never_used_later():
    def slow(prompt, schema):
        time.sleep(0.3)
        return json.dumps({"agentId": "writer"})
    pick = agent_suggest.AutoPick(user("Blog likho"), AGENTS, None, slow, lambda i: {"id": i, "name": "W", "prompt": ""})
    assert pick.wait(wait_seconds=0.05) is None
    time.sleep(0.4)
    assert pick.agent is None and pick.outcome == "timeout"
    assert pick.added_ms < 250


def _row(agent_id):
    return {"id": agent_id, "name": agent_id.title(), "prompt": ""}


def _late(prompt, schema):
    time.sleep(0.4)
    return json.dumps({"agentId": "none"})


@pytest.mark.parametrize("generate, outcome", [(_late, "timeout"), (lambda p, s: "not json", "error")])
def test_a_late_or_failed_choice_keeps_the_previous_agent(generate, outcome):
    pick = agent_suggest.AutoPick(user("thoda chhota karo"), AGENTS, "writer", generate, _row)
    assert pick.wait(wait_seconds=0.1) == _row("writer")
    assert (pick.outcome, pick.reason, pick.kept) == (outcome, "", True)


@pytest.mark.parametrize("previous, load", [("stranger", _row), ("writer", lambda i: None), ("writer", lambda i: 1 / 0),
                                            ("writer", lambda i: time.sleep(0.4) or _row(i))])
def test_without_a_readable_previous_agent_a_late_choice_means_dua(previous, load):
    pick = agent_suggest.AutoPick(user("thoda chhota karo"), AGENTS, previous, _late, load)
    assert pick.wait(wait_seconds=0.1) is None and not pick.kept and pick.added_ms < 250


def test_a_choice_in_time_always_wins_over_the_previous_agent():
    reads = []

    def load(agent_id):
        reads.append(agent_id)
        return _row(agent_id)
    none = agent_suggest.AutoPick(user("Mausam kaisa hai aaj?"), AGENTS, "writer", says("none"), load)
    assert none.wait() is None and none.outcome == "none"
    reads.clear()
    kept = agent_suggest.AutoPick(user("thoda chhota karo"), AGENTS, "writer", says("writer"), load)
    assert kept.wait() == _row("writer") and kept.kept and reads == ["writer"]


# ---- the agent's row

def opener(rows, seen):
    def open_(request, timeout=None):
        seen.append(request)
        return io.BytesIO(json.dumps(rows).encode())
    return SimpleNamespace(open=open_)


@pytest.fixture
def supabase(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://project.example")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "anon")


def test_the_agent_is_read_with_the_owners_token_and_an_owner_filter(supabase):
    seen = []
    row = {"id": "writer", "name": "Writer", "system_prompt": "Write short."}
    agent = agent_suggest.load_own_agent("owner-1", "tok", "writer", opener=opener([row], seen))
    assert agent == {"id": "writer", "name": "Writer", "prompt": "Write short."}
    assert "id=eq.writer&owner_id=eq.owner-1" in seen[0].full_url and "is_official=eq.false" in seen[0].full_url
    assert seen[0].get_header("Authorization") == "Bearer tok" and seen[0].get_header("Apikey") == "anon"


def test_an_agent_that_is_not_the_owners_is_none(supabase):
    assert agent_suggest.load_own_agent("owner-1", "tok", "writer", opener=opener([], [])) is None
    assert agent_suggest.load_own_agent("owner-1", "tok", "writer", opener=opener([{"id": "x", "name": "X"}], [])) is None
    for owner, token, agent_id in (("", "tok", "writer"), ("o", "", "writer"), ("o", "tok", "dua-ai"), ("o", "tok", "a&b"),
                                   ("o", "tok", None)):
        assert agent_suggest.load_own_agent(owner, token, agent_id, opener=None) is None


# ---- POST /api/chat

class Model:
    """Answers the JSON choice with [choice] and everything else with one text chunk; keeps the system of each call."""
    def __init__(self):
        self.choice, self.picks, self.systems = "writer", 0, []

    def bind(self, system):
        def generate_content(contents, stream=False, generation_config=None, tools=None):
            config = generation_config or {}
            if "agentId" in ((config.get("response_schema") or {}).get("properties") or {}):
                self.picks += 1
                if self.choice is None:
                    raise RuntimeError("model down")
                return SimpleNamespace(text=json.dumps({"agentId": self.choice, "reason": "Writing fits"}), candidates=[],
                                       usage_metadata=SimpleNamespace(prompt_token_count=90, candidates_token_count=10,
                                                                      total_token_count=100))
            self.systems.append(system)
            answer = SimpleNamespace(text="Sure", candidates=[])
            return iter([answer]) if stream else answer
        return SimpleNamespace(generate_content=generate_content)


@pytest.fixture
def model(monkeypatch):
    m = Model()
    monkeypatch.setattr(engine, "get_model", lambda system=engine.SYSTEM_PROMPT: m.bind(system))
    monkeypatch.setattr(engine, "get_agent_model", lambda system: m.bind(system))
    monkeypatch.setattr(engine, "make_part", lambda text=None, data=None, mime_type=None: ("text", text))
    monkeypatch.setattr(engine, "make_content", lambda role, parts: {"role": role, "parts": parts})
    monkeypatch.setattr(engine, "verify_owner", lambda authorization: "verified-owner")
    monkeypatch.setattr(agent_suggest, "load_own_agent",
                        lambda owner_id, token, agent_id: {"id": agent_id, "name": agent_id.title(), "prompt": f"I am {agent_id}."})
    for name in ("DUA_APP_TOKEN", "DUA_DISABLE_AUTO_AGENT", "AGENT_DAILY_TOKEN_LIMIT", "AGENT_ENGINE", "AUTO_AGENT_MODEL"):
        monkeypatch.delenv(name, raising=False)
    return m


BODY = {"model": "Dua", "messages": user("Ek blog post likho"), "stream": True, "mode": "agent", "agentMode": "instant",
        "agents": AGENTS}


def send(**extra):
    response = engine.app.test_client().post("/api/chat", json={**BODY, **extra},
                                             headers={"Authorization": "Bearer owner-token"})
    assert response.status_code == 200
    return [json.loads(line[6:]) for line in response.get_data(as_text=True).splitlines() if line.startswith("data: ")]


def types(events):
    return [e["type"] for e in events if e["type"] != "progress"]


def test_the_chosen_agent_is_announced_first_and_answers(model):
    events = send(agentAuto=True)
    assert types(events) == ["agent_selected", "text", "done"]
    assert next(e for e in events if e["type"] == "agent_selected") == {
        "type": "agent_selected", "agentId": "writer", "agentName": "Writer", "reason": "Writing fits"}
    assert next(e for e in events if e["type"] == "text") == {"type": "text", "delta": "Sure"}
    assert model.picks == 1 and "I am writer." in model.systems[-1]


@pytest.mark.parametrize("value", [None, False, "true", 1])
def test_without_the_opt_in_nothing_changes(model, value):
    extra = {} if value is None else {"agentAuto": value}
    assert types(send(previousAgentId="writer", **extra)) == ["text", "agent_suggestion", "done"]
    assert "I am writer." not in model.systems[-1]


def test_none_or_an_error_means_dua_and_no_suggestion_either(model):
    for choice in ("none", None):
        model.choice = choice
        assert types(send(agentAuto=True)) == ["text", "done"]
        assert "own agent" not in model.systems[-1]


def test_a_failed_choice_keeps_the_previous_agent_in_a_reply_and_is_logged_without_text(model, monkeypatch):
    from dua_engine.agent.agent_observability import Trace
    rows = []
    trace = Trace(sink=rows.append)
    model.choice = None
    owner = {"id": "o", "token": "t", "agent_mode": "instant", "auto_agent": True, "suggest_agents": AGENTS,
             "previous_agent": "writer", "trace": trace}
    sent = []
    engine._agent_producer(user("Secretword chhota karo"), [], "system", owner)(lambda kind, chunk=None: sent.append((kind, chunk)) or True)
    assert {"type": "agent_selected", "agentId": "writer", "agentName": "Writer", "reason": ""} in [c for _, c in sent]
    line = next(r for r in rows if r["action"] == "auto_agent.pick")
    assert (line["agent"], line["status"], line["route"]) == ("writer", "error", "chat")
    assert isinstance(line["duration_ms"], int) and isinstance(line["added_ms"], int)
    assert "Secretword" not in json.dumps(rows)


def test_an_agent_that_cannot_be_read_means_dua(model, monkeypatch):
    monkeypatch.setattr(agent_suggest, "load_own_agent", lambda *a: None)
    assert types(send(agentAuto=True)) == ["text", "done"]


def test_the_kill_switch_gives_todays_behaviour(model, monkeypatch):
    monkeypatch.setenv("DUA_DISABLE_AUTO_AGENT", "1")
    assert types(send(agentAuto=True)) == ["text", "agent_suggestion", "done"]


@pytest.mark.parametrize("extra", [{"messages": user("hi")}, {"messages": user("Fix the crash in my app")},
                                   {"contextActions": ["recall"]}, {"agents": []}])
def test_turns_that_never_need_a_choice_make_no_call(model, monkeypatch, extra):
    monkeypatch.setattr(engine, "tool_loop", lambda *a, **k: (a[3]("chunk", SimpleNamespace(text="Sure", candidates=[])), a[3]("done")))
    events = send(agentAuto=True, **extra)
    assert "agent_selected" not in types(events) and model.picks == 0


def test_coding_words_about_the_agents_own_reply_keep_the_agent(model, monkeypatch):
    seen = {}

    def tool_loop(messages, attachments, system, enqueue, owner, coding=False, cancelled=None):
        seen.update(coding=coding, system=system, request=owner["adk_request"], tools=owner["allowed_tools"])
        enqueue("done", True)
    monkeypatch.setattr(engine, "tool_loop", tool_loop)
    events = send(agentAuto=True, agentMode="auto", previousAgentId="writer", messages=user("isko fix karo", HISTORY))
    assert "agent_selected" in types(events) and seen["coding"] is False and "I am writer." in seen["system"]
    # A durable run stores the agent, so a resume continues as the same one.
    assert seen["request"]["autoAgentId"] == "writer"


def test_a_client_cannot_name_the_agent_itself(model):
    model.choice = "none"
    assert types(send(agentAuto=True, autoAgentId="writer")) == ["text", "done"]


def test_a_resumed_run_continues_as_its_agent_without_a_new_choice(model, monkeypatch):
    seen = []
    monkeypatch.setattr(engine, "tool_loop", lambda messages, attachments, system, enqueue, owner, **k:
                        (seen.append(system), enqueue("done", True)))
    out = []
    engine.agent_producer(user("Blog likho"), [], "S", {"id": "o", "token": "t", "adk_resume": True, "resume_agent": "writer"})(
        lambda kind, chunk=None: out.append(chunk) or True)
    assert out[0] == {"type": "agent_selected", "agentId": "writer", "agentName": "Writer", "reason": ""}
    assert "I am writer." in seen[0] and model.picks == 0


def test_the_saved_reply_carries_the_agent_that_answered(model, monkeypatch):
    saved = []
    monkeypatch.setattr(agent_context, "save_conversation_message",
                        lambda owner, token, conv, role, text, agent_id=None, **k: saved.append((role, agent_id)) or True)
    monkeypatch.setattr(agent_context, "save_chat_artifact", lambda *a, **k: None)
    monkeypatch.setattr(agent_context, "load_scoped_memories", lambda *a, **k: "")
    monkeypatch.setattr(agent_context, "load_channel_context", lambda *a, **k: None)
    send(agentAuto=True, conversation_id=CONVERSATION)
    model.choice = "none"
    send(agentAuto=True, conversation_id=CONVERSATION)
    assert saved == [("user", None), ("assistant", "writer"), ("user", None), ("assistant", "dua-ai")]


def test_both_choices_count_in_the_daily_token_limit_and_stop_at_it(model, monkeypatch):
    added = []
    monkeypatch.setenv("AGENT_DAILY_TOKEN_LIMIT", "1000")
    monkeypatch.setattr(engine, "tokens_used_today", lambda owner: 0)
    monkeypatch.setattr(engine, "add_tokens", lambda owner, tokens: added.append(tokens))
    send(agentAuto=True)
    assert sum(added) == 100
    send()
    assert sum(added) == 200
    monkeypatch.setattr(engine, "tokens_used_today", lambda owner: 1000)
    before = model.picks
    assert "agent_selected" not in types(send(agentAuto=True)) and model.picks == before


def test_the_choice_can_use_its_own_model_and_replies_never_do(model, monkeypatch):
    made = []

    def build(system, name=None, fallback=None):
        made.append((system, name, fallback))
        return model.bind(system)
    monkeypatch.setattr(engine, "GenaiModel", build)
    monkeypatch.setenv("AUTO_AGENT_MODEL", "gemini-small-x")
    assert types(send(agentAuto=True)) == ["agent_selected", "text", "done"]
    assert made == [(agent_suggest.AUTO_PROMPT, "gemini-small-x", engine.MODEL_NAME)]
    for value in ("", "https://evil.example", "other-model", engine.MODEL_NAME):
        monkeypatch.setenv("AUTO_AGENT_MODEL", value)
        assert types(send(agentAuto=True)) == ["agent_selected", "text", "done"]
    assert len(made) == 1


# ---- the eval set (labels only: no live model here, so no accuracy claim)

DATA = json.loads((Path(__file__).resolve().parents[1] / "evals" / "agent-pick-v1.json").read_text(encoding="utf-8"))


def test_the_eval_set_is_well_formed():
    ids = {a["id"] for a in DATA["agents"]}
    assert agent_suggest.clean_agents(DATA["agents"]) == DATA["agents"]
    assert 30 <= len(DATA["cases"]) <= 40
    assert {c["lang"] for c in DATA["cases"]} == {"english", "hinglish"}
    kinds = Counter(c["type"] for c in DATA["cases"])
    assert set(kinds) == {"new", "none", "small_talk", "follow_up", "topic_change"}
    for case in DATA["cases"]:
        assert set(case["expected"]) <= ids and len(case["expected"]) <= 1
        assert case["previous"] is None or case["previous"] in ids
        assert case["messages"][-1]["role"] == "user"


def test_the_shortcuts_agree_with_the_labels_and_the_report_scores_a_scripted_model():
    for case in DATA["cases"]:
        quick = agent_suggest.shortcut(case["messages"][-1]["text"], case["previous"])
        if quick is not None:
            assert [quick[1]] == (case["expected"] or [None]), case["id"]
    report = agent_suggest.pick_report(DATA, says("none"))
    assert report["byType"]["none"] == 1 and report["byType"]["new"] == 0
    assert report["modelCalls"] < len(DATA["cases"]) and report["errors"] == []
    failed = agent_suggest.pick_report(DATA, lambda prompt, schema: "not json")
    assert failed["byType"]["none"] == 0 and len(failed["errors"]) == failed["modelCalls"]
    assert report["overLimit"] == 0 and len(report["callMs"]) == report["modelCalls"]
