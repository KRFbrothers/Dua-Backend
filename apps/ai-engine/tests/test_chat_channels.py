"""Chat channels (migration 202701020001): a channel chat follows its saved rules, the Everything channel knows the
owner's other channels, and Dua saves a rule only when the owner asks (save_channel_rule)."""
import json
import sys
from pathlib import Path
from urllib.parse import unquote

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_agent_tools import Script, call, final, run, tool_results

from dua_engine.agent import agent_adk, agent_context
from dua_engine.agent.agent_tools import asks_to_save_rule

OWNER = "11111111-2222-4333-8444-555555555555"
EVERYTHING = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
MAIL = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff"
TRIP = "cccccccc-dddd-4eee-8fff-000000000000"
SECRET = "sk-" + "A1b2C3d4E5f6G7h8I9j0"


class Reply:
    def __init__(self, body=b"", status=200):
        self.body, self.status = body, status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, *args):
        return self.body


class Db:
    """A fake PostgREST over three tables; records every call."""

    def __init__(self, channels=(), titles=None, rules=None, fail=False):
        self.channels = [dict(c) for c in channels]
        self.titles = titles or {}
        self.rules = rules or {}
        self.fail, self.calls = fail, []

    def open(self, request, timeout=None):
        url = unquote(request.full_url)
        body = json.loads(request.data) if request.data else None
        self.calls.append({"url": url, "method": request.get_method(), "body": body,
                           "auth": request.get_header("Authorization")})
        if self.fail:
            raise OSError("down")
        if request.get_method() == "POST":
            assert body is not None
            row = {"id": f"rule-{len(self.calls)}", **body}
            self.rules.setdefault(body["conversation_id"], []).append(body["rule"])
            return Reply(json.dumps([row]).encode(), 201)
        if "/dua_chat_channels?" in url:
            rows = self.channels
            if "conversation_id=eq." in url:
                wanted = url.split("conversation_id=eq.")[1].split("&")[0]
                rows = [c for c in rows if c["conversation_id"] == wanted]
            return Reply(json.dumps(rows).encode())
        if "/dua_conversations?" in url:
            return Reply(json.dumps([{"id": k, "title": v} for k, v in self.titles.items()]).encode())
        if "/dua_chat_channel_rules?" in url:
            if "conversation_id=in.(" in url:
                ids = url.split("conversation_id=in.(")[1].split(")")[0].split(",")
            else:
                ids = [url.split("conversation_id=eq.")[1].split("&")[0]]
            rows = [{"id": f"{cid}-{i}", "conversation_id": cid, "rule": r}
                    for cid in ids for i, r in enumerate(self.rules.get(cid, []))]
            return Reply(json.dumps(rows).encode())
        return Reply(b"[]")


CHANNELS = [
    {"conversation_id": EVERYTHING, "is_everything": True, "group_name": None, "subtitle": None},
    {"conversation_id": MAIL, "is_everything": False, "group_name": "Work", "subtitle": "Gmail triage"},
    {"conversation_id": TRIP, "is_everything": False, "group_name": None, "subtitle": None},
]
TITLES = {EVERYTHING: "Everything", MAIL: "Email", TRIP: "Goa trip"}


