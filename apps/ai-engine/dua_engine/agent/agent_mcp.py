"""Opt-in MCP (Model Context Protocol) bridge on top of the custom-tool registry.

Enable with ADK_TOOL_MODULES=dua_engine.agent.agent_mcp and a server-side
ADK_MCP_SERVERS JSON object, for example:
  {"files": {"command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/data"],
             "allow": ["read_file"], "write": ["write_file"], "env": {"KEY": "value"}},
   "notion": {"url": "https://mcp.example.com/mcp", "kind": "connectors",
              "headers": {"Authorization": "Bearer ..."},
              "allow": ["search_pages"], "write": ["create_page"]}}
Stdio ("command") and SSRF-checked HTTPS JSON-RPC/Streamable HTTP ("url") servers
configured by the operator are supported. Every exposed tool must be named in that
server's "allow" (read-only, runs immediately) or "write" list (never runs in the
agent loop; stored for owner approval and executed only after the owner approves in
the app). Nothing is exposed by default and no HTTP request can add servers,
commands, URLs or credentials. A write approval is bound to a fingerprint of the
server target, tool name and input schema, so changing any of them voids it.
"""
import hashlib
import http.client
import inspect
import json
import os
import re
import socket
import subprocess
import threading
import time
from urllib.parse import urlsplit

from dua_engine.agent.agent_toolkit import Tool

PROTOCOL_VERSION = '2024-11-05'
TIMEOUT_SECONDS = 30
MAX_LINE = 1_000_000
MAX_HTTP_BYTES = 2 * 1024 * 1024
ALLOWED_KINDS = ('research', 'code', 'notes', 'connectors')
_TYPES = {'string': str, 'integer': int, 'number': float, 'boolean': bool, 'array': list, 'object': dict}


class McpError(Exception):
    pass


class StdioClient:
    """Short-lived JSON-RPC session: one subprocess per operation, always cleaned up."""

    def __init__(self, command, env=None, timeout=TIMEOUT_SECONDS):
        self.command, self.env, self.timeout = command, env or {}, timeout
        self.proc, self.next_id = None, 0

    def __enter__(self):
        env = {k: v for k, v in os.environ.items() if k in ('PATH', 'HOME', 'LANG', 'TMPDIR')}
        env.update(self.env)
        self.deadline = time.monotonic() + self.timeout
        self.proc = subprocess.Popen(self.command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.DEVNULL, env=env, text=True, bufsize=1)
        self.timer = threading.Timer(self.timeout, self.proc.kill)
        self.timer.start()
        self.request('initialize', {'protocolVersion': PROTOCOL_VERSION, 'capabilities': {},
                                    'clientInfo': {'name': 'dua-ai', 'version': '1'}})
        self.send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        return self

    def _pipes(self):
        """The running process and its pipes (always set by __enter__, which opens both with PIPE)."""
        proc = self.proc
        if proc is None or proc.stdin is None or proc.stdout is None:
            raise McpError('MCP server is not running')
        return proc, proc.stdin, proc.stdout

    def __exit__(self, *exc):
        self.timer.cancel()
        proc, stdin, stdout = self._pipes()
        try:
            stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        stdout.close()

    def send(self, message):
        _, stdin, _ = self._pipes()
        try:
            stdin.write(json.dumps(message) + '\n')
            stdin.flush()
        except (OSError, ValueError) as exc:
            raise McpError('MCP server closed the connection') from exc

    def request(self, method, params=None):
        self.next_id += 1
        ident = self.next_id
        self.send({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params or {}})
        while True:
            line = self._pipes()[2].readline(MAX_LINE)
            if not line:
                raise McpError('MCP server closed the connection or timed out')
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if not isinstance(message, dict) or message.get('id') != ident or 'method' in message:
                continue
            if 'error' in message:
                raise McpError('MCP error: ' + str((message['error'] or {}).get('message', 'unknown'))[:300])
            return message.get('result') or {}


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


def _decode_http_rpc(raw, content_type, ident):
    text = raw.decode('utf-8', errors='replace')
    if 'text/event-stream' in (content_type or '').lower():
        for line in text.splitlines():
            if not line.startswith('data:'):
                continue
            payload = line[5:].strip()
            if not payload or payload == '[DONE]':
                continue
            try:
                message = json.loads(payload)
            except ValueError:
                continue
            if isinstance(message, dict) and message.get('id') == ident and 'method' not in message:
                return message
        raise McpError('MCP server stream did not return a matching JSON-RPC response')
    try:
        message = json.loads(text)
    except ValueError as exc:
        raise McpError('MCP server returned invalid JSON') from exc
    if isinstance(message, list):
        message = next((m for m in message if isinstance(m, dict) and m.get('id') == ident and 'method' not in m), None)
    if not isinstance(message, dict) or message.get('id') != ident or 'method' in message:
        raise McpError('MCP server did not return a matching JSON-RPC response')
    return message


