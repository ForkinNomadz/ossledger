"""The plugin's backend half (desktop/dashboard/plugin_api.py), fix lane C.

AUD-26: it reads the settings the way Hermes really stores them. The shapes in
tests/fixtures/host-home/ were written by the host's own code (see loaded.json's `produced_by`),
not by hand: plain values under plugins.entries.ossledger.settings in the config, the secret in the
credential file under OSSLEDGER_API_TOKEN.

Run: python3 -m unittest discover -s tests/python -t tests/python -p test_*.py -v
"""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND = REPO_ROOT / "desktop" / "dashboard" / "plugin_api.py"
HOST_HOME = REPO_ROOT / "tests" / "fixtures" / "host-home"


def load_backend():
    spec = importlib.util.spec_from_file_location("ossledger_plugin_api", BACKEND)
    assert spec is not None and spec.loader is not None, "the backend file is missing"
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def host_files() -> dict:
    return json.loads((HOST_HOME / "loaded.json").read_text(encoding="utf-8"))


def secrets_from(env: dict):
    def get_secret(name, default=None):
        value = env.get(name)
        return default if value is None else value

    return get_secret


class HostSettingsShape(unittest.TestCase):
    def test_the_fixture_is_what_the_host_wrote_to_disk(self):
        # The on-disk files and the loaded copy must agree, so the loaded copy is not a second
        # hand-made shape.
        config = (HOST_HOME / "config.yaml").read_text(encoding="utf-8")
        for needle in ("plugins:", "  entries:", "    ossledger:", "      settings:", "platform_url: https://ledger.example.org", "pod_id: pod_123"):
            self.assertIn(needle, config)
        env = (HOST_HOME / "env").read_text(encoding="utf-8")
        self.assertEqual(env.strip(), "OSSLEDGER_API_TOKEN=" + host_files()["env"]["OSSLEDGER_API_TOKEN"])
        self.assertNotIn("api_token", config, "the host never writes the secret to the config")

    def test_reads_the_values_the_host_wrote(self):
        api = load_backend()
        host = host_files()
        settings = api.read_settings(host["config"], secrets_from(host["env"]))
        self.assertEqual(settings["platform_url"], "https://ledger.example.org")
        self.assertEqual(settings["pod_id"], "pod_123")
        self.assertEqual(settings["token"], host["env"]["OSSLEDGER_API_TOKEN"])

    def test_nothing_set_reads_as_empty_strings(self):
        api = load_backend()
        settings = api.read_settings({}, secrets_from({}))
        self.assertEqual(settings, {"platform_url": "", "pod_id": "", "token": ""})

    def test_a_secret_left_in_the_config_is_never_used(self):
        api = load_backend()
        config = {"plugins": {"entries": {"ossledger": {"settings": {"platform_url": "https://x.example", "api_token": "stray-in-config"}}}}}
        settings = api.read_settings(config, secrets_from({}))
        self.assertEqual(settings["token"], "")

    def test_the_real_host_writer_still_produces_this_shape(self):
        root = Path(os.environ.get("HERMES_AGENT_ROOT", Path.home() / "repos" / "hermes-agent"))
        python = root / ".venv" / "bin" / "python"
        if not python.is_file():
            self.skipTest("no Hermes Agent checkout here; the committed fixture stands in for it")
        script = (
            "import json,sys\n"
            "from pathlib import Path\n"
            "from hermes_cli.plugins_settings.fields import save_plugin_settings\n"
            "from hermes_cli.config import load_config_readonly, save_env_value, get_env_value\n"
            f"save_plugin_settings('ossledger', Path({str(REPO_ROOT / 'desktop')!r}), {{'platform_url': 'https://ledger.example.org', 'pod_id': 'pod_123'}})\n"
            "save_env_value('OSSLEDGER_API_TOKEN', 'fixture-token-0001')\n"
            "cfg = load_config_readonly()\n"
            "print(json.dumps({'config': {'plugins': {'entries': cfg['plugins']['entries']}}, 'env': {'OSSLEDGER_API_TOKEN': get_env_value('OSSLEDGER_API_TOKEN')}}))\n"
        )
        with tempfile.TemporaryDirectory() as home:
            run = subprocess.run(
                [str(python), "-c", script],
                cwd=str(root),
                env={**os.environ, "HERMES_HOME": home},
                capture_output=True,
                text=True,
                timeout=120,
            )
            self.assertEqual(run.returncode, 0, run.stderr[-600:])
            written = json.loads(run.stdout.strip().splitlines()[-1])
        expected = host_files()
        self.assertEqual(written["config"], expected["config"])
        self.assertEqual(written["env"], expected["env"])


