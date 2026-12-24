import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dua_engine.tasks.coordinator import (
    CHECKER_SYSTEM,
    MAX_OUTPUT,
    WRITER_SYSTEM,
    StepFailure,
    _need,
    checker_passed,
    default_plan,
    run_agent_step,
)


def test_default_plan_without_team_builds_three_default_steps():
    plan = default_plan("   Compare   two   cloud   vendors   ")
    assert plan["title"] == "Compare two cloud vendors"
    assert [agent["id"] for agent in plan["agents"]] == ["research", "checker", "writer"]
    assert plan["steps"] == [
        {"id": "research", "agent": "research", "title": "Research", "dependsOn": []},
        {"id": "check", "agent": "checker", "title": "Check the research", "dependsOn": ["research"]},
        {"id": "document", "agent": "writer", "title": "Write the document", "dependsOn": ["check"]},
    ]


def test_default_plan_blank_prompt_and_non_list_team_fall_back_to_defaults():
    plan = default_plan("   \n\t  ", team="not-a-list")
    assert plan["title"] == "Dua AI task"
    assert [step["id"] for step in plan["steps"]] == ["research", "check", "document"]


def test_default_plan_custom_team_chains_dependencies_and_applies_fallbacks():
    team = [
        {"id": "scout", "name": "Scout", "tools": ["search"], "can": "Find facts.", "cannot": "Send mail."},
        {"name": "Reviewer"},
        {},
    ]
    plan = default_plan("Build a briefing", team=team)
    assert plan["title"] == "Build a briefing"
    assert plan["agents"] == [
        {"id": "scout", "name": "Scout", "tools": ["search"], "can": "Find facts.", "cannot": "Send mail."},
        {
            "id": "agent_1",
            "name": "Reviewer",
            "tools": [],
            "can": "Assist as Reviewer.",
            "cannot": "Unauthorized actions.",
        },
        {
            "id": "agent_2",
            "name": "agent_2",
            "tools": [],
            "can": "Assist as agent_2.",
            "cannot": "Unauthorized actions.",
        },
    ]
    assert plan["steps"] == [
        {"id": "scout", "agent": "scout", "title": "Scout", "dependsOn": []},
        {"id": "agent_1", "agent": "agent_1", "title": "Reviewer", "dependsOn": ["scout"]},
        {"id": "agent_2", "agent": "agent_2", "title": "agent_2", "dependsOn": ["agent_1"]},
    ]


@pytest.mark.parametrize("bad_tools", [["email"], ["search", "fetch"], [123], "search"])
def test_default_plan_rejects_disallowed_tools(bad_tools):
    with pytest.raises(StepFailure, match="That tool is not allowed."):
        default_plan("Build a briefing", team=[{"id": "scout", "tools": bad_tools}])


def test_default_plan_skips_non_dict_members():
    team = [
        "bad-entry",
        42,
        None,
        {"id": "analyst", "name": "Analyst", "tools": ["search"]},
        ["nested"],
        {"name": "Editor"},
    ]
    plan = default_plan("Review release notes", team=team)
    assert [agent["id"] for agent in plan["agents"]] == ["analyst", "agent_5"]
    assert plan["steps"] == [
        {"id": "analyst", "agent": "analyst", "title": "Analyst", "dependsOn": []},
        {"id": "agent_5", "agent": "agent_5", "title": "Editor", "dependsOn": ["analyst"]},
    ]


@pytest.mark.parametrize("team", [[], ["only-strings", 123, None]])
def test_default_plan_empty_or_all_invalid_team_falls_back_to_default(team):
    plan = default_plan("Summarize findings", team=team)
    assert [agent["id"] for agent in plan["agents"]] == ["research", "checker", "writer"]
    assert [step["dependsOn"] for step in plan["steps"]] == [[], ["research"], ["check"]]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("VERDICT: pass", True),
        ("  verdict: pass with sources\nMore details", True),
        ("VERDICT: fail\nMissing sources", False),
        ("Notes first\nVERDICT: pass", False),
        ("", False),
        ("   \n  ", False),
        (None, False),
    ],
)
def test_checker_passed_parses_first_line_verdict(text, expected):
    assert checker_passed(text) is expected


def test_need_returns_clipped_text_for_valid_input():
    assert _need({"research": "  source one\n\nsource two  "}, "research") == "source one\n\nsource two"
    oversized = "x" * (MAX_OUTPUT + 50)
    assert len(_need({"research": oversized}, "research")) == MAX_OUTPUT


@pytest.mark.parametrize(
    ("inputs", "key"),
    [
        (None, "research"),
        (["research"], "research"),
        ({}, "research"),
        ({"research": None}, "research"),
        ({"research": 123}, "research"),
        ({"research": ""}, "research"),
        ({"research": "   \n\t  "}, "research"),
    ],
)
def test_need_rejects_missing_non_string_or_blank_inputs(inputs, key):
    with pytest.raises(StepFailure, match="The previous step has no result to read."):
        _need(inputs, key)


