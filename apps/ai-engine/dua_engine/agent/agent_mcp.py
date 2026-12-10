"""Opt-in MCP (Model Context Protocol) bridge on top of the custom-tool registry.

Enable with ADK_TOOL_MODULES=dua_engine.agent.agent_mcp and a server-side
ADK_MCP_SERVERS JSON object, for example:
  {"files": {"command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/data"],
             "allow": ["read_file"], "write": ["write_file"], "env": {"KEY": "value"}},
   "notion": {"url": "https://mcp.example.com/mcp", "kind": "connectors",
              "headers": {"Authorization": "Bearer ..."},
              "allow": ["search_pages"], "write": ["create_page"]}}
Transport is ADK's native McpToolset (google-adk[mcp]): StdioConnectionParams for "command" servers and
StreamableHTTPConnectionParams for "url" servers. A url must pass _check_https_url and resolve to a public IP
(agent_tools.public_ips); the HTTP client then connects only to that pinned IP and follows no redirects.
MCP_TIMEOUT_SECONDS (default 10) bounds connect and each request/stream read; every operation also has an
overall deadline. Each operation opens a short-lived toolset and always closes it.

Every exposed tool must be named in that server's "allow" (read-only, runs immediately) or "write" list (never
runs in the agent loop; stored for owner approval and executed only after the owner approves in the app); the
toolset's tool_filter is exactly allow + write. A tool whose MCP annotations say destructiveHint=true is treated as
a write tool even when it is listed under "allow". Nothing is exposed by default and no HTTP request can add
servers, commands, URLs or credentials.

Tool poisoning and rug-pull defence: at discovery a tool whose description or input-schema text is over 2000
characters, carries an injection pattern or an UNTRUSTED_DATA marker (agent_safety.audit_tool_metadata) is not
exposed. Each exposed tool is bound to a SHA-256 manifest of (server target, tool name, description, inputSchema,
annotations); write approvals carry that hash (Tool.revision), and every call re-reads the live tool and refuses
to run when its manifest changed. A per-server circuit breaker (McpCircuitBreaker) fails fast while a server keeps
failing. DUA_DISABLE_MCP (kill_switches.mcp_disabled) stops every call before any connection is opened.

google.adk.tools.mcp_tool and mcp are imported lazily inside the builders, so this module imports in the
Flask-only test venv.
"""
import asyncio
import collections
import concurrent.futures
import hashlib
import inspect
import json
import os
import re
import socket
import sys
import threading
import time
from urllib.parse import urlsplit

from dua_engine.agent.agent_toolkit import Tool

DEFAULT_TIMEOUT_SECONDS = 10
MAX_RESULT_CHARS = 15000
ALLOWED_KINDS = ('research', 'code', 'notes', 'connectors')
_TYPES = {'string': str, 'integer': int, 'number': float, 'boolean': bool, 'array': list, 'object': dict}
CIRCUIT_OPEN = 'MCP server temporarily unavailable (circuit open).'
MANIFEST_CHANGED = ('MCP tool definition changed since it was registered or approved. Nothing was executed; '
                    'ask the agent again so the owner can review the new tool.')


class McpError(Exception):
    pass


def timeout_seconds():
    """MCP_TIMEOUT_SECONDS: connect and per-request/stream-read timeout, 1..120 seconds (default 10)."""
    raw = os.environ.get('MCP_TIMEOUT_SECONDS', '').strip()
    if not raw:
        return DEFAULT_TIMEOUT_SECONDS
    if not re.fullmatch(r'[0-9]{1,3}', raw) or not 1 <= int(raw) <= 120:
        raise ValueError('MCP_TIMEOUT_SECONDS must be a whole number of seconds from 1 to 120')
    return int(raw)


