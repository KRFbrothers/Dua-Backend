"""Deterministic, iterative, fail-closed HTML, slides, and SVG sanitizers.

Mirrors apps/api/src/core/slides-html.mjs and apps/api/src/core/website-html.mjs so Python and Node
apply the same sanitization policy before persisting artifact versions to dua_artifact_versions.
Pure functions, stdlib only, no I/O.
"""
import re

SLIDES_HTML_MAX_BYTES = 100 * 1024
SLIDES_MIN = 5
SLIDES_MAX = 10
WEBSITE_HTML_MAX_BYTES = 60 * 1024
SVG_MAX_BYTES = 200_000

_DROP_WITH_CONTENT = frozenset({"script", "foreignobject"})
_DROP_TAG = frozenset({
    "iframe", "frame", "frameset", "object", "embed", "applet", "link", "base", "form", "noscript",
})
_SVG_DROP_TAG = _DROP_TAG | frozenset({"meta", "handler", "listener"})
_SVG_ANIMATION_TAGS = frozenset({"animate", "set", "animatetransform", "animatemotion", "animatecolor"})
_URL_ATTRS = frozenset({
    "src", "href", "action", "formaction", "poster", "srcset", "data",
    "xlink:href", "background", "ping", "cite", "longdesc", "manifest", "codebase",
})
_SAFE_URL = re.compile(r"^(#[\w-]*|data:image/(png|jpe?g|gif|webp|svg\+xml)[;,])", re.IGNORECASE)
_SAFE_SVG_URL = re.compile(r"^(#[\w-]+|data:image/(png|jpe?g|gif|webp)[;,])", re.IGNORECASE)
_SAFE_SVG_FRAGMENT = re.compile(r"^#[\w-]+$")
_SAFE_ANCHOR_HREF = re.compile(r"^(#[\w-]*|https://.*)$", re.IGNORECASE)
_UNSAFE_SVG_ANIM_VALUE = re.compile(r"(?:javascript:|vbscript:|data:|https?:|//|url\s*\(|expression\s*\()", re.IGNORECASE)
_SVG_XMLNS_ALLOWED = {
    "xmlns": "http://www.w3.org/2000/svg",
    "xmlns:xlink": "http://www.w3.org/1999/xlink",
}
_VALID_ATTR_NAME = re.compile(r"^[a-z_:][a-z0-9_:.-]*$")
_VALID_ANIM_TARGET = re.compile(r"^[a-z][a-z0-9:_-]*$")
_TAG_NAME_CHAR = re.compile(r"[A-Za-z0-9:-]")
_CSS_IMPORT = re.compile(r"@import\b[^;]*;?", re.IGNORECASE)
_CSS_EXPRESSION = re.compile(r"expression\s*\([^)]*\)", re.IGNORECASE)
_CSS_URL = re.compile(r"url\s*\(\s*([\"']?)([^)\"']*)\1\s*\)", re.IGNORECASE)
_CSS_UNSAFE_FN = re.compile(r"(?:image-set|src|expression|-moz-binding|behavior)\s*\(", re.IGNORECASE)
_HTTP_URL = re.compile(r"https?://[^\s\"'<>)]*", re.IGNORECASE)
_DOCTYPE_HTML = re.compile(r"^<!doctype\s+html\s*>$", re.IGNORECASE)
_HTML_FENCE = re.compile(r"^```(?:html)?\s*([\s\S]*?)\s*```$", re.IGNORECASE)
_SVG_FENCE = re.compile(r"^```(?:svg|xml)?\s*([\s\S]*?)\s*```$", re.IGNORECASE)
_HTML_PAGE_MARKER = re.compile(r"<!doctype\s+html\b|<html[\s>]|<body[\s>]", re.IGNORECASE)
_SLIDES_PAGE_MARKER = re.compile(r"<html[\s>]|<body[\s>]", re.IGNORECASE)
_SECTION_OPEN = re.compile(r"<section[\s>]", re.IGNORECASE)
_FORBIDDEN_SLIDES = re.compile(r"<(script|foreignobject|iframe)\b|https?://", re.IGNORECASE)
_FORBIDDEN_WEBSITE = re.compile(r"<(script|foreignobject|iframe)\b", re.IGNORECASE)
_FORBIDDEN_SVG = re.compile(r"<(script|foreignobject|iframe|object|embed)\b|\bsrcdoc\b", re.IGNORECASE)
_SVG_OPEN = re.compile(r"^<svg[\s>]", re.IGNORECASE)
_SVG_ANY = re.compile(r"<svg[\s>]", re.IGNORECASE)
_SVG_CLOSE = re.compile(r"</svg>$", re.IGNORECASE)
_SVG_SELF_CLOSING = re.compile(r"^<svg\b[^>]*/>$", re.IGNORECASE)
_HAS_CSS_URL = re.compile(r"url\s*\(", re.IGNORECASE)


