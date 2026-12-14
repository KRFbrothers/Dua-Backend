"""Output secret filtering shared by buffered and incremental ADK answers.

Authorization/tool allowlists remain enforced in server code. This is not a claim
that a text filter can prove arbitrary model advice correct or safe.
"""
import json
import os
import re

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


def mcp_secrets(raw=None):
    """Credential strings from the ADK_MCP_SERVERS JSON. Bad or missing JSON gives []: never raises."""
    raw=os.environ.get('ADK_MCP_SERVERS','') if raw is None else raw
    if not raw or not str(raw).strip():
        return []
    try:
        config=json.loads(raw)
    except (TypeError,ValueError):
        return []
    found=[]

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
    return found


class Redactor:
    def __init__(self, secrets=None):
        values=list(secrets) if secrets is not None else [os.environ.get(k,'') for k in KEY_NAMES]+mcp_secrets()
        self.secrets = sorted({v for v in values if isinstance(v,str) and len(v)>=8}, key=len, reverse=True)
        self.buffer = ''

    def clean(self,text):
        for value in self.secrets:
            text=text.replace(value,'[redacted secret]')
        for pattern in PATTERNS:
            text=pattern.sub('[redacted secret]',text)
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
        cut=len(self.buffer)
        # Hold only a suffix that could become a key, not every ordinary word.
        # This keeps short safe answer deltas live while protecting split keys.
        prefixes=self.secrets+list(TOKEN_PREFIXES)+['-----BEGIN ']
        for value in prefixes:
            for size in range(1,min(len(value),len(self.buffer))+1):
                if self.buffer.endswith(value[:size]):cut=min(cut,len(self.buffer)-size)
        unfinished=UNFINISHED.search(self.buffer)
        if unfinished:cut=min(cut,unfinished.start())
        begin=self.buffer.find('-----BEGIN ')
        if begin>=0 and '-----END ' not in self.buffer[begin:]:cut=min(cut,begin)
        for value in self.secrets:
            start=self.buffer.find(value)
            if start>=0 and start<cut<start+len(value):cut=start
        for pattern in PATTERNS:
            for match in pattern.finditer(self.buffer):
                if match.start()<cut<match.end():cut=match.start()
        prefix,self.buffer=self.buffer[:cut],self.buffer[cut:]
        return self.clean(prefix)


def filter_text(text):
    return Redactor().clean(text)