class McpCircuitBreaker:
    """Thread-safe per-server circuit breaker.

    Opens a server's circuit for `cooldown` seconds after `consecutive` failures in a row, or when at least
    `min_calls` of the last `window` calls are recorded and half or more of them failed. While open, allow() is
    False (callers fail fast without connecting). After the cooldown exactly one half-open probe is allowed: success
    closes the circuit and clears its history, failure opens it again for another cooldown."""

    def __init__(self, window=10, min_calls=4, failure_rate=0.5, consecutive=3, cooldown=30.0, clock=time.monotonic):
        self.window, self.min_calls, self.failure_rate = window, min_calls, failure_rate
        self.consecutive, self.cooldown, self.clock = consecutive, cooldown, clock
        self._lock = threading.Lock()
        self._calls = {}
        self._streak = {}
        self._opened = {}
        self._probing = set()

    def state(self, key):
        with self._lock:
            return self._state(key)

    def _state(self, key):
        if key in self._probing:
            return 'half_open'
        opened = self._opened.get(key)
        if opened is None:
            return 'closed'
        return 'open' if self.clock() - opened < self.cooldown else 'half_open'

    def allow(self, key):
        """True when a call may connect now. In half-open state only the first caller gets the probe."""
        with self._lock:
            state = self._state(key)
            if state == 'closed':
                return True
            if state == 'open' or key in self._probing:
                return False
            self._probing.add(key)
            return True

    def success(self, key):
        with self._lock:
            if key in self._probing or key in self._opened:
                self._probing.discard(key)
                self._opened.pop(key, None)
                self._calls.pop(key, None)
                self._streak.pop(key, None)
                return
            self._record(key, True)

    def failure(self, key):
        with self._lock:
            if key in self._probing:
                self._probing.discard(key)
                self._opened[key] = self.clock()
                return
            self._record(key, False)
            calls = self._calls[key]
            failed = sum(1 for ok in calls if not ok)
            if self._streak.get(key, 0) >= self.consecutive or (
                    len(calls) >= self.min_calls and failed / len(calls) >= self.failure_rate):
                self._opened[key] = self.clock()
                self._calls.pop(key, None)
                self._streak.pop(key, None)

    def _record(self, key, ok):
        self._calls.setdefault(key, collections.deque(maxlen=self.window)).append(ok)
        self._streak[key] = 0 if ok else self._streak.get(key, 0) + 1

    def reset(self):
        with self._lock:
            self._calls.clear()
            self._streak.clear()
            self._opened.clear()
            self._probing.clear()


BREAKER = McpCircuitBreaker()


def _check_https_url(raw):
    parts = urlsplit(str(raw or '').strip())
    if parts.scheme != 'https' or not parts.hostname or parts.username is not None or parts.password is not None or parts.fragment:
        raise ValueError('MCP server url must be a valid https URL without credentials or fragment')
    try:
        port = parts.port or 443
    except ValueError as exc:
        raise ValueError('MCP server url has an invalid port') from exc
    if port != 443:
        raise ValueError('MCP server url must use HTTPS port 443')
    host = parts.hostname.rstrip('.').lower()
    if host == 'localhost' or host.endswith(('.localhost', '.internal', '.local')) or host == 'metadata.google.internal':
        raise ValueError('MCP server url cannot target local or internal hosts')
    return parts, host, port


def _pinned_backend(host, ip, inner=None):
    """httpcore2 network backend that connects every TCP stream for `host` to the pre-checked public `ip`. TLS still
    verifies the certificate for `host` (SNI uses the request host), so DNS rebinding cannot move the connection."""
    import httpcore2

    class PinnedBackend(httpcore2.AsyncNetworkBackend):
        def __init__(self):
            self.inner = inner or httpcore2.AnyIOBackend()

        async def connect_tcp(self, connect_host, port, timeout=None, local_address=None, socket_options=None):
            if str(connect_host).rstrip('.').lower() != host:
                raise McpError('MCP HTTP connection to an unexpected host was refused')
            return await self.inner.connect_tcp(ip, port, timeout=timeout, local_address=local_address,
                                                socket_options=socket_options)

        async def connect_unix_socket(self, path, timeout=None, socket_options=None):
            raise McpError('MCP HTTP unix sockets are not allowed')

        async def sleep(self, seconds):
            await self.inner.sleep(seconds)

    return PinnedBackend()


async def _refuse_redirect(response):
    if 300 <= response.status_code < 400:
        raise McpError('MCP server redirects are not allowed')


def pinned_client_factory(host, ip):
    """httpx_client_factory for StreamableHTTPConnectionParams: no proxy from the environment, no redirects
    (max_redirects=0 plus a response hook), and every connection pinned to the checked public IP."""
    def factory(headers=None, timeout=None, auth=None):
        import httpcore2
        import httpx2
        transport = httpx2.AsyncHTTPTransport(trust_env=False)
        transport._pool = httpcore2.AsyncConnectionPool(ssl_context=httpx2.create_ssl_context(),
                                                        network_backend=_pinned_backend(host, ip))
        kwargs = {'transport': transport, 'trust_env': False, 'follow_redirects': False, 'max_redirects': 0,
                  'event_hooks': {'response': [_refuse_redirect]}}
        if headers is not None:
            kwargs['headers'] = headers
        if timeout is not None:
            kwargs['timeout'] = timeout
        if auth is not None:
            kwargs['auth'] = auth
        return httpx2.AsyncClient(**kwargs)
    return factory