# --------------------------------------------------------------------------------------
# AUD-19: the token stays in the backend; the backend is a read-only proxy; a revoked token
# shows a plain "reconnect".
# --------------------------------------------------------------------------------------

TOKEN = "fixture-token-0001"


class FakePlatform:
    """A local stand-in for the OSSLedger platform that records every request it gets."""

    def __init__(self, handler_for=None):
        self.requests: list[dict] = []
        self.answer = handler_for
        platform = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _serve(self):
                platform.requests.append({"method": self.command, "path": self.path, "authorization": self.headers.get("Authorization")})
                status, body, headers = (200, {"rows": [], "unread": [], "week": "2026-W50"}, {})
                if platform.answer is not None:
                    status, body, headers = platform.answer(self)
                payload = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(payload)))
                for key, value in headers.items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_PUT = do_DELETE = _serve

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.server.shutdown()
        self.server.server_close()


def settings_for(url: str, pod: str = "pod_123") -> dict:
    return {"platform_url": url, "pod_id": pod, "token": TOKEN}


class TokenStaysInTheBackend(unittest.TestCase):
    def test_no_section_and_no_status_ever_carries_the_token(self):
        api = load_backend()
        with FakePlatform() as platform:
            settings = settings_for(platform.url)
            outputs = [api.load_section(settings, name) for name in ("needs", "alerts", "leaderboard")]
            outputs.append(api.status_payload(settings))
        for output in outputs:
            self.assertNotIn(TOKEN, json.dumps(output), "the token reached an answer meant for the renderer")
        self.assertEqual(set(api.status_payload(settings_for("https://x.example")).keys()), {"configured", "has_pod"})

    def test_the_token_goes_only_in_the_header_and_only_on_gets(self):
        api = load_backend()
        with FakePlatform() as platform:
            for name in ("needs", "alerts", "leaderboard"):
                api.load_section(settings_for(platform.url), name)
            seen = list(platform.requests)
        self.assertEqual(len(seen), 3)
        for request in seen:
            self.assertEqual(request["method"], "GET")
            self.assertEqual(request["authorization"], "Bearer " + TOKEN)
            self.assertNotIn(TOKEN, request["path"], "the token travelled in the URL")

    def test_a_platform_that_echoes_the_token_in_an_error_does_not_pass_it_on(self):
        api = load_backend()

        def echo(handler):
            return 400, {"error": "bad request for " + (handler.headers.get("Authorization") or "")}, {}

        with FakePlatform(echo) as platform:
            answer = api.load_section(settings_for(platform.url), "needs")
        self.assertFalse(answer["ok"])
        self.assertNotIn(TOKEN, json.dumps(answer))

    def test_the_backend_mounts_exactly_the_four_read_routes(self):
        api = load_backend()
        routes = {(route.path, tuple(sorted(route.methods))) for route in api.router.routes}
        self.assertEqual(routes, {("/status", ("GET",)), ("/needs", ("GET",)), ("/alerts", ("GET",)), ("/leaderboard", ("GET",))})


