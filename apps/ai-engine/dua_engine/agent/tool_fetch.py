"""SSRF-hardened pinned HTTP/HTTPS fetching and HTML text extraction."""
import html.parser
import http.client
import ipaddress
import re
import socket
import ssl
from urllib.parse import urljoin, urlsplit

FETCH_MAX_BYTES = 2 * 1024 * 1024
FETCH_MAX_CHARS = 20_000
FETCH_TIMEOUT = 10
MAX_REDIRECTS = 3


class FetchError(Exception):
    pass


def public_ips(host, resolver=socket.getaddrinfo):
    """All addresses of [host]; refuses the whole host if ANY of them is not a public address."""
    try:
        infos = resolver(host, None, proto=socket.IPPROTO_TCP)
    except (socket.gaierror, UnicodeError):
        raise FetchError("That address could not be found.") from None
    ips = []
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split("%")[0])
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local or ip.is_private:
            raise FetchError("Private or internal addresses cannot be opened.")
        ips.append(str(ip))
    if not ips:
        raise FetchError("That address could not be found.")
    return ips


def check_url(url):
    parts = urlsplit(str(url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password:
        raise FetchError("Only public http(s) links can be opened.")
    port = parts.port or (443 if parts.scheme == "https" else 80)
    if port not in (80, 443):
        raise FetchError("Only standard web ports (80/443) are allowed.")
    host = parts.hostname.rstrip(".").lower()
    if host == "localhost" or host.endswith((".localhost", ".internal", ".local")) or host == "metadata.google.internal":
        raise FetchError("Private or internal addresses cannot be opened.")
    return parts, host, port


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, ip, port, timeout):
        super().__init__(host, port, timeout=timeout)
        self._ip = ip

    def connect(self):
        self.sock = socket.create_connection((self._ip, self.port), self.timeout)


class _PinnedHTTPS(http.client.HTTPSConnection):
    def __init__(self, host, ip, port, timeout):
        super().__init__(host, port, timeout=timeout, context=ssl.create_default_context())
        self._ip = ip

    def connect(self):
        sock = socket.create_connection((self._ip, self.port), self.timeout)
        # _context is set by HTTPSConnection.__init__ but missing from the type stubs.
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)  # pyright: ignore[reportAttributeAccessIssue]


class _TextExtractor(html.parser.HTMLParser):
    SKIP = frozenset({"script", "style", "noscript", "svg", "template", "iframe", "head"})

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts, self.skip, self.title, self._in_title = [], 0, "", False

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        if tag == "title":
            self._in_title = True
        if tag in ("p", "br", "li", "h1", "h2", "h3", "h4", "tr", "div", "section"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip:
            self.skip -= 1
        if tag == "title":
            self._in_title = False

    def handle_data(self, data):
        if self._in_title and not self.title:
            self.title = data.strip()[:200]
        elif not self.skip:
            self.parts.append(data)


def extract_text(raw, content_type):
    if "html" not in content_type:
        return "", re.sub(r"[ \t]+", " ", raw).strip()
    parser = _TextExtractor()
    parser.feed(raw)
    text = re.sub(r"[ \t\r\f\v]+", " ", "".join(parser.parts))
    text = re.sub(r"\n\s*\n+", "\n\n", text).strip()
    return parser.title, text


def fetch_page(url, connect=None, resolver=socket.getaddrinfo):
    """Readable text of one public page. [connect] (tests) returns an http.client-like connection."""
    current = url
    for _ in range(MAX_REDIRECTS + 1):
        parts, host, port = check_url(current)
        ip = public_ips(host, resolver)[0]
        conn = (connect or (lambda scheme, h, i, p: (_PinnedHTTPS if scheme == "https" else _PinnedHTTP)(h, i, p, FETCH_TIMEOUT)))(
            parts.scheme, host, ip, port)
        try:
            path = (parts.path or "/") + (("?" + parts.query) if parts.query else "")
            conn.request("GET", path, headers={"Host": parts.netloc.split("@")[-1], "User-Agent": "DuaAgent/1.0 (+reader)",
                                                "Accept": "text/html,text/plain,application/json;q=0.9", "Accept-Encoding": "identity"})
            response = conn.getresponse()
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader("Location")
                if not location:
                    raise FetchError("The page redirected without a location.")
                current = urljoin(current, location)
                continue
            if response.status != 200:
                raise FetchError(f"The page answered with status {response.status}.")
            content_type = (response.getheader("Content-Type") or "").lower()
            if not any(kind in content_type for kind in ("text/html", "text/plain", "application/json", "application/xhtml")):
                raise FetchError("Only web pages and text can be read (not files or media).")
            body = response.read(FETCH_MAX_BYTES + 1)
            truncated = len(body) > FETCH_MAX_BYTES
            charset = re.search(r"charset=([\w-]+)", content_type)
            raw = body[:FETCH_MAX_BYTES].decode(charset.group(1) if charset else "utf-8", errors="replace")
            title, text = extract_text(raw, content_type)
            return {"url": current, "title": title, "text": text[:FETCH_MAX_CHARS],
                    "truncated": truncated or len(text) > FETCH_MAX_CHARS}
        except (OSError, http.client.HTTPException, LookupError):
            raise FetchError("The page could not be opened.") from None
        finally:
            conn.close()
    raise FetchError("Too many redirects.")
