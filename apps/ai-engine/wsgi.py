"""Gunicorn entry point: the Flask engine wrapped with UI CORS middleware."""
from env_config import production, validate_production_config


def validate_engine_preflight():
    """Run adapter, toolkit, and production PostgreSQL checks once inside the Gunicorn worker."""
    from dua_engine.agent import agent_models, agent_store, agent_toolkit

    agent_models.check_adapters()
    agent_toolkit.configured()
    db_url = agent_store.database_url()
    if production() and db_url:
        from sqlalchemy.engine import make_url

        if make_url(db_url).get_backend_name() != 'postgresql':
            raise ValueError('Production persistence requires external PostgreSQL, not temporary SQLite storage')
        if not agent_store.status()['ready']:
            raise ValueError('ADK storage is not initialized; run the migration command before rollout')


# Fail fast before the app is built: a production revision missing its session DB or owner
# lock must not start and take traffic. A no-op unless ADK_PRODUCTION is truthy or K_SERVICE is set, so tests
# that import this module (without those variables) are unaffected.
validate_production_config()
validate_engine_preflight()

from app import app

# Phase 3 items 8.1, 8.2: /healthz (liveness) and /readyz (readiness).
# Registered here because gunicorn loads `wsgi:app` directly via
# `gunicorn --config gunicorn.conf.py wsgi:app`, so this is the production entry
# point. `/` is left exactly as it was, because the app reads its capability
# flags from there.
from dua_engine.health import health as health_blueprint
from web_cors import CorsMiddleware

app.register_blueprint(health_blueprint)

app.wsgi_app = CorsMiddleware(app.wsgi_app)

if production():
    from dua_engine.agent import agent_store

    agent_store.warm_up()
