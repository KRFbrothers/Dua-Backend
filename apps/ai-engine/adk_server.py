"""Validated container entry point; shell expansion is not needed for PORT."""
import os
import re
import sys

# Audit M3 (engine concurrency): ENGINE_CONCURRENCY is how many requests one engine instance serves at once.
# Every streamed chat/agent reply holds one thread until it ends (up to AGENT_MAX_SECONDS = 600 s).
# deploy-adk.sh sets ENGINE_CONCURRENCY and the Cloud Run revision concurrency (--concurrency) from the same
# value, so Cloud Run never sends more requests to an instance than that, and extra requests start another
# instance instead of queueing inside.
DEFAULT_THREADS = 8
# Cloud Run's startup and liveness probes (GET /healthz) do not count toward --concurrency but are served by
# the same gunicorn threads. Without spare threads, ENGINE_CONCURRENCY long streams would starve the probe,
# the liveness check would fail and Cloud Run would restart the instance, cutting every reply in flight.
PROBE_HEADROOM_THREADS = 2


def server_threads(env=None):
    env = os.environ if env is None else env
    raw = str(env.get('ENGINE_CONCURRENCY', '')).strip() or str(DEFAULT_THREADS)
    # Same rule as deploy-adk.sh: ASCII digits, no leading zero, 1 to 1000.
    if not re.fullmatch(r'[1-9][0-9]{0,3}', raw, re.ASCII) or int(raw) > 1000:
        raise ValueError('ENGINE_CONCURRENCY must be a whole number from 1 to 1000')
    return int(raw)


def gunicorn_threads(env=None):
    return server_threads(env) + PROBE_HEADROOM_THREADS


def main():
    from dua_engine.agent import agent_models, agent_store, agent_toolkit
    agent_models.check_adapters()
    agent_toolkit.configured()
    port=int(os.environ.get('PORT','8080'))
    if not 1<=port<=65535:raise ValueError('Invalid PORT')
    if (os.environ.get('K_SERVICE') or os.environ.get('ADK_PRODUCTION')=='1') and agent_store.database_url():
        from sqlalchemy.engine import make_url
        if make_url(agent_store.database_url()).get_backend_name()!='postgresql':
            raise ValueError('Production persistence requires external PostgreSQL, not temporary SQLite storage')
        if not agent_store.status()['ready']:
            raise ValueError('ADK storage is not initialized; run the migration command before rollout')
    os.execvp('gunicorn',['gunicorn','--bind',f':{port}','--workers','1','--threads',str(gunicorn_threads()),'--timeout','0','wsgi:app'])


if __name__=='__main__':
    try:main()
    except Exception as error:  # noqa: BLE001 - top-level startup boundary must never leak config or DB URLs
        print('ADK startup failed ('+type(error).__name__+'); check server configuration.',file=sys.stderr)
        raise SystemExit(1)
