"""Compatibility alias for ``dua_engine.automation.automation_companion``."""
import sys as _sys
from importlib import import_module as _import_module

if __name__ == "__main__":
    _import_module("dua_engine.automation.automation_companion").main()
else:
    _sys.modules[__name__] = _import_module("dua_engine.automation.automation_companion")
