"""Shared stdlib-only no-redirect HTTP opener and public Supabase configuration."""
from __future__ import annotations

import os
import urllib.request


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Never follow HTTP redirects so bearer tokens and API keys are never forwarded."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def build_no_redirect_opener() -> urllib.request.OpenerDirector:
    """Build a fresh urllib opener that refuses all HTTP redirects."""
    return urllib.request.build_opener(NoRedirectHandler())


DEFAULT_NO_REDIRECT_OPENER = build_no_redirect_opener()


def supabase_public_config() -> tuple[str, str] | None:
    """Return (url, key) for public Supabase access, or None when unset or invalid."""
    url = (os.environ.get("SUPABASE_URL") or "").strip().rstrip("/")
    key = (
        (os.environ.get("SUPABASE_PUBLISHABLE_KEY") or "").strip()
        or (os.environ.get("SUPABASE_ANON_KEY") or "").strip()
    )
    if not url.startswith("https://") or not key or key.startswith("sb_secret_"):
        return None
    return url, key
