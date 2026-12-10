# pyright: reportOptionalMemberAccess=false
import importlib
import json
import sys

import pytest

pydantic = pytest.importorskip('pydantic')

from dua_engine.agent import agent_mcp

FAKE_SERVER = r'''
import json, sys
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m:
        continue
    if m['method'] == 'initialize':
        r = {'protocolVersion': '2024-11-05', 'capabilities': {}, 'serverInfo': {'name': 'fake'}}
    elif m['method'] == 'tools/list':
        r = {'tools': [
            {'name': 'echo', 'description': 'Echo text', 'inputSchema': {'type': 'object',
             'properties': {'text': {'type': 'string'}, 'times': {'type': 'integer'}}, 'required': ['text']}},
            {'name': 'delete_all', 'inputSchema': {'type': 'object', 'properties': {}}}]}
    else:
        a = m['params']['arguments']
        r = {'content': [{'type': 'text', 'text': a['text'] * a.get('times', 1)}]}
        if m['params']['name'] == 'boom':
            r['isError'] = True
    sys.stdout.write(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': r}) + '\n')
    sys.stdout.flush()
'''


@pytest.fixture(autouse=True)
def fresh_modules():
    # Other tests purge dua_engine modules; reload so Tool and Registry come from the same module.
    importlib.reload(agent_mcp)


@pytest.fixture
def servers(tmp_path):
    script = tmp_path / 'fake_mcp.py'
    script.write_text(FAKE_SERVER)
    return {'fake': {'command': [sys.executable, str(script)], 'allow': ['echo']}}


def test_discovers_only_allowed_tools_and_runs_them(servers):
    tools = agent_mcp.discover(servers, timeout=10)
    assert [t.name for t in tools] == ['mcp_fake_echo']
    registry = sys.modules['dua_engine.agent.agent_toolkit'].Registry(tools)
    tool = registry.tools['mcp_fake_echo']
    assert tool.run({'text': 'ab', 'times': 2}) == {'result': 'abab'}
    assert tool.run({'text': 'x'}) == {'result': 'x'}


def test_arguments_are_validated_strictly(servers):
    tool = agent_mcp.discover(servers, timeout=10)[0]
    with pytest.raises(pydantic.ValidationError):
        tool.run({'text': 5})
    with pytest.raises(pydantic.ValidationError):
        tool.run({'text': 'a', 'extra': 1})


def test_missing_allowed_tool_fails_closed(servers):
    servers['fake']['allow'] = ['nope']
    with pytest.raises(ValueError, match='does not provide'):
        agent_mcp.discover(servers, timeout=10)


def test_config_requires_explicit_allow_list_and_command():
    with pytest.raises(ValueError):
        agent_mcp.parse_servers(json.dumps({'a': {'command': ['x']}}))
    with pytest.raises(ValueError):
        agent_mcp.parse_servers(json.dumps({'A': {'command': ['x'], 'allow': []}}))
    with pytest.raises(ValueError):
        agent_mcp.parse_servers(json.dumps({'a': {'command': 'x', 'allow': []}}))
    assert agent_mcp.parse_servers('') == {}


def test_dead_server_reports_error():
    with pytest.raises(agent_mcp.McpError), agent_mcp.StdioClient([sys.executable, '-c', 'pass'], timeout=5):
        pass


def test_write_tools_are_flagged_and_fingerprinted(servers):
    servers['fake']['write'] = ['delete_all']
    tools = {t.name: t for t in agent_mcp.discover(servers, timeout=10)}
    assert tools['mcp_fake_echo'].write is False
    assert tools['mcp_fake_delete_all'].write is True
    assert tools['mcp_fake_delete_all'].limit == 2
    before = tools['mcp_fake_delete_all'].identity
    servers['fake']['command'] = servers['fake']['command'] + ['--other']
    changed = {t.name: t for t in agent_mcp.discover(servers, timeout=10)}
    assert changed['mcp_fake_delete_all'].identity != before


def test_write_config_validation():
    with pytest.raises(ValueError):
        agent_mcp.parse_servers(json.dumps({'a': {'command': ['x'], 'allow': ['t'], 'write': ['t']}}))
    with pytest.raises(ValueError):
        agent_mcp.parse_servers(json.dumps({'a': {'command': ['x'], 'allow': [], 'write': 'x'}}))


def test_http_config_validation():
    ok = agent_mcp.parse_servers(json.dumps({
        'notion': {
            'url': 'https://mcp.example.com/v1',
            'kind': 'connectors',
            'headers': {'Authorization': 'Bearer tok'},
            'allow': ['search_pages'],
            'write': ['create_page'],
        }
    }))
    assert ok['notion']['kind'] == 'connectors'

    bad_configs = [
        {'a': {'url': 'http://mcp.example.com/mcp', 'allow': []}},
        {'a': {'url': 'https://user:pass@mcp.example.com/mcp', 'allow': []}},
        {'a': {'url': 'https://mcp.example.com:8443/mcp', 'allow': []}},
        {'a': {'url': 'https://localhost/mcp', 'allow': []}},
        {'a': {'url': 'https://metadata.google.internal/mcp', 'allow': []}},
        {'a': {'command': ['x'], 'url': 'https://mcp.example.com/mcp', 'allow': []}},
        {'a': {'url': 'https://mcp.example.com/mcp', 'kind': 'invalid', 'allow': []}},
        {'a': {'url': 'https://mcp.example.com/mcp', 'headers': {'X-Bad': 'a\r\nb'}, 'allow': []}},
    ]
    for cfg in bad_configs:
        with pytest.raises(ValueError):
            agent_mcp.parse_servers(json.dumps(cfg))