def _clean_css(css: str, *, website: bool = False, svg: bool = False) -> str:
    safe_url = _SAFE_SVG_URL if svg else _SAFE_URL
    out = str(css or "").replace("\\", "")
    out = _CSS_IMPORT.sub("", out)
    if website or svg:
        out = _CSS_EXPRESSION.sub("", out)
    out = _CSS_URL.sub(lambda m: m.group(0) if safe_url.match(m.group(2).strip()) else "none", out)
    out = _CSS_UNSAFE_FN.sub("none(", out)
    return out


def _parse_tag(raw: str) -> tuple[str, str, list[tuple[str, str]], bool, bool]:
    closing = raw.startswith("</")
    self_closing = (not closing) and bool(re.search(r"/\s*>$", raw))
    i = 2 if closing else 1
    n = len(raw)
    raw_name_parts: list[str] = []
    while i < n and _TAG_NAME_CHAR.match(raw[i]):
        raw_name_parts.append(raw[i])
        i += 1
    raw_name = "".join(raw_name_parts)
    attrs: list[tuple[str, str]] = []
    while i < n:
        while i < n and (raw[i].isspace() or raw[i] == "/"):
            i += 1
        if i >= n or raw[i] == ">":
            break
        attr_parts: list[str] = []
        while i < n and not (raw[i].isspace() or raw[i] in "/=>"):
            attr_parts.append(raw[i])
            i += 1
        attr = "".join(attr_parts)
        if not attr:
            i += 1
            continue
        while i < n and raw[i].isspace():
            i += 1
        value = ""
        if i < n and raw[i] == "=":
            i += 1
            while i < n and raw[i].isspace():
                i += 1
            if i < n and raw[i] in ('"', "'"):
                quote = raw[i]
                end = raw.find(quote, i + 1)
                value = raw[i + 1 : n if end < 0 else end]
                i = n if end < 0 else end + 1
            else:
                val_parts: list[str] = []
                while i < n and not (raw[i].isspace() or raw[i] == ">"):
                    val_parts.append(raw[i])
                    i += 1
                value = "".join(val_parts)
        attrs.append((attr, value))
    return raw_name.lower(), raw_name, attrs, closing, self_closing


def _is_unsafe_svg_use(name: str, attrs: list[tuple[str, str]]) -> bool:
    if name != "use":
        return False
    for attr_name, value in attrs:
        lower = attr_name.lower()
        if lower in ("href", "xlink:href") and not _SAFE_SVG_FRAGMENT.match(value.strip()):
            return True
    return False


def _is_unsafe_svg_animation(name: str, attrs: list[tuple[str, str]]) -> bool:
    if name not in _SVG_ANIMATION_TAGS:
        return False
    has_attr_name = False
    for attr_name, value in attrs:
        lower = attr_name.lower()
        trimmed = value.strip()
        if lower == "attributename":
            has_attr_name = True
            target = trimmed.lower()
            if not target or not _VALID_ANIM_TARGET.match(target):
                return True
            if (
                target.startswith(("on", "xmlns:"))
                or target in ("style", "srcdoc", "xmlns")
                or target in _URL_ATTRS
                or target.endswith(":href")
            ):
                return True
        if lower in ("from", "to", "by", "values", "path") and _UNSAFE_SVG_ANIM_VALUE.search(trimmed):
            return True
    return name in ("animate", "set") and not has_attr_name