class HttpClient:
    """Short-lived HTTPS JSON-RPC / Streamable HTTP MCP client with SSRF pinning and no redirects."""

    def __init__(self, url, headers=None, timeout=TIMEOUT_SECONDS, connect=None, resolver=socket.getaddrinfo):
        self.url, self.headers, self.timeout = url, dict(headers or {}), timeout
        self.connect, self.resolver = connect, resolver
        self.next_id, self.session_id = 0, None

    def __enter__(self):
        self.request('initialize', {'protocolVersion': PROTOCOL_VERSION, 'capabilities': {},
                                    'clientInfo': {'name': 'dua-ai', 'version': '1'}})
        self.send({'jsonrpc': '2.0', 'method': 'notifications/initialized'})
        return self

    def __exit__(self, *exc):
        return False

    def _post(self, payload):
        from dua_engine.agent import agent_tools
        try:
            parts, host, port = _check_https_url(self.url)
            ip = agent_tools.public_ips(host, self.resolver)[0]
        except (ValueError, agent_tools.FetchError) as exc:
            raise McpError(str(exc)) from exc
        connector = self.connect or (lambda h, i, p, t: agent_tools._PinnedHTTPS(h, i, p, t))
        conn = connector(host, ip, port, self.timeout)
        path = (parts.path or '/') + (('?' + parts.query) if parts.query else '')
        req_headers = {
            'Host': parts.netloc,
            'Content-Type': 'application/json',
            'Accept': 'application/json, text/event-stream',
            'MCP-Protocol-Version': PROTOCOL_VERSION,
            **self.headers,
        }
        if self.session_id:
            req_headers['Mcp-Session-Id'] = self.session_id
        try:
            conn.request('POST', path, body=json.dumps(payload).encode('utf-8'), headers=req_headers)
            response = conn.getresponse()
            if response.status in (301, 302, 303, 307, 308):
                raise McpError('MCP server redirects are not allowed')
            session = response.getheader('Mcp-Session-Id')
            if session and len(session) <= 256 and not re.search(r'[\r\n\x00]', session):
                self.session_id = session
            body = response.read(MAX_HTTP_BYTES + 1)
            if len(body) > MAX_HTTP_BYTES:
                raise McpError('MCP server response exceeded size limit')
            return response.status, response.getheader('Content-Type') or '', body
        except McpError:
            raise
        except (OSError, http.client.HTTPException, LookupError) as exc:
            raise McpError('MCP HTTP server connection failed') from exc
        finally:
            conn.close()

    def send(self, message):
        status, _, _ = self._post(message)
        if status >= 400:
            raise McpError(f'MCP HTTP server returned status {status}')

    def request(self, method, params=None):
        self.next_id += 1
        ident = self.next_id
        status, content_type, body = self._post({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params or {}})
        if status < 200 or status >= 300:
            raise McpError(f'MCP HTTP server returned status {status}')
        message = _decode_http_rpc(body, content_type, ident)
        if 'error' in message:
            raise McpError('MCP error: ' + str((message['error'] or {}).get('message', 'unknown'))[:300])
        return message.get('result') or {}


def client_for(config, timeout=TIMEOUT_SECONDS):
    if config.get('url'):
        return HttpClient(config['url'], config.get('headers'), timeout)
    return StdioClient(config['command'], config.get('env'), timeout)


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


def build_tool(server, config, spec, timeout=TIMEOUT_SECONDS, write=False):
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

    def call(**args):
        import kill_switches
        if kill_switches.mcp_disabled():
            # DUA_DISABLE_MCP: checked on every call, so flipping it needs no redeploy of the tool list.
            return {'error': kill_switches.MCP_PAUSED}
        with client_for(config, timeout) as client:
            result = client.request('tools/call', {'name': remote, 'arguments':
                                                   {k: v for k, v in args.items() if v is not None}})
        text = '\n'.join(part.get('text', '') for part in result.get('content', []) if part.get('type') == 'text')
        if result.get('isError'):
            raise McpError('MCP tool failed: ' + text[:300])
        return {'result': text[:15000]}

    call.__name__ = local_name(server, remote)
    call.__doc__ = (spec.get('description') or remote)[:500]
    call.__signature__ = inspect.Signature(sorted(parameters, key=lambda p: p.default is not inspect.Parameter.empty))
    target = config.get('command') or config.get('url')
    fingerprint = hashlib.sha256(json.dumps([target, remote, schema], sort_keys=True).encode()).hexdigest()
    return Tool(call, kind=config.get('kind', 'research'), write=write, limit=2 if write else 5,
                revision='mcp-' + fingerprint[:32])


def discover(servers, timeout=TIMEOUT_SECONDS):
    tools = []
    for server, config in servers.items():
        with client_for(config, timeout) as client:
            listed = client.request('tools/list').get('tools', [])
        found = {spec.get('name'): spec for spec in listed if isinstance(spec, dict)}
        names = list(config['allow']) + list(config.get('write', []))
        missing = set(names) - set(found)
        if missing:
            raise ValueError(f"MCP server {server} does not provide allowed tools: {', '.join(sorted(missing))}")
        tools.extend(build_tool(server, config, found[name], timeout, write=name in config.get('write', []))
                     for name in names)
    return tools


TOOLS = discover(parse_servers(os.environ.get('ADK_MCP_SERVERS', '')))
