"""Gunicorn entry point: the Flask engine wrapped with UI CORS middleware."""
from env_config import validate_production_config

# Fail fast before the app is built: a production revision missing its session DB or owner
# lock must not start and take traffic. A no-op unless ADK_PRODUCTION is truthy, so tests
# that import this module (without that variable) are unaffected.
validate_production_config()

from app import app  # noqa: E402

# Phase 3 items 8.1, 8.2: /healthz (liveness) and /readyz (readiness).
# Registered here because gunicorn loads `wsgi:app` (adk_server.py execs
# `gunicorn ... wsgi:app`), so this is the production entry point. `/` is left
# exactly as it was, because the app reads its capability flags from there.
from dua_engine.health import health as health_blueprint  # noqa: E402
from web_cors import CorsMiddleware  # noqa: E402

app.register_blueprint(health_blueprint)

app.wsgi_app = CorsMiddleware(app.wsgi_app)