def _rebuild_tag(
    name: str,
    raw_name: str,
    attrs: list[tuple[str, str]],
    self_closing: bool,
    *,
    website: bool = False,
    svg: bool = False,
) -> str:
    kept: list[tuple[str, str]] = []
    seen: set[str] = set()
    safe_anchor_href = False
    safe_url = _SAFE_SVG_URL if svg else _SAFE_URL
    for attr_name, value in attrs:
        lower = attr_name.lower()
        if not _VALID_ATTR_NAME.match(lower):
            continue
        if lower.startswith("on") or lower == "srcdoc":
            continue
        if lower == "xmlns" or lower.startswith("xmlns:"):
            if svg and name == "svg" and _SVG_XMLNS_ALLOWED.get(lower) == value.strip() and lower not in seen:
                seen.add(lower)
                kept.append((lower, value.strip()))
            continue
        if website and name == "a" and lower in ("rel", "target"):
            continue
        if website and name == "a" and lower == "href":
            href = value.strip()
            if not _SAFE_ANCHOR_HREF.match(href) or lower in seen:
                continue
            seen.add(lower)
            safe_anchor_href = True
            kept.append((lower, value))
            continue
        if lower in _URL_ATTRS and not safe_url.match(value.strip()):
            continue
        if website and name == "a":
            if lower in seen:
                continue
            seen.add(lower)
        out_name = attr_name if svg else lower
        if lower == "style":
            kept.append((out_name, _clean_css(value, website=website, svg=svg)))
        elif svg and _HAS_CSS_URL.search(value):
            kept.append((out_name, _clean_css(value, svg=True)))
        else:
            kept.append((out_name, value))
    if website and name == "a" and safe_anchor_href:
        kept.append(("rel", "noopener noreferrer"))
        kept.append(("target", "_blank"))
    text = "".join(f' {n}="{v.replace(chr(34), "&quot;")}"' for n, v in kept)
    tag_name = raw_name if svg else name
    suffix = "/>" if (svg and self_closing) else ">"
    return f"<{tag_name}{text}{suffix}"


def _tag_end(source: str, start: int) -> int:
    quote = ""
    for i in range(start + 1, len(source)):
        ch = source[i]
        if quote:
            if ch == quote:
                quote = ""
            continue
        if ch in ('"', "'"):
            quote = ch
        elif ch == ">":
            return i + 1
    return -1


def _sanitize_once(source: str, *, website: bool = False, svg: bool = False) -> str:
    lower = source.lower()
    drop_tag = _SVG_DROP_TAG if svg else _DROP_TAG
    out: list[str] = []
    i = 0
    n = len(source)
    while i < n:
        lt = source.find("<", i)
        if lt < 0:
            out.append(source[i:])
            break
        out.append(source[i:lt])
        nxt = source[lt + 1] if lt + 1 < n else ""
        if source.startswith("<!--", lt):
            end = source.find("-->", lt + 4)
            i = n if end < 0 else end + 3
            continue
        if nxt in ("!", "?"):
            end = _tag_end(source, lt)
            if end < 0:
                break
            if not svg and _DOCTYPE_HTML.match(source[lt:end]):
                out.append("<!DOCTYPE html>")
            i = end
            continue
        nxt2 = source[lt + 2] if lt + 2 < n else ""
        if not (nxt.isalpha() or nxt == "/") or (nxt == "/" and not nxt2.isalpha()):
            out.append("&lt;")
            i = lt + 1
            continue
        end = _tag_end(source, lt)
        if end < 0:
            break
        name, raw_name, attrs, closing, self_closing = _parse_tag(source[lt:end])
        i = end
        if not name:
            continue
        if closing:
            if name not in _DROP_WITH_CONTENT and name not in drop_tag:
                out.append(f"</{raw_name if svg else name}>")
            continue
        if name in _DROP_WITH_CONTENT:
            if self_closing:
                continue
            close = lower.find(f"</{name}", i)
            if close < 0:
                i = n
                break
            close_end = source.find(">", close)
            i = n if close_end < 0 else close_end + 1
            continue
        if name in drop_tag:
            continue
        if not svg and name == "meta" and any(a.lower() == "http-equiv" for a, _ in attrs):
            continue
        if svg and (_is_unsafe_svg_use(name, attrs) or _is_unsafe_svg_animation(name, attrs)):
            if not self_closing:
                close = lower.find(f"</{name}", i)
                if close >= 0:
                    close_end = source.find(">", close)
                    i = n if close_end < 0 else close_end + 1
            continue
        out.append(_rebuild_tag(name, raw_name, attrs, self_closing, website=website, svg=svg))
        if name == "style" and not self_closing:
            close = lower.find("</style", i)
            css_end = n if close < 0 else close
            out.append(_clean_css(source[i:css_end], website=website, svg=svg))
            i = css_end
    return "".join(out)


