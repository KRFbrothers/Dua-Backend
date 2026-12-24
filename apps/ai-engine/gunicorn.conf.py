"""Gunicorn configuration shared by the container CMD and Procfile."""
import sys
from pathlib import Path

_APP_DIR = str(Path(__file__).resolve().parent)
if _APP_DIR not in sys.path:
    sys.path.insert(0, _APP_DIR)

from adk_server import gunicorn_threads, server_port

bind = f':{server_port()}'
workers = 1
threads = gunicorn_threads()
timeout = 0