def connection_params(config, timeout=None, resolver=socket.getaddrinfo):
    """ADK McpToolset connection params for one parsed server config. URL servers are SSRF-checked first."""
    from google.adk.tools.mcp_tool import StdioConnectionParams, StreamableHTTPConnectionParams
    from mcp import StdioServerParameters

    from dua_engine.agent import agent_tools
    timeout = timeout_seconds() if timeout is None else timeout
    if config.get('url'):
        try:
            _, host, _ = _check_https_url(config['url'])
            ip = agent_tools.public_ips(host, resolver)[0]
        except (ValueError, agent_tools.FetchError) as exc:
            raise McpError(str(exc)) from exc
        return StreamableHTTPConnectionParams(url=config['url'], headers=dict(config.get('headers') or {}),
                                              timeout=timeout, sse_read_timeout=timeout, terminate_on_close=True,
                                              httpx_client_factory=pinned_client_factory(host, ip))
    command = list(config['command'])
    return StdioConnectionParams(server_params=StdioServerParameters(command=command[0], args=command[1:],
                                                                     env=dict(config.get('env') or {}) or None),
                                 timeout=timeout)


def tool_names(config):
    return list(config['allow']) + list(config.get('write', []))


async def _with_toolset(config, timeout, work, errlog, resolver=socket.getaddrinfo):
    """Opens a short-lived McpToolset limited to allow + write, runs work(toolset) under an overall deadline and
    always closes it."""
    from google.adk.tools.mcp_tool import McpToolset
    params = connection_params(config, timeout, resolver)
    toolset = McpToolset(connection_params=params, tool_filter=tool_names(config), errlog=errlog)
    try:
        return await asyncio.wait_for(work(toolset), timeout=timeout * 3)
    finally:
        await toolset.close()


def operate(config, timeout, work):
    """Synchronous entry point: one McpToolset operation. Server stderr goes to /dev/null (never logged)."""
    with open(os.devnull, 'w', encoding='utf-8') as errlog:
        return _run(lambda: _with_toolset(config, timeout, work, errlog))


def _run(factory):
    """Runs the coroutine factory() to completion from synchronous code, also when this thread has a running loop."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(factory())
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(lambda: asyncio.run(factory())).result()


def tool_spec(mcp_tool):
    """Plain dict (name, description, inputSchema, annotations) of an ADK McpTool's raw MCP tool."""
    from google.adk.tools.mcp_tool.mcp_tool import _dump_mcp_model
    raw = _dump_mcp_model(mcp_tool.raw_mcp_tool)
    return {'name': raw.get('name'), 'description': raw.get('description') or '',
            'inputSchema': raw.get('inputSchema') or {}, 'annotations': raw.get('annotations') or {}}


def target_of(config):
    return config.get('command') or config.get('url')


def manifest_hash(target, spec):
    """Canonical SHA-256 over (server target, tool name, description, inputSchema, annotations)."""
    material = [target, spec.get('name'), spec.get('description') or '', spec.get('inputSchema') or {},
                spec.get('annotations') or {}]
    return hashlib.sha256(json.dumps(material, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
                                     default=str).encode('utf-8')).hexdigest()


def is_destructive(spec):
    annotations = spec.get('annotations') or {}
    # Fail closed: anything but an explicit false/absent hint counts as destructive.
    return isinstance(annotations, dict) and annotations.get('destructiveHint') not in (None, False)


async def _list(toolset):
    return {spec['name']: spec for spec in (tool_spec(t) for t in await toolset.get_tools())}


def _call_remote(config, remote, manifest, args, timeout):
    async def work(toolset):
        live = {t.name: t for t in await toolset.get_tools()}
        tool = live.get(remote)
        if tool is None or manifest_hash(target_of(config), tool_spec(tool)) != manifest:
            return None
        return await tool._run_async_impl(args=args, tool_context=None, credential=None)  # pyright: ignore[reportArgumentType]
    return operate(config, timeout, work)


def parse_servers(raw):
    if not raw:
        return {}
    config = json.loads(raw)
    if not isinstance(config, dict):
        raise ValueError('ADK_MCP_SERVERS must be a JSON object')  # noqa: TRY004 - callers handle ValueError
    for name, server in config.items():
        if not re.fullmatch(r'[a-z][a-z0-9]{0,15}', name or ''):
            raise ValueError('MCP server names must be lowercase letters and digits, max 16 characters')
        if not isinstance(server, dict):
            raise ValueError('MCP server entry must be an object')  # noqa: TRY004 - callers handle ValueError
        command = server.get('command')
        url = server.get('url')
        if bool(command is not None) == bool(url is not None):
            raise ValueError('MCP server must configure exactly one of command or url')
        if command is not None:
            if not isinstance(command, list) or not command or not all(isinstance(c, str) and c for c in command):
                raise ValueError('MCP server command must be a non-empty list of strings')
            if not isinstance(server.get('env', {}), dict):
                raise ValueError('MCP server env must be an object')
        else:
            if not isinstance(url, str) or not url.strip():
                raise ValueError('MCP server url must be a non-empty string')
            _check_https_url(url)
            headers = server.get('headers', {})
            if not isinstance(headers, dict) or any(
                not isinstance(k, str) or not isinstance(v, str) or not k.strip() or re.search(r'[\r\n\x00]', k + v)
                for k, v in headers.items()
            ):
                raise ValueError('MCP server headers must be a map of safe strings')
        kind = server.get('kind', 'research')
        if kind not in ALLOWED_KINDS:
            raise ValueError('MCP server kind must be one of: ' + ', '.join(ALLOWED_KINDS))
        allow = server.get('allow')
        write = server.get('write', [])
        if not isinstance(allow, list) or not all(isinstance(a, str) for a in allow):
            raise ValueError('MCP server needs an explicit allow list of tool names')
        if not isinstance(write, list) or not all(isinstance(a, str) for a in write):
            raise ValueError('MCP server write list must contain tool names')
        if set(allow) & set(write):
            raise ValueError('A tool cannot be both read-only and write')
    return config