def _fake_https_connector(responses):
    calls = []

    class FakeResp:
        def __init__(self, status, content_type, body, headers=None):
            self.status = status
            self._ct = content_type
            self._body = body
            self._headers = headers or {}

        def getheader(self, name):
            if name.lower() == 'content-type':
                return self._ct
            for k, v in self._headers.items():
                if k.lower() == name.lower():
                    return v
            return None

        def read(self, limit=None):
            return self._body if limit is None else self._body[:limit]

    class FakeConn:
        def __init__(self, host, ip, port, timeout):
            self.host, self.ip, self.port, self.timeout = host, ip, port, timeout

        def request(self, method, path, body=None, headers=None):
            payload = json.loads(body.decode('utf-8'))
            calls.append({'host': self.host, 'ip': self.ip, 'path': path, 'headers': dict(headers or {}), 'payload': payload})

        def getresponse(self):
            return responses.pop(0)(calls[-1]['payload'])

        def close(self):
            pass

    return FakeConn, calls


def test_http_client_json_and_sse_with_session_and_kind(monkeypatch):
    import socket

    class FakeResp:
        def __init__(self, status, content_type, body, headers=None):
            self.status, self._ct, self._body, self._headers = status, content_type, body, headers or {}

        def getheader(self, name):
            if name.lower() == 'content-type':
                return self._ct
            for k, v in self._headers.items():
                if k.lower() == name.lower():
                    return v
            return None

        def read(self, limit=None):
            return self._body if limit is None else self._body[:limit]

    responses = [
        lambda req: FakeResp(200, 'application/json', json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'protocolVersion': '2024-11-05'}}).encode(), {'Mcp-Session-Id': 'sess-1'}),
        lambda req: FakeResp(202, 'application/json', b''),
        lambda req: FakeResp(200, 'text/event-stream', (
            'event: message\ndata: ' + json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'tools': [
                {'name': 'search_pages', 'description': 'Search docs', 'inputSchema': {'type': 'object', 'properties': {'query': {'type': 'string'}}, 'required': ['query']}},
                {'name': 'create_page', 'description': 'Create doc', 'inputSchema': {'type': 'object', 'properties': {'title': {'type': 'string'}}, 'required': ['title']}},
            ]}}) + '\n\n'
        ).encode()),
        lambda req: FakeResp(200, 'application/json', json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'protocolVersion': '2024-11-05'}}).encode(), {'Mcp-Session-Id': 'sess-2'}),
        lambda req: FakeResp(202, 'application/json', b''),
        lambda req: FakeResp(200, 'application/json', json.dumps({'jsonrpc': '2.0', 'id': req['id'], 'result': {'content': [{'type': 'text', 'text': 'found:' + req['params']['arguments']['query']}]}}).encode()),
    ]

    fake_cls, calls = _fake_https_connector(responses)
    public_resolver = lambda host, port, proto=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))]
    orig_http = agent_mcp.HttpClient
    monkeypatch.setattr(
        agent_mcp,
        'HttpClient',
        lambda url, headers=None, timeout=30: orig_http(url, headers=headers, timeout=timeout, connect=fake_cls, resolver=public_resolver),
    )

    servers = agent_mcp.parse_servers(json.dumps({
        'notion': {
            'url': 'https://mcp.example.com/mcp',
            'kind': 'connectors',
            'headers': {'Authorization': 'Bearer secret-1'},
            'allow': ['search_pages'],
            'write': ['create_page'],
        }
    }))
    tools = {t.name: t for t in agent_mcp.discover(servers, timeout=10)}
    assert tools['mcp_notion_search_pages'].kind == 'connectors'
    assert tools['mcp_notion_search_pages'].write is False
    assert tools['mcp_notion_create_page'].kind == 'connectors'
    assert tools['mcp_notion_create_page'].write is True
    assert tools['mcp_notion_search_pages'].run({'query': 'roadmap'}) == {'result': 'found:roadmap'}
    assert calls[2]['headers']['Mcp-Session-Id'] == 'sess-1'
    assert calls[5]['headers']['Mcp-Session-Id'] == 'sess-2'
    assert calls[5]['headers']['Authorization'] == 'Bearer secret-1'


def test_http_client_blocks_ssrf_and_redirects():
    import socket
    private_resolver = lambda host, port, proto=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('169.254.169.254', 0))]
    client = agent_mcp.HttpClient('https://rebound.example.com/mcp', resolver=private_resolver)
    with pytest.raises(agent_mcp.McpError, match='Private or internal'):
        client.request('initialize', {})

    class RedirectResp:
        status = 302
        def getheader(self, _name):
            return 'https://evil.example.com'
        def read(self, _limit=None):
            return b''

    fake_cls, _ = _fake_https_connector([lambda _req: RedirectResp()])
    public_resolver = lambda host, port, proto=0: [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', 0))]
    redir_client = agent_mcp.HttpClient('https://mcp.example.com/mcp', connect=fake_cls, resolver=public_resolver)
    with pytest.raises(agent_mcp.McpError, match='redirects'):
        redir_client.request('initialize', {})
