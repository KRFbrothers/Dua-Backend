"""Tests for the engine liveness and readiness endpoints (Phase 3 items 8.1, 8.2).

These run in the CI job that installs Flask and pytest only, so the module under test
must not import a third-party HTTP client. The Supabase check is exercised by patching
the module's opener, not `requests`.
"""
import os
import sys
import types
import unittest
import urllib.error
from email.message import Message
from pathlib import Path
from unittest import mock

from flask import Flask

# Same convention as the other engine tests: put apps/ai-engine on the path so
# `dua_engine` resolves without a conftest.py (there is none in this repo).
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dua_engine import health as health_module


def make_app():
    app = Flask(__name__)
    app.register_blueprint(health_module.health)
    return app


class _FakeResponse:
    def __init__(self, status=200):
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class HealthTest(unittest.TestCase):
    def setUp(self):
        self.client = make_app().test_client()

    def test_liveness_is_200_and_does_no_io(self):
        with mock.patch.object(health_module, "_check_supabase") as supabase, \
             mock.patch.object(health_module, "_check_vertex") as vertex:
            response = self.client.get("/healthz")
        self.assertEqual(response.status_code, 200)
        body = response.get_json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["service"], "dua-ai-engine")
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        supabase.assert_not_called()
        vertex.assert_not_called()

    def test_readiness_is_503_when_nothing_is_configured(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            response = self.client.get("/readyz")
        self.assertEqual(response.status_code, 503)
        body = response.get_json()
        self.assertEqual(body["status"], "not_ready")
        self.assertEqual(sorted(body["failed"]), ["supabase", "vertex"])
        self.assertEqual(body["checks"]["supabase"]["reason"], "not_configured")
        self.assertEqual(body["checks"]["vertex"]["reason"], "not_configured")

    def test_readiness_is_200_when_both_checks_pass(self):
        with mock.patch.object(health_module, "_check_supabase", return_value={"ok": True}), \
             mock.patch.object(health_module, "_check_vertex", return_value={"ok": True}):
            response = self.client.get("/readyz")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "ready")

    def test_version_is_the_deployed_commit_that_the_deploy_script_sets(self):
        script = (Path(__file__).resolve().parents[1] / "deploy-adk.sh").read_text(encoding="utf-8")
        self.assertIn("DUA_BUILD_SHA=$(git", script)
        with mock.patch.dict(os.environ, {"DUA_BUILD_SHA": "46c7a015a07ba518cb1c04eb6786766837343d3e"}, clear=True):
            versions = [self.client.get(path).get_json()["version"] for path in ("/healthz", "/readyz")]
        self.assertEqual(versions, ["46c7a015a07b", "46c7a015a07b"])
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(self.client.get("/healthz").get_json()["version"], "")

    def test_readiness_names_only_the_failing_dependency(self):
        with mock.patch.object(health_module, "_check_supabase", return_value={"ok": True}), \
             mock.patch.object(health_module, "_check_vertex", return_value={"ok": False, "reason": "credentials_unavailable"}):
            response = self.client.get("/readyz")
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.get_json()["failed"], ["vertex"])

    def test_supabase_check_reports_unreachable_without_leaking_the_error(self):
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://proj.supabase.co", "SUPABASE_ANON_KEY": "sb_publishable_x"}, clear=True), \
             mock.patch.object(health_module._OPENER, "open", side_effect=urllib.error.URLError("secret host detail")):
            result = health_module._check_supabase()
        self.assertEqual(result, {"ok": False, "reason": "unreachable"})
        self.assertNotIn("secret", str(result))

    def test_supabase_check_reports_a_non_2xx_status(self):
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://proj.supabase.co", "SUPABASE_ANON_KEY": "k"}, clear=True), \
             mock.patch.object(health_module._OPENER, "open", side_effect=urllib.error.HTTPError("u", 401, "no", Message(), None)):
            self.assertEqual(health_module._check_supabase(), {"ok": False, "reason": "status_401"})

    def test_supabase_check_passes_on_2xx(self):
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://proj.supabase.co", "SUPABASE_ANON_KEY": "k"}, clear=True), \
             mock.patch.object(health_module._OPENER, "open", return_value=_FakeResponse(200)):
            self.assertEqual(health_module._check_supabase(), {"ok": True})

    def test_supabase_check_rejects_a_non_https_url(self):
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "http://insecure.test", "SUPABASE_ANON_KEY": "k"}, clear=True):
            self.assertEqual(health_module._check_supabase()["reason"], "not_configured")

    def test_vertex_check_does_not_call_the_model(self):
        # A fake google.auth that fails to mint a token. The check must report a reason and
        # must never reach a model call, which is what makes it cheap enough for a probe.
        fake_auth = types.ModuleType("google.auth")
        vars(fake_auth)["default"] = mock.Mock(side_effect=Exception("no creds"))
        fake_transport = types.ModuleType("google.auth.transport")
        fake_requests = types.ModuleType("google.auth.transport.requests")
        vars(fake_requests)["Request"] = mock.Mock()
        with mock.patch.dict(os.environ, {"GOOGLE_CLOUD_PROJECT": "proj"}, clear=True), \
             mock.patch.dict(sys.modules, {
                 "google": types.ModuleType("google"),
                 "google.auth": fake_auth,
                 "google.auth.transport": fake_transport,
                 "google.auth.transport.requests": fake_requests,
             }):
            result = health_module._check_vertex()
        self.assertEqual(result, {"ok": False, "reason": "credentials_unavailable"})

    def test_supabase_check_prefers_publishable_key_trims_and_rejects_secret_key(self):
        seen = []

        def fake_open(req, timeout=None):
            seen.append((req.full_url, req.get_header("Apikey")))
            return _FakeResponse(200)

        env = {
            "SUPABASE_URL": "  https://proj.supabase.co///  ",
            "SUPABASE_ANON_KEY": "anon-key",
            "SUPABASE_PUBLISHABLE_KEY": "  sb_publishable_live  ",
        }
        with mock.patch.dict(os.environ, env, clear=True), \
             mock.patch.object(health_module._OPENER, "open", side_effect=fake_open):
            self.assertEqual(health_module._check_supabase(), {"ok": True})
        self.assertEqual(seen, [("https://proj.supabase.co/auth/v1/health", "sb_publishable_live")])
        with mock.patch.dict(os.environ, {"SUPABASE_URL": "https://proj.supabase.co", "SUPABASE_PUBLISHABLE_KEY": "sb_secret_nope"}, clear=True):
            self.assertEqual(health_module._check_supabase(), {"ok": False, "reason": "not_configured"})

    def test_health_opener_is_isolated_from_owner_auth_opener(self):
        import owner_auth
        self.assertIsNot(health_module._OPENER, owner_auth.auth_opener)


if __name__ == "__main__":
    unittest.main()