def local_name(server, tool):
    return re.sub(r'[^a-z0-9_]', '_', ('mcp_' + server + '_' + tool).lower())[:64]


def build_tool(server, config, spec, timeout=None, write=False, breaker=None):
    remote = spec['name']
    schema = spec.get('inputSchema') or {}
    required = set(schema.get('required', []))
    parameters = []
    for key, prop in (schema.get('properties') or {}).items():
        if not re.fullmatch(r'[a-z][A-Za-z0-9_]*', key):
            raise ValueError('Unsupported MCP parameter name: ' + key)
        kind = _TYPES.get(str((prop or {}).get('type')), str)
        default = inspect.Parameter.empty if key in required else None
        parameters.append(inspect.Parameter(key, inspect.Parameter.KEYWORD_ONLY, default=default,
                                            annotation=kind if key in required else kind | None))
    write = bool(write or is_destructive(spec))  # destructiveHint: fail closed to owner approval
    manifest = manifest_hash(target_of(config), spec)

    def call(**args):
        import kill_switches
        if kill_switches.mcp_disabled():
            # DUA_DISABLE_MCP: checked on every call, so flipping it needs no redeploy of the tool list.
            return {'error': kill_switches.MCP_PAUSED}
        circuit = breaker or BREAKER
        if not circuit.allow(server):
            return {'error': CIRCUIT_OPEN}
        try:
            result = _call_remote(config, remote, manifest, {k: v for k, v in args.items() if v is not None},
                                  timeout_seconds() if timeout is None else timeout)
        except Exception as exc:
            circuit.failure(server)
            raise McpError(f'MCP server {server} call failed ({type(exc).__name__})') from exc
        if result is None:
            circuit.failure(server)
            print(f'[dua-agent] mcp manifest changed: server={server} tool={remote}', file=sys.stderr)
            return {'error': MANIFEST_CHANGED}
        circuit.success(server)
        text = '\n'.join(part.get('text', '') for part in result.get('content', [])
                         if isinstance(part, dict) and part.get('type') == 'text')
        if result.get('isError'):
            raise McpError('MCP tool failed: ' + text[:300])
        return {'result': text[:MAX_RESULT_CHARS]}

    call.__name__ = local_name(server, remote)
    call.__doc__ = (spec.get('description') or remote)[:500]
    call.__signature__ = inspect.Signature(sorted(parameters, key=lambda p: p.default is not inspect.Parameter.empty))
    return Tool(call, kind=config.get('kind', 'research'), write=write, limit=2 if write else 5,
                revision='mcp-' + manifest[:56])


def discover(servers, timeout=None, breaker=None):
    """Lists each server once through McpToolset and builds a Tool for every allowed tool whose metadata passes
    agent_safety.audit_tool_metadata. A configured tool the server does not provide fails closed (ValueError)."""
    from dua_engine.agent import agent_safety
    tools = []
    timeout = timeout_seconds() if timeout is None else timeout
    for server, config in servers.items():
        circuit = breaker or BREAKER
        try:
            found = operate(config, timeout, _list)
        except Exception as exc:
            circuit.failure(server)
            raise McpError(f'MCP server {server} tool discovery failed ({type(exc).__name__})') from exc
        circuit.success(server)
        names = tool_names(config)
        missing = set(names) - set(found)
        if missing:
            raise ValueError(f"MCP server {server} does not provide allowed tools: {', '.join(sorted(missing))}")
        for name in names:
            spec = found[name]
            reasons = agent_safety.audit_tool_metadata(spec['description'], spec['inputSchema'])
            if reasons:
                # Ids only: the poisoned text itself is never logged.
                print(f"[dua-agent] mcp tool rejected: server={server} tool={name} reasons={','.join(reasons)}",
                      file=sys.stderr)
                continue
            tools.append(build_tool(server, config, spec, timeout, write=name in config.get('write', []),
                                    breaker=breaker))
    return tools


TOOLS = discover(parse_servers(os.environ.get('ADK_MCP_SERVERS', '')))
