"""Safe integer settings from environment variables (no imports from other engine modules)."""
import os
import sys


def env_int(name, default):
    """int(os.environ[name]); blank or missing gives default, an invalid value warns once and gives default."""
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        return int(raw)
    except ValueError:
        print(f"warning: {name} is not a whole number; using {default}", file=sys.stderr)
        return default


_TRUTHY = ("1", "true", "yes", "on")


def _present(name):
    return bool(str(os.environ.get(name, "")).strip())


def production():
    """True when ADK_PRODUCTION is 1/true/yes/on (case/whitespace ignored) or Cloud Run K_SERVICE is non-empty."""
    return str(os.environ.get("ADK_PRODUCTION", "")).strip().lower() in _TRUTHY or _present("K_SERVICE")


def validate_production_config():
    """Fail fast at production boot. Raises RuntimeError naming missing variables, never their values.

    Off unless ADK_PRODUCTION is truthy or K_SERVICE is set, so local runs and unit tests are unaffected.
    """
    if not production():
        return
    missing = []
    if not _present("ADK_SESSION_DB_URL"):
        missing.append("ADK_SESSION_DB_URL")
    if not (_present("DUA_ALLOWED_EMAIL") or _present("DUA_AI_OWNER_USER_ID")):
        missing.append("DUA_ALLOWED_EMAIL or DUA_AI_OWNER_USER_ID")
    if missing:
        raise RuntimeError("Production configuration is incomplete; set: " + ", ".join(missing))