class OnlyTheOwnReadRoutes(unittest.TestCase):
    def test_anything_but_the_three_read_routes_is_refused_before_any_request(self):
        api = load_backend()
        with FakePlatform() as platform:
            settings = settings_for(platform.url)
            for path in (
                "/api/v1/tokens",
                "/api/v1/account",
                "/api/v1/prs?group=needs&limit=5&x=1",
                "/api/v1/prs/../tokens",
                "/api/v1/spaces/pod_123/members",
                "/api/v1/spaces/../tokens/leaderboard",
                "/api/v1/spaces/a/b/leaderboard",
                "//evil.example/api/v1/alerts",
                platform.url + "/api/v1/alerts",
                "",
            ):
                with self.assertRaises(api.RefusedRoute, msg=path):
                    api.platform_get(settings, path)
            self.assertEqual(platform.requests, [], "a refused route still reached the platform")

    def test_the_three_read_routes_are_allowed(self):
        api = load_backend()
        with FakePlatform() as platform:
            settings = settings_for(platform.url)
            for path in ("/api/v1/prs?group=needs&limit=5", "/api/v1/alerts", "/api/v1/spaces/pod_123/leaderboard"):
                api.platform_get(settings, path)
            self.assertEqual(len(platform.requests), 3)

    def test_a_pod_id_that_tries_to_leave_its_route_is_refused(self):
        api = load_backend()
        with FakePlatform() as platform:
            for pod in ("../tokens", "a/b", "pod?x=1", "pod#frag", "pod id"):
                answer = api.load_section(settings_for(platform.url, pod=pod), "leaderboard")
                self.assertFalse(answer["ok"], pod)
            self.assertEqual(platform.requests, [])

    def test_the_token_is_never_sent_over_plain_http_to_another_machine(self):
        api = load_backend()
        for url in ("http://ledger.example.org", "ftp://ledger.example.org", "file:///etc/passwd", "ledger.example.org", "https://user:pass@ledger.example.org"):
            answer = api.load_section(settings_for(url), "alerts")
            self.assertFalse(answer["ok"], url)
            self.assertIn("https://", answer["message"])

    def test_a_redirect_is_never_followed_with_the_token(self):
        api = load_backend()
        with FakePlatform() as elsewhere:
            def redirect(_handler):
                return 302, {}, {"location": elsewhere.url + "/stolen"}

            with FakePlatform(redirect) as platform:
                answer = api.load_section(settings_for(platform.url), "alerts")
            self.assertFalse(answer["ok"])
            self.assertEqual(elsewhere.requests, [], "the token followed a redirect to another host")


