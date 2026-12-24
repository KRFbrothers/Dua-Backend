"""Output secret filtering shared by buffered and incremental ADK answers.

Authorization/tool allowlists remain enforced in server code. This is not a claim
that a text filter can prove arbitrary model advice correct or safe.
"""
import functools
import json
import os
import re
from collections import deque
from typing import NamedTuple

KEY_NAMES = ('OPENAI_API_KEY','ANTHROPIC_API_KEY','OPENROUTER_API_KEY','GITHUB_TOKEN',
             'SUPABASE_SERVICE_ROLE_KEY','DUA_APP_TOKEN','ADK_SESSION_DB_URL','DUA_CODING_RUNNER_TOKEN','DUA_AUTOMATION_TOKEN',
             'GOOGLE_API_KEY','GEMINI_API_KEY','DUA_GATEWAY_TOKEN')
# Keys inside an ADK_MCP_SERVERS entry whose string values are credentials. Every "headers" and "env"
# value counts too, because operators put bearer tokens and API keys there.
MCP_SECRET_KEYS = ('authorization','token','api_key','apikey','secret','password','key')
MCP_SECRET_MAPS = ('headers','env')
# Token prefixes that PATTERNS knows. feed() holds back a streamed suffix that could still grow into one.
TOKEN_PREFIXES = ('sk-','ghp_','github_pat_','AIza','sb_secret_','sb_publishable_','AKIA','ASIA',
                  'xoxa-','xoxb-','xoxp-','xoxr-','eyJ')