@pytest.fixture
def db(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test")
    monkeypatch.delenv("DUA_DISABLE_CHANNEL_RULES", raising=False)
    fake = Db(CHANNELS, TITLES, {MAIL: ["Only important mails", "Skip ads"]})
    monkeypatch.setattr(agent_context, "auth_opener", fake)
    return fake


# ---------------- load_channel_context / channel_block
def test_a_channel_chat_reads_its_own_rules_with_the_owner_token(db):
    context = agent_context.load_channel_context(OWNER, "owner-jwt", MAIL)
    assert context == {"id": MAIL, "title": "Email", "everything": False,
                       "rules": ["Only important mails", "Skip ads"]}
    assert all(c["auth"] == "Bearer owner-jwt" and c["method"] == "GET" for c in db.calls)
    assert all("owner_id=eq." + OWNER in c["url"] for c in db.calls)
    block = agent_context.channel_block(context)
    assert 'channel "Email"' in block and "- Only important mails" in block and "save_channel_rule" in block
    assert "dua://channel" not in block


def test_the_everything_channel_knows_the_other_channels_and_their_rules(db):
    context = agent_context.load_channel_context(OWNER, "owner-jwt", EVERYTHING)
    assert context is not None
    assert context["everything"] is True and context["rules"] == []
    assert [o["title"] for o in context["others"]] == ["Email", "Goa trip"]
    assert context["others"][0] == {"id": MAIL, "title": "Email", "group": "Work", "subtitle": "Gmail triage",
                                    "rules": ["Only important mails", "Skip ads"]}
    block = agent_context.channel_block(context)
    assert '"Email" (group Work): Gmail triage Rules: Only important mails | Skip ads' in block
    assert "dua://channel" not in block
    linked = agent_context.channel_block(context, links=True)
    assert "[Open in <channel title>](dua://channel/<id>)" in linked and f'"Email": {MAIL}' in linked


def test_plain_chat_gets_the_rules_without_the_save_hint(db):
    block = agent_context.channel_block(agent_context.load_channel_context(OWNER, "owner-jwt", MAIL), can_save=False)
    assert "- Skip ads" in block and "save_channel_rule" not in block


@pytest.mark.parametrize("owner_id, token, chat", [
    (OWNER, "owner-jwt", "eeeeeeee-0000-4000-8000-000000000000"),  # an ordinary chat, not a channel
    (OWNER, "", MAIL),
    ("", "owner-jwt", MAIL),
    (OWNER, "owner-jwt", "not-a-uuid"),
])
def test_not_a_channel_or_no_session_means_no_block(db, owner_id, token, chat):
    context = agent_context.load_channel_context(owner_id, token, chat)
    assert context is None and agent_context.channel_block(context) == ""


def test_storage_failure_or_the_kill_switch_reads_as_an_ordinary_chat(db, monkeypatch):
    db.fail = True
    assert agent_context.load_channel_context(OWNER, "owner-jwt", MAIL) is None
    db.fail = False
    monkeypatch.setenv("DUA_DISABLE_CHANNEL_RULES", "1")
    assert agent_context.load_channel_context(OWNER, "owner-jwt", MAIL) is None
    assert db.calls == [db.calls[0]]  # the switch stops before any read


# ---------------- save_channel_rule tool
def owner(text, **extra):
    env = {"owner_id": OWNER, "owner_token": "owner-jwt", "conversation_id": MAIL, "request_text": text,
           "channel": {"id": MAIL, "title": "Email"}}
    env.update(extra)
    return env


@pytest.mark.parametrize("text", [
    "Is channel ka kaam sirf mere emails check karna hai. Is instruction ko save kar lo: sirf important mails nikalo",
    "ye rule yaad rakh lo",
    "save this rule: skip ads",
    "please save the channel instructions",
    "remember that I like short replies",
])
def test_an_explicit_rule_request_counts(text):
    assert asks_to_save_rule(text)


@pytest.mark.parametrize("text", [
    "kya tumne rule save kar liya?",
    "is this rule saved?",
    "what are the rules here",
    "rules dikhao",
    "how do I save a rule?",
])
def test_a_question_about_rules_is_not_a_request(text):
    assert not asks_to_save_rule(text)


def rule_events(events):
    return [e for e in events if isinstance(e, dict) and e.get("type") == "channel_rule_saved"]


def test_an_asked_for_rule_is_redacted_saved_and_reported(db, monkeypatch):
    model = Script([call("save_channel_rule", {"rule": "Har subah 8 baje update do, key " + SECRET}), final("Saved.")])
    text, _, events, _, _ = run(model, **owner("Is instruction ko save kar lo: har subah 8 baje update do",
                                               channel_rule_events=True))
    assert text == "Saved."
    [post] = [c for c in db.calls if c["method"] == "POST"]
    assert post["url"].endswith("/rest/v1/dua_chat_channel_rules") and post["auth"] == "Bearer owner-jwt"
    assert post["body"]["owner_id"] == OWNER and post["body"]["conversation_id"] == MAIL
    assert SECRET not in json.dumps(db.calls) and post["body"]["rule"].startswith("Har subah 8 baje update do")
    [event] = rule_events(events)
    assert event["channelId"] == MAIL and event["rule"] == post["body"]["rule"] and event["id"].startswith("rule-")
    [[(_, result)]] = tool_results(model)
    assert result["saved"] is True and result["channel"] == "Email" and "note" in result


def test_the_event_is_only_sent_to_a_client_that_asked(db):
    model = Script([call("save_channel_rule", {"rule": "Skip newsletters"}), final("ok")])
    _, _, events, _, _ = run(model, **owner("save this rule: skip newsletters"))
    assert [c for c in db.calls if c["method"] == "POST"] and rule_events(events) == []


@pytest.mark.parametrize("extra, why", [
    ({"request_text": "what are my rules here?"}, "did not ask"),
    ({"channel": None}, "not a channel"),
    ({"owner_token": ""}, "signed-in"),
])
def test_nothing_is_saved_without_a_request_a_channel_or_a_session(db, extra, why):
    model = Script([call("save_channel_rule", {"rule": "Skip ads"}), final("ok")])
    run(model, **owner("save this rule: skip ads", **extra))
    assert not [c for c in db.calls if c["method"] == "POST"]
    [[(_, result)]] = tool_results(model)
    assert result["saved"] is False and why in result["error"]


def test_the_kill_switch_stops_the_save(db, monkeypatch):
    monkeypatch.setenv("DUA_DISABLE_CHANNEL_RULES", "1")
    model = Script([call("save_channel_rule", {"rule": "Skip ads"}), final("ok")])
    run(model, **owner("save this rule: skip ads"))
    assert db.calls == []
    [[(_, result)]] = tool_results(model)
    assert result["saved"] is False and "turned off" in result["error"]


def test_a_full_channel_saves_nothing(db):
    db.rules[MAIL] = ["r"] * agent_context.CHANNEL_RULES_MAX
    assert agent_context.save_channel_rule(OWNER, "owner-jwt", MAIL, "one more") == {"error": "full"}
    assert not [c for c in db.calls if c["method"] == "POST"]


def test_adk_offers_the_tool_to_the_actions_helper():
    assert "save_channel_rule" in agent_adk.SPECIALISTS["actions"][1]