class HermaguardFindings(unittest.TestCase):
    """Defects the adversarial review of this lane's own diff found, each reproduced first."""

    def test_a_platform_url_with_a_query_or_fragment_is_refused(self):
        api = load_backend()
        for url in ("https://ledger.example.org/?x=1", "https://ledger.example.org/#frag", "https://ledger.example.org?next=/x"):
            answer = api.load_section(settings_for(url), "alerts")
            self.assertFalse(answer["ok"], url)
            self.assertEqual(answer["reason"], "bad_url", url)

    def test_a_route_with_a_trailing_newline_is_refused(self):
        # `$` matches before a final newline, so an anchored pattern lets "/api/v1/alerts\n" through.
        api = load_backend()
        for path in ("/api/v1/alerts\n", "/api/v1/spaces/pod_123/leaderboard\n", "/api/v1/prs?group=needs&limit=5\n"):
            with self.assertRaises(api.RefusedRoute, msg=repr(path)):
                api.platform_get(settings_for("https://ledger.example.org"), path)

    def test_an_answer_bigger_than_the_cap_is_a_plain_failure(self):
        api = load_backend()
        api.MAX_ANSWER_BYTES = 1000
        with FakePlatform(lambda _h: (200, {"rows": ["x" * 5000]}, {})) as platform:
            answer = api.load_section(settings_for(platform.url), "needs")
        self.assertFalse(answer["ok"])
        self.assertNotIn("x" * 50, json.dumps(answer))

    def test_the_answer_is_read_with_a_bound_so_a_huge_body_is_never_held_in_memory(self):
        api = load_backend()
        asked = []

        class Fake:
            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def read(self, size=-1):
                asked.append(size)
                return b"{}"

        original = api._OPENER.open
        api._OPENER.open = lambda *_a, **_k: Fake()
        try:
            api.load_section(settings_for("https://ledger.example.org"), "alerts")
        finally:
            api._OPENER.open = original
        self.assertEqual(len(asked), 1)
        self.assertTrue(0 < asked[0] <= api.MAX_ANSWER_BYTES + 1, f"the answer was read with size {asked[0]}, not a bound")

    def test_a_connection_that_breaks_mid_answer_is_a_plain_failure_not_an_error(self):
        import http.client

        api = load_backend()
        for error in (http.client.IncompleteRead(b"partial"), http.client.BadStatusLine("garbage"), http.client.RemoteDisconnected("gone")):
            original = api._OPENER.open
            api._OPENER.open = lambda *_a, _e=error, **_k: (_ for _ in ()).throw(_e)
            try:
                answer = api.load_section(settings_for("https://ledger.example.org"), "alerts")
            finally:
                api._OPENER.open = original
            self.assertFalse(answer["ok"], type(error).__name__)
            self.assertIn("message", answer)

    def test_a_refused_route_inside_a_section_is_a_plain_failure_not_an_error(self):
        api = load_backend()
        original = api._PLATFORM_ROUTES
        api._PLATFORM_ROUTES = ()
        try:
            answer = api.load_section(settings_for("https://ledger.example.org"), "alerts")
        finally:
            api._PLATFORM_ROUTES = original
        self.assertFalse(answer["ok"])

    def test_no_route_blocks_the_gateway_event_loop(self):
        # A blocking call inside `async def` stalls every other request the gateway serves for as
        # long as the platform takes to answer. Plain `def` routes run in the server's thread pool.
        import inspect

        api = load_backend()
        self.assertGreaterEqual(len(api.router.routes), 4, "the route functions were not registered, so there is nothing to inspect")
        for route in api.router.routes:
            self.assertFalse(inspect.iscoroutinefunction(route.endpoint), f"{route.path} is async and calls a blocking function")


class RevokedTokenSaysReconnect(unittest.TestCase):
    def test_a_revoked_token_shows_a_plain_reconnect_message_at_once(self):
        api = load_backend()
        state = {"revoked": False}

        def answer(handler):
            if state["revoked"]:
                return 401, {"error": "revoked_token"}, {}
            return 200, {"rows": [], "unread": [], "week": "2026-W50"}, {}

        with FakePlatform(answer) as platform:
            settings = settings_for(platform.url)
            self.assertTrue(api.load_section(settings, "alerts")["ok"])
            state["revoked"] = True
            # The very next read: nothing is cached, so revoking stops the plugin at once.
            result = api.load_section(settings, "alerts")
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "reconnect")
        self.assertRegex(result["message"], r"(?i)reconnect")
        self.assertNotIn("revoked_token", result["message"], "a raw code reached the sentence")
        self.assertNotIn("401", result["message"])

    def test_other_failures_are_plain_sentences_too(self):
        api = load_backend()
        cases = {403: "refus", 404: "not found", 429: "too many", 500: "did not answer", 503: "did not answer"}
        for status, wanted in cases.items():
            with FakePlatform(lambda _h, status=status: (status, {"error": "some_code"}, {})) as platform:
                result = api.load_section(settings_for(platform.url), "leaderboard")
            self.assertFalse(result["ok"], status)
            self.assertIn(wanted, result["message"].lower(), status)
            self.assertNotRegex(result["message"], r"some_code|\b\d{3}\b")

    def test_nothing_set_asks_to_set_it_up_without_calling_anyone(self):
        api = load_backend()
        result = api.load_section({"platform_url": "", "pod_id": "", "token": ""}, "needs")
        self.assertFalse(result["ok"])
        self.assertEqual(result["reason"], "not_configured")


if __name__ == "__main__":
    sys.exit(unittest.main())
