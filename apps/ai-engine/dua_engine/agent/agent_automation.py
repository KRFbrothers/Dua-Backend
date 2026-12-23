"""Compatibility alias for ``dua_engine.automation.agent_automation``."""
import sys as _sys
from importlib import import_module as _import_module

_sys.modules[__name__] = _import_module("dua_engine.automation.agent_automation")