def test_run_agent_step_rejects_unknown_agent():
    with pytest.raises(StepFailure, match="That agent is not available."):
        run_agent_step("mailer", "Send summary", {}, lambda _s, _u: "", lambda _q: "ok")


def test_run_agent_step_rejects_empty_prompt():
    with pytest.raises(StepFailure, match="The job is empty."):
        run_agent_step("research", "   \n  ", {}, lambda _s, _u: "", lambda _q: "ok")


def test_run_agent_step_research_failure_and_success_branches():
    with pytest.raises(StepFailure, match="Search is not connected"):
        run_agent_step("research", "Find facts", {}, lambda _s, _u: "", None)

    def raise_step_failure(_job):
        raise StepFailure("Custom search refusal.")

    with pytest.raises(StepFailure, match="Custom search refusal."):
        run_agent_step("research", "Find facts", {}, lambda _s, _u: "", raise_step_failure)

    def raise_runtime_error(_job):
        raise RuntimeError("upstream timeout")

    with pytest.raises(StepFailure, match="Search failed"):
        run_agent_step("research", "Find facts", {}, lambda _s, _u: "", raise_runtime_error)

    for empty_value in ("", "   \n  ", None):
        with pytest.raises(StepFailure, match="Search returned nothing"):
            run_agent_step("research", "Find facts", {}, lambda _s, _u: "", lambda _job, v=empty_value: v)

    seen_jobs = []
    result = run_agent_step(
        "research",
        "  Find   facts  ",
        {},
        lambda _s, _u: "",
        lambda job: seen_jobs.append(job) or "  Fact A\n- Fact B  ",
    )
    assert seen_jobs == ["Find facts"]
    assert result == "Fact A\n- Fact B"


def test_run_agent_step_checker_branches():
    with pytest.raises(StepFailure, match="The previous step has no result to read."):
        run_agent_step("checker", "Verify", {}, lambda _s, _u: "VERDICT: pass", None)

    with pytest.raises(StepFailure, match="VERDICT: fail No citations."):
        run_agent_step(
            "checker",
            "Verify",
            {"research": "Some note"},
            lambda _s, _u: "VERDICT: fail\nNo citations.",
            None,
        )

    with pytest.raises(StepFailure, match="Checker did not accept the research."):
        run_agent_step("checker", "Verify", {"research": "Some note"}, lambda _s, _u: "   ", None)

    captured = []

    def complete(system, user):
        captured.append((system, user))
        return "VERDICT: pass\nWell sourced."

    result = run_agent_step("checker", "Verify", {"research": "Source: example.com"}, complete, None)
    assert result == "VERDICT: pass\nWell sourced."
    assert captured == [(CHECKER_SYSTEM, "Job:\nVerify\n\nResearch:\nSource: example.com")]


def test_run_agent_step_writer_branches():
    with pytest.raises(StepFailure, match="The previous step has no result to read."):
        run_agent_step("writer", "Write report", {"check": "VERDICT: pass"}, lambda _s, _u: "# Doc", None)

    with pytest.raises(StepFailure, match="The previous step has no result to read."):
        run_agent_step("writer", "Write report", {"research": "Source: example.com"}, lambda _s, _u: "# Doc", None)

    with pytest.raises(StepFailure, match="Writer returned an empty document."):
        run_agent_step(
            "writer",
            "Write report",
            {"research": "Source: example.com", "check": "VERDICT: pass"},
            lambda _s, _u: "   ",
            None,
        )

    captured = []

    def complete(system, user):
        captured.append((system, user))
        return "# Report\n\nGrounded summary."

    result = run_agent_step(
        "writer",
        "Write report",
        {"research": "Source: example.com", "check": "VERDICT: pass"},
        complete,
        None,
    )
    assert result == "# Report\n\nGrounded summary."
    assert captured == [
        (WRITER_SYSTEM, "Job:\nWrite report\n\nResearch:\nSource: example.com\n\nChecker:\nVERDICT: pass")
    ]


def test_run_agent_step_custom_agent_and_search_gating():
    spec_no_search = {"id": "editor", "name": "Editor", "tools": [], "can": "Edit text.", "cannot": "Search web."}
    captured = []

    def complete(system, user):
        captured.append((system, user))
        return "# Final\n\n- Line 1\n- Line 2"

    result = run_agent_step(
        "editor",
        "Polish notes",
        {"scout": "Raw notes\n- Fact 1", "memory": "blocked secret"},
        complete,
        None,
        agent_spec=spec_no_search,
    )
    assert result == "# Final\n\n- Line 1\n- Line 2"
    assert "Never send email" in captured[0][0]
    assert "Raw notes\n- Fact 1" in captured[0][1]
    assert "blocked secret" not in captured[0][1]

    spec_with_search = {"id": "scout", "name": "Scout", "tools": ["search"], "can": "Search web.", "cannot": "Send email."}
    with pytest.raises(StepFailure, match="Search is not connected."):
        run_agent_step("scout", "Find facts", {}, complete, None, agent_spec=spec_with_search)
