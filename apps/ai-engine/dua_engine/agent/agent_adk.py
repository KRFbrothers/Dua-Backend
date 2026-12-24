"""Unified ADK 2.0 runtime compatibility facade.

Re-exports DAG planning/wave scheduling, the metadata-driven ADK tool wrapper
factory, and the ADK execution runtime from focused submodules under dua_engine/agent/.
"""
from typing import Any

from dua_engine.agent.adk_planning import (
    CHIPS,
    CONTEXT_CACHE_MIN_TOKENS,
    DIRECT_LIMIT_TEXT,
    DIRECT_PROMPT,
    DIRECT_STEPS,
    DIRECT_TOKENS,
    MERGE_PROMPT,
    MERGE_TOKENS,
    NODE_RETRY_ATTEMPTS,
    PLAN_PROMPT,
    PLAN_TOKENS,
    REVIEW_PROMPT,
    REVIEW_TOKENS,
    REVIEW_VERDICTS,
    REVISE_PROMPT,
    REVISE_TOKENS,
    SESSION_TOKENS_STATE,
    SPECIALISTS,
    SUB_STEPS,
    SUB_TOKENS,
    TOTAL_SECONDS,
    _handoff_prefix,
    _order_dag,
    context_cache_config,
    context_cache_enabled,
    enabled,
    final_text,
    helpers_sequential,
    is_simple_direct_prompt,
    load_adk,
    parse_plan,
    parse_review,
    plan_waves,
    review_enabled,
)
from dua_engine.agent.adk_runtime import (
    HELPER_ERROR_TEXT,
    Result,
    helper_error_callback,
    helper_model_callback,
    run,
    run_agent,
    run_agent_async,
    stop_model_callback,
    token_cap_callbacks,
    with_pending,
)
from dua_engine.agent.adk_tool_factory import (
    BUILTIN_TOOL_SPECS,
    ToolWrapperSpec,
    make_tools,
)


def workflow_root(adk, waves, tail, parallel, handoff_text, name="dua_root"):
    """One ADK 2.0 Workflow: START -> helper waves -> tail (merger [, reviewer, reviser]).

    parallel=True fans a wave out ((a, b) then a JoinNode); otherwise its helpers run one after another.
    In a Workflow each node receives the previous node's output as its user message, so a small handoff
    FunctionNode between stages passes the user's request text instead: no helper or tail agent sees another
    agent's raw output as a user instruction (results travel only through session state, as before).
    """
    chain: list[Any] = ["START"]
    handoffs = []

    def handoff():
        handoffs.append(1)
        return adk.FunctionNode(func=lambda: handoff_text, name=f"handoff_{len(handoffs)}")

    for w, agents in enumerate(waves):
        if parallel and len(agents) > 1:
            chain += [tuple(agents), adk.JoinNode(name=f"helpers_join_{w}"), handoff()]
        else:
            for agent in agents:
                chain += [agent, handoff()]
    for i, agent in enumerate(tail):
        chain.append(agent)
        if i < len(tail) - 1:
            chain.append(handoff())
    return adk.Workflow(name=name, edges=[tuple(chain)],
                        retry_config=adk.RetryConfig(max_attempts=NODE_RETRY_ATTEMPTS))

__all__ = [
    "BUILTIN_TOOL_SPECS",
    "CHIPS",
    "CONTEXT_CACHE_MIN_TOKENS",
    "DIRECT_LIMIT_TEXT",
    "DIRECT_PROMPT",
    "DIRECT_STEPS",
    "DIRECT_TOKENS",
    "HELPER_ERROR_TEXT",
    "MERGE_PROMPT",
    "MERGE_TOKENS",
    "NODE_RETRY_ATTEMPTS",
    "PLAN_PROMPT",
    "PLAN_TOKENS",
    "REVIEW_PROMPT",
    "REVIEW_TOKENS",
    "REVIEW_VERDICTS",
    "REVISE_PROMPT",
    "REVISE_TOKENS",
    "SESSION_TOKENS_STATE",
    "SPECIALISTS",
    "SUB_STEPS",
    "SUB_TOKENS",
    "TOTAL_SECONDS",
    "Result",
    "ToolWrapperSpec",
    "_handoff_prefix",
    "_order_dag",
    "context_cache_config",
    "context_cache_enabled",
    "enabled",
    "final_text",
    "helper_error_callback",
    "helper_model_callback",
    "helpers_sequential",
    "is_simple_direct_prompt",
    "load_adk",
    "make_tools",
    "parse_plan",
    "parse_review",
    "plan_waves",
    "review_enabled",
    "run",
    "run_agent",
    "run_agent_async",
    "stop_model_callback",
    "token_cap_callbacks",
    "with_pending",
    "workflow_root",
]
