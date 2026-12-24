"""Agent auto-pick, agent suggestions, and quick-reply suggestions orchestration."""
import os
import re


def _engine():
    import app as engine
    return engine


def _suggest_generate(prompt, schema, owner_id=None):
    from dua_engine.agent import agent_suggest
    engine = _engine()
    response = engine.get_model(agent_suggest.SUGGEST_PROMPT).generate_content(
        engine.build_contents([{"role": "user", "text": prompt}], []),
        generation_config={"max_output_tokens": agent_suggest.SUGGEST_TOKENS, "temperature": 0.0, "thinking_level": "low",
                           "response_mime_type": "application/json", "response_schema": schema})
    if owner_id and engine.daily_token_limit() > 0:
        total = getattr(getattr(response, "usage_metadata", None), "total_token_count", None)
        engine.add_tokens(owner_id, total if isinstance(total, int) else 0)
    return engine.chunk_text(response)


def _auto_agent_on(owner):
    """`agentAuto: true` with at least one agent to choose from, and DUA_DISABLE_AUTO_AGENT off."""
    import kill_switches
    owner = owner or {}
    return bool(owner.get("auto_agent") and owner.get("suggest_agents")) and not kill_switches.auto_agent_disabled()


def _auto_model(system):
    """AUTO_AGENT_MODEL (a smaller, faster Gemini model for the choice only), read per call. Unset or malformed:
    VERTEX_MODEL. A model missing in this project falls back to VERTEX_MODEL too."""
    engine = _engine()
    name = os.environ.get("AUTO_AGENT_MODEL", "").strip()
    if not re.fullmatch(r"gemini-[A-Za-z0-9._-]{1,100}", name) or name == engine.MODEL_NAME:
        return engine.get_model(system)
    return engine.GenaiModel(system, name, fallback=engine.MODEL_NAME)


def _auto_generate(trace):
    """The auto agent's model call. With a trace its tokens count in the daily limit like every other call."""
    engine = _engine()

    def generate(prompt, schema):
        from dua_engine.agent import agent_suggest
        model = _auto_model(agent_suggest.AUTO_PROMPT)
        if trace is not None:
            from dua_engine.agent.agent_observability import ObservedModel
            model = ObservedModel(model, trace)
        return engine.chunk_text(model.generate_content(
            engine.build_contents([{"role": "user", "text": prompt}], []),
            generation_config={"max_output_tokens": agent_suggest.SUGGEST_TOKENS, "temperature": 0.0, "thinking_level": "low",
                               "response_mime_type": "application/json", "response_schema": schema}))
    return generate


def _start_auto_pick(messages, owner, trace):
    """The running choice for this turn, or None when it is clearly not needed (Dua AI answers, no wait).

    A Memory/Recall chip always stays with Dua AI. So does a new coding request; after an agent's reply the same
    words ("isko fix karo") may be about that reply, so then the choice still runs."""
    if owner.get("adk_resume") or not _auto_agent_on(owner) or owner.get("context_actions"):
        return None
    from dua_engine.agent import agent_suggest
    engine = _engine()
    text, previous = engine.last_user_text(messages), owner.get("previous_agent")
    if not any(a["id"] == previous for a in owner["suggest_agents"]):
        previous = None
    quick = agent_suggest.shortcut(text, previous)
    if (quick is not None and quick[1] is None) or (previous is None and engine._CODING_WORDS.search(text)):
        return None
    return agent_suggest.AutoPick(messages, owner["suggest_agents"], previous, _auto_generate(trace),
                                  lambda agent_id: agent_suggest.load_own_agent(owner.get("id"), owner.get("token"), agent_id))


def _with_agent_suggestion(produce, messages, owner):
    """#3: Dua AI may suggest one of the user's own agents (agent_suggest.py). A resumed run never does."""
    owner = owner or {}
    if owner.get("adk_resume") or not owner.get("suggest_agents"):
        return produce
    from dua_engine.agent import agent_suggest
    engine = _engine()
    return agent_suggest.with_suggestion(produce, engine.last_user_text(messages), owner["suggest_agents"],
                                         lambda prompt, schema: _suggest_generate(prompt, schema, owner.get("id")),
                                         log=engine.app.logger.warning)


def _reply_generate(prompt, schema):
    from dua_engine.agent import reply_suggest
    engine = _engine()
    response = engine.get_model(reply_suggest.SUGGEST_PROMPT).generate_content(
        engine.build_contents([{"role": "user", "text": prompt}], []),
        generation_config={"max_output_tokens": reply_suggest.SUGGEST_TOKENS, "temperature": 0.3, "thinking_level": "low",
                           "response_mime_type": "application/json", "response_schema": schema})
    return engine.chunk_text(response)


def _with_reply_suggestions(produce, messages, owner):
    """Duet quick replies: up to three short replies under Dua AI's answer (reply_suggest.py), only when the
    client asked (`replySuggestions: true`). A resumed run never adds them; DUA_DISABLE_REPLY_SUGGESTIONS stops
    the call."""
    import kill_switches
    owner = owner or {}
    if not owner.get("reply_suggestions") or owner.get("adk_resume") or kill_switches.reply_suggestions_disabled():
        return produce
    from dua_engine.agent import reply_suggest
    engine = _engine()
    return reply_suggest.with_reply_suggestions(produce, engine.last_user_text(messages), _reply_generate,
                                                engine.chunk_text, log=engine.app.logger.warning)