def sanitize_slides_html(html: str) -> str:
    """Sanitizer only for slides HTML: repeated until stable, '' when it never settles."""
    source = str(html or "")
    for _ in range(8):
        nxt = _HTTP_URL.sub("", _sanitize_once(source))
        if nxt == source:
            return "" if _FORBIDDEN_SLIDES.search(nxt) else nxt
        source = nxt
    return ""


def sanitize_website_html(html: str) -> str:
    """Sanitizer only for website HTML: repeated until stable, '' when it never settles."""
    source = str(html or "")
    for _ in range(8):
        nxt = _sanitize_once(source, website=True)
        if nxt == source:
            return "" if _FORBIDDEN_WEBSITE.search(nxt) else nxt
        source = nxt
    return ""


def sanitize_svg(svg: str) -> str:
    """Sanitizer only for inline SVG markup: repeated until stable, '' when it never settles."""
    source = str(svg or "")
    for _ in range(8):
        nxt = _sanitize_once(source, svg=True)
        if nxt == source:
            return "" if _FORBIDDEN_SVG.search(nxt) else nxt
        source = nxt
    return ""


def _unwrap_html_fence(text: str) -> str:
    trimmed = str(text or "").strip()
    m = _HTML_FENCE.match(trimmed)
    return m.group(1).strip() if m else trimmed


def _unwrap_svg_fence(text: str) -> str:
    trimmed = str(text or "").strip()
    m = _SVG_FENCE.match(trimmed)
    return m.group(1).strip() if m else trimmed


def _cap_utf8(text: str, max_bytes: int) -> str:
    if len(text.encode("utf-8")) <= max_bytes:
        return text
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if len(text[:mid].encode("utf-8")) <= max_bytes:
            low = mid
        else:
            high = mid - 1
    cut = text[:low]
    last = cut.rfind(">")
    return cut[: last + 1] if last > 0 else cut


def is_inline_svg(raw: str) -> bool:
    """True when an image artifact's content looks like inline SVG / XML markup rather than a markdown link."""
    unwrapped = _unwrap_svg_fence(raw)
    return unwrapped.startswith("<") or bool(_SVG_ANY.search(unwrapped))


def prepare_website_html(raw: str) -> str:
    """Fence off, sanitize, then cap at WEBSITE_HTML_MAX_BYTES. '' when it is not a valid HTML page."""
    cleaned = sanitize_website_html(_unwrap_html_fence(raw)).strip()
    if not _HTML_PAGE_MARKER.search(cleaned):
        return ""
    capped = _cap_utf8(cleaned, WEBSITE_HTML_MAX_BYTES).strip()
    return capped if _HTML_PAGE_MARKER.search(capped) else ""


def prepare_slides_html(raw: str) -> str:
    """Fence off, sanitize, 5 to 10 slides, at most SLIDES_HTML_MAX_BYTES. '' when invalid."""
    cleaned = sanitize_slides_html(_unwrap_html_fence(raw)).strip()
    if not _SLIDES_PAGE_MARKER.search(cleaned):
        return ""
    if len(cleaned.encode("utf-8")) > SLIDES_HTML_MAX_BYTES:
        return ""
    slides = len(_SECTION_OPEN.findall(cleaned))
    return cleaned if SLIDES_MIN <= slides <= SLIDES_MAX else ""


def prepare_svg_content(raw: str) -> str:
    """Fence off, sanitize, bounded, and containing a valid <svg>...</svg> root. '' when invalid."""
    cleaned = sanitize_svg(_unwrap_svg_fence(raw)).strip()
    if not cleaned:
        return ""
    if len(cleaned.encode("utf-8")) > SVG_MAX_BYTES:
        return ""
    if not _SVG_OPEN.match(cleaned) or (not _SVG_CLOSE.search(cleaned) and not _SVG_SELF_CLOSING.match(cleaned)):
        return ""
    return cleaned
