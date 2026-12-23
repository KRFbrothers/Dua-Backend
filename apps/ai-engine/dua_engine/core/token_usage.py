"""Daily per-owner token usage accounting (durable SQL with in-memory fallback)."""
import time

from env_config import env_int

TOKEN_LIMIT_MESSAGE = ("Aaj ka Agent limit poora ho gaya hai. Kal phir try karein, ya normal chat use karein.\n\n"
                       "You've reached today's Agent usage limit. Please try again tomorrow or use normal chat.")


def _engine():
    import app as engine
    return engine


def daily_token_limit():
    try:
        return max(0, env_int("AGENT_DAILY_TOKEN_LIMIT", 0))
    except ValueError:
        return 0


def _usage_day():
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 19800))  # IST calendar day


def tokens_used_today(owner_id):
    if not owner_id:
        return 0
    day = _usage_day()
    try:
        from dua_engine.agent import agent_store
        if agent_store.database_url():
            from sqlalchemy import text
            db = agent_store.engine()
            with db.connect() as con:
                val = con.execute(text("SELECT tokens FROM dua_adk.owner_usage WHERE owner = :owner AND day = :day"),
                                  {"owner": str(owner_id), "day": day}).scalar()
                if val is not None:
                    return int(val)
    except Exception:  # noqa: BLE001, S110 - durable counter unavailable: use the in-memory count below
        pass
    engine = _engine()
    with engine._TOKEN_LOCK:
        return engine._TOKEN_USAGE.get((owner_id, day), 0)


def add_tokens(owner_id, tokens):
    if not owner_id or not tokens or tokens <= 0:
        return
    day = _usage_day()
    try:
        from dua_engine.agent import agent_store
        if agent_store.database_url():
            from sqlalchemy import text
            db = agent_store.engine()
            with db.begin() as con:
                con.execute(text("""
                    INSERT INTO dua_adk.owner_usage (owner, day, tokens)
                    VALUES (:owner, :day, :tokens)
                    ON CONFLICT (owner, day) DO UPDATE
                    SET tokens = dua_adk.owner_usage.tokens + EXCLUDED.tokens
                """), {"owner": str(owner_id), "day": day, "tokens": int(tokens)})
                return
    except Exception:  # noqa: BLE001, S110 - durable counter unavailable: keep the in-memory count below
        pass
    engine = _engine()
    with engine._TOKEN_LOCK:
        for key in [k for k in engine._TOKEN_USAGE if k[1] != day]:
            engine._TOKEN_USAGE.pop(key, None)
        engine._TOKEN_USAGE[(owner_id, day)] = engine._TOKEN_USAGE.get((owner_id, day), 0) + int(tokens)


def trace_tokens(trace):
    total = 0
    for row in list(getattr(trace, "calls", []) or []):
        value = row.get("total")
        if value is None:
            value = (row.get("input") or 0) + (row.get("output") or 0)
        total += value or 0
    return total
