"""Typed custom tools on official ADK FunctionTool, sharing Dua safety boundaries.

Only server-configured Python modules are loaded; no HTTP request may supply code,
module names, credentials or endpoints. Write tools always use owner approval.
"""
import functools
import importlib
import inspect
import json
import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any


@functools.lru_cache(maxsize=256)
def _tool_schema(function):
    from pydantic import ConfigDict, create_model
    fields = {}
    signature = inspect.signature(function)
    for name, parameter in signature.parameters.items():
        if parameter.kind not in (parameter.POSITIONAL_OR_KEYWORD, parameter.KEYWORD_ONLY) or parameter.annotation is inspect.Parameter.empty or name.startswith('_'):
            raise ValueError('Custom tools require explicitly typed JSON parameters')
        fields[name] = (parameter.annotation, ... if parameter.default is inspect.Parameter.empty else parameter.default)
    return create_model('DuaToolArguments', __config__=ConfigDict(extra='forbid', strict=True), **fields)


@dataclass(frozen=True)
class Tool:
    function: Callable[..., Any]
    kind: str = 'research'
    write: bool = False
    limit: int = 3
    revision: str = '1'

    @property
    def name(self):
        return self.function.__name__

    @property
    def identity(self):
        import hashlib
        mod = inspect.getmodule(self.function)
        try:
            if mod is None:
                raise TypeError
            source = inspect.getsource(mod)
        except (OSError, TypeError):
            source = inspect.getsource(self.function)
        return hashlib.sha256((self.revision+'\n'+source).encode()).hexdigest()

    def validate(self, args):
        return _tool_schema(self.function).model_validate(args).model_dump()

    def run(self, args, validated=False):
        if inspect.iscoroutinefunction(self.function):
            raise ValueError('Custom tool functions must be synchronous; Dua supplies bounded worker threads')
        clean = args if validated else self.validate(args)
        result = self.function(**clean)
        encoded = json.dumps(result, allow_nan=False)
        if len(encoded) > 16000:
            raise ValueError('Custom tool response exceeds 16000 characters')
        return result if isinstance(result, dict) else {'result': result}


class Registry:
    def __init__(self, tools=()):
        self.tools = {}
        for tool in tools:
            if not isinstance(tool, Tool) or not callable(tool.function) or inspect.iscoroutinefunction(tool.function) or not re.fullmatch(r'[a-z][a-z0-9_]{0,63}', tool.name) or \
                    tool.kind not in ('research','code','notes','connectors') or not 1 <= tool.limit <= 20 or \
                    not isinstance(tool.revision, str) or not 1 <= len(tool.revision) <= 64:
                raise ValueError('Invalid custom tool registration')
            if tool.name in self.tools:
                raise ValueError('Duplicate custom tool name')
            tool.validate({}) if not inspect.signature(tool.function).parameters else None
            self.tools[tool.name] = tool

    def wrappers(self, kind, call):
        result = []
        sig = inspect.signature(call)
        accepts_validated = 'validated' in sig.parameters or any(
            p.kind == inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
        )
        for spec in self.tools.values():
            if spec.kind != kind:
                continue
            def make(tool):
                @functools.wraps(tool.function)
                async def wrapped(**args):
                    clean = tool.validate(args)
                    if accepts_validated:
                        return await call(tool.name, clean, validated=True)
                    return await call(tool.name, clean)
                wrapped.__signature__ = inspect.signature(tool.function)  # type: ignore[attr-defined]
                return wrapped
            result.append(make(spec))
        return result


@functools.lru_cache(maxsize=32)
def _configured_registry(raw_modules: str) -> Registry:
    from dua_engine.agent import agent_tools, computer_files
    from dua_engine.automation import agent_automation
    from dua_engine.coding import coding_agent
    reserved = {d['name'] for d in agent_tools.BASE_TOOLS + agent_tools.ISSUE_TOOLS + coding_agent.TOOLS}
    reserved |= {'search_documents', 'check_pr_ci'}
    reserved.update(agent_automation.NAMES)
    reserved.update(computer_files.NAMES)
    specs = []
    for path in filter(None, raw_modules.split(',')):
        if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.]*', path):
            raise ValueError('ADK_TOOL_MODULES accepts installed module names only')
        module = importlib.import_module(path)
        specs.extend(module.TOOLS)
    registry = Registry(specs)
    if reserved.intersection(registry.tools):
        raise ValueError('Custom tools cannot replace built-in tools')
    return registry


def configured() -> Registry:
    return _configured_registry(os.environ.get('ADK_TOOL_MODULES', ''))


configured.cache_clear = _configured_registry.cache_clear  # type: ignore[attr-defined]