PATTERNS = (
    re.compile(r'\b(?:sk-|ghp_|github_pat_|AIza)[A-Za-z0-9_-]{12,}'),
    re.compile(r'-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----',re.DOTALL),
    # Supabase API keys (secret and publishable).
    re.compile(r'\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{12,}'),
    # AWS access key ids: long-term (AKIA) and temporary STS (ASIA).
    re.compile(r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b'),
    # Slack tokens: app (xoxa), bot (xoxb), user (xoxp) and refresh (xoxr).
    re.compile(r'\bxox[abpr]-[A-Za-z0-9-]{10,}'),
    # JSON Web Tokens: base64url header (always "eyJ", the encoding of '{"'), payload and signature.
    re.compile(r'\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}'),
)
# A token still streaming at the end of the buffer (no closing character yet).
UNFINISHED = re.compile(r'\b(?:sk-|ghp_|github_pat_|AIza|sb_secret_|sb_publishable_|AKIA|ASIA|xox[abpr]-)[A-Za-z0-9_-]*$'
                        r'|\beyJ[A-Za-z0-9_.-]*$')
# OpenTelemetry span attributes only (chat answers keep PATTERNS above): a header-shaped attribute whose last
# name segment is one of these is dropped whole, and "Bearer <token>" text is masked wherever it appears.
SPAN_SECRET_NAMES = ('authorization','proxy_authorization','cookie','set_cookie','x_dua_app_token','x_api_key',
                     'api_key','apikey','password','secret')
SPAN_PATTERNS = (re.compile(r'\b(Bearer)\s+[A-Za-z0-9._~+/=-]{12,}',re.IGNORECASE),)
REDACTED = '[redacted secret]'


def _secret_key(name):
    name=str(name).lower().replace('-','_')
    return any(part in name for part in MCP_SECRET_KEYS)


class _Matcher(NamedTuple):
    prefixes: tuple[str, ...]
    max_prefix_len: int
    transitions: tuple[dict[str, int], ...]
    fail: tuple[int, ...]
    depths: tuple[int, ...]
    secret_pattern: re.Pattern[str] | None


@functools.lru_cache(maxsize=32)
def _parse_mcp_secrets(raw) -> tuple[str, ...]:
    if not raw or (isinstance(raw, bytes) and not raw.strip()) or (isinstance(raw, str) and not raw.strip()):
        return ()
    try:
        config=json.loads(raw)
    except (TypeError,ValueError):
        return ()
    found: list[str] = []

    def walk(value,secret=False,depth=0):
        if depth>6:
            return
        if isinstance(value,str):
            if secret:
                found.append(value)
                # "Bearer abc..." leaks the token alone just as well as the whole header.
                scheme,_,token=value.partition(' ')
                if token and scheme.lower() in ('bearer','token','basic'):
                    found.append(token.strip())
        elif isinstance(value,dict):
            for key,item in value.items():
                walk(item,secret or _secret_key(key) or str(key).lower() in MCP_SECRET_MAPS,depth+1)
        elif isinstance(value,list):
            for item in value:
                walk(item,secret,depth+1)

    walk(config)
    return tuple(found)


def mcp_secrets(raw=None):
    """Credential strings from the ADK_MCP_SERVERS JSON. Bad or missing JSON gives []: never raises."""
    raw=os.environ.get('ADK_MCP_SERVERS','') if raw is None else raw
    if not isinstance(raw,(str,bytes)):
        return []
    return list(_parse_mcp_secrets(raw))


def _env_snapshot():
    return (tuple(os.environ.get(k,'') for k in KEY_NAMES), os.environ.get('ADK_MCP_SERVERS',''))


@functools.lru_cache(maxsize=32)
def _env_secrets(env_keys, mcp_raw):
    values=list(env_keys)+list(_parse_mcp_secrets(mcp_raw))
    return tuple(sorted({v for v in values if isinstance(v,str) and len(v)>=8}, key=len, reverse=True))


@functools.lru_cache(maxsize=64)
def _compile_matcher(secrets_tuple):
    prefixes=secrets_tuple+TOKEN_PREFIXES+('-----BEGIN ',)
    max_prefix_len=max((len(v) for v in prefixes), default=0)
    transitions: list[dict[str, int]] = [{}]
    depths: list[int] = [0]
    for value in prefixes:
        state=0
        for ch in value:
            nxt=transitions[state].get(ch)
            if nxt is None:
                nxt=len(transitions)
                transitions[state][ch]=nxt
                transitions.append({})
                depths.append(depths[state]+1)
            state=nxt
    fail=[0]*len(transitions)
    queue: deque[int] = deque()
    for nxt in transitions[0].values():
        queue.append(nxt)
    while queue:
        state=queue.popleft()
        for ch,nxt in transitions[state].items():
            fallback=fail[state]
            while fallback and ch not in transitions[fallback]:
                fallback=fail[fallback]
            fail[nxt]=transitions[fallback].get(ch,0)
            queue.append(nxt)
    secret_pattern=re.compile('|'.join(re.escape(v) for v in secrets_tuple)) if secrets_tuple else None
    return _Matcher(prefixes, max_prefix_len, tuple(transitions), tuple(fail), tuple(depths), secret_pattern)


class Redactor:
    def __init__(self, secrets=None):
        if secrets is None:
            secrets_tuple=_env_secrets(*_env_snapshot())
        else:
            secrets_tuple=tuple(sorted({v for v in secrets if isinstance(v,str) and len(v)>=8}, key=len, reverse=True))
        self.secrets = list(secrets_tuple)
        self._matcher = _compile_matcher(secrets_tuple)
        self.buffer = ''

    def clean(self,text):
        secret_pattern=self._matcher.secret_pattern
        if secret_pattern is not None:
            text=secret_pattern.sub(REDACTED,text)
        for pattern in PATTERNS:
            text=pattern.sub(REDACTED,text)
        return text

    def clean_value(self,value):
        """One OTel attribute value. Strings and string sequences are scrubbed, numbers and booleans pass, and
        anything else (a dict of request parameters, say) becomes scrubbed JSON text, since OTel attributes
        hold only primitives and sequences of them."""
        if isinstance(value,str):
            text=self.clean(value)
            for pattern in SPAN_PATTERNS:
                text=pattern.sub(lambda m:m.group(1)+' '+REDACTED,text)
            return text
        if value is None or isinstance(value,(bool,int,float)):
            return value
        if isinstance(value,(list,tuple)):
            return [self.clean_value(item if item is None or isinstance(item,(str,bool,int,float)) else
                                     json.dumps(item,default=str,sort_keys=True)) for item in value]
        return self.clean_value(json.dumps(value,default=str,sort_keys=True))

    def clean_attributes(self,attributes):
        """A redacted copy of span or event attributes; the input mapping is never changed."""
        out={}
        for key,value in dict(attributes or {}).items():
            name=str(key).lower().replace('-','_').rsplit('.',1)[-1]
            out[key]=REDACTED if name in SPAN_SECRET_NAMES else self.clean_value(value)
        return out

    def feed(self,delta='',final=False):
        self.buffer += delta
        if final:
            result=self.clean(self.buffer)
            self.buffer=''
            return result
        matcher=self._matcher
        cut=len(self.buffer)
        # Hold only a suffix that could become a key, not every ordinary word.
        # This keeps short safe answer deltas live while protecting split keys.
        if matcher.max_prefix_len and self.buffer:
            transitions=matcher.transitions
            fail=matcher.fail
            state=0
            for ch in self.buffer[-matcher.max_prefix_len:]:
                while state and ch not in transitions[state]:
                    state=fail[state]
                state=transitions[state].get(ch,0)
            cut=len(self.buffer)-matcher.depths[state]
        unfinished=UNFINISHED.search(self.buffer)
        if unfinished:
            cut=min(cut,unfinished.start())
        begin=self.buffer.find('-----BEGIN ')
        if begin>=0 and '-----END ' not in self.buffer[begin:]:
            cut=min(cut,begin)
        if matcher.secret_pattern is not None:
            for match in matcher.secret_pattern.finditer(self.buffer):
                if match.start()>=cut:
                    break
                if match.end()>cut:
                    cut=match.start()
                    break
        for pattern in PATTERNS:
            for match in pattern.finditer(self.buffer):
                if match.start()>=cut:
                    break
                if match.end()>cut:
                    cut=match.start()
                    break
        prefix,self.buffer=self.buffer[:cut],self.buffer[cut:]
        return self.clean(prefix)


@functools.lru_cache(maxsize=32)
def _default_redactor(env_keys, mcp_raw):
    return Redactor(_env_secrets(env_keys, mcp_raw))


def filter_text(text):
    return _default_redactor(*_env_snapshot()).clean(text)
