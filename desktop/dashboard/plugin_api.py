"""OSSLedger plugin backend: the half that holds the token.

Hermes Desktop mounts this file at /api/plugins/ossledger/ (see dashboard/manifest.json). The
panel in the renderer asks these routes for its data with `ctx.rest`; the routes read the
member's settings, call the OSSLedger platform with the read token, and hand back only the
platform's answer. The token is read here, in the gateway process, and goes nowhere else.

Where the settings live is the host's choice, not ours (hermes_cli/plugins_settings/fields.py):
the plain values are written under `plugins.entries.ossledger.settings.<key>` in the Hermes
config, and the `secret` is written to the credential file under the name plugin.yaml gives it
(`OSSLEDGER_API_TOKEN`), never to the config.
"""

from __future__ import annotations

import http.client
import json
import re
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Optional

PLUGIN_ID = "ossledger"
TOKEN_ENV = "OSSLEDGER_API_TOKEN"  # noqa: S105 - the NAME of the credential, not a credential
TIMEOUT_SECONDS = 10
# The platform's three answers are small lists; an answer bigger than this is not one of them.
MAX_ANSWER_BYTES = 2_000_000


def read_settings(config: Any, get_secret: Callable[..., Optional[str]]) -> dict:
    """The member's settings as the host stores them. Missing values read as empty strings.

    The token comes only from the credential store: a copy of it left in the config is ignored,
    so a token that was typed into the wrong place is never the one the plugin uses.
    """
    entries = _mapping(_mapping(_mapping(config).get("plugins")).get("entries"))
    saved = _mapping(_mapping(entries.get(PLUGIN_ID)).get("settings"))
    return {
        "platform_url": _text(saved.get("platform_url")),
        "pod_id": _text(saved.get("pod_id")),
        "token": _text(get_secret(TOKEN_ENV, "")),
    }


def _mapping(value: Any) -> dict:
    return value if isinstance(value, dict) else {}


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


class RefusedRoute(Exception):
    """A path outside the three read routes this plugin may call."""


# The only platform calls this plugin ever makes, all of them reads of the member's own data.
# A path must match one of these whole, so a `..`, an extra segment or a full URL cannot reach
# any other route with the token.
# Matched with `fullmatch`: `$` also matches before a final newline, which would let a path with
# one through.
_PLATFORM_ROUTES = (
    re.compile(r"/api/v1/prs\?group=needs&limit=5"),
    re.compile(r"/api/v1/alerts"),
    re.compile(r"/api/v1/spaces/[A-Za-z0-9_-]{1,64}/leaderboard"),
)
_POD_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
_LOCAL_HOSTS = ("localhost", "127.0.0.1", "[::1]")

_SENTENCES = {
    "reconnect": (
        "OSSLedger no longer accepts this token. Create a new read token in OSSLedger under "
        "Settings, enter it in this plugin's settings, and reconnect."
    ),
    "not_configured": "Set the platform URL and a read-only personal API token in this plugin's settings.",
    "bad_url": "The platform URL must start with https:// (http:// is only allowed for a server on this computer).",
    "bad_pod": "That pod id is not valid. Check the pod id in this plugin's settings.",
    "pod_missing": "That pod was not found. Check the pod id in this plugin's settings.",
    "forbidden": "OSSLedger refused this read. The token may not be allowed to see this.",
    "slow_down": "OSSLedger says there were too many requests. Try again in a minute.",
    "unreachable": "OSSLedger did not answer. Check the platform URL and try again.",
    "failed": "OSSLedger could not give an answer this time. Try again in a minute.",
}


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """The token must never follow a redirect: it would be sent to wherever the Location points."""

    def redirect_request(self, *_args, **_kwargs):  # noqa: D401
        return None


_OPENER = urllib.request.build_opener(_NoRedirects)


def _checked_base(platform_url: str) -> str:
    """The platform address, only if the token may be sent to it: https, or a local server."""
    parsed = urllib.parse.urlsplit(platform_url)
    local = parsed.hostname is not None and ("[" + parsed.hostname + "]" in _LOCAL_HOSTS or parsed.hostname in _LOCAL_HOSTS)
    if parsed.scheme == "https" or (parsed.scheme == "http" and local):
        # No credentials in the address, and nothing after the path that the route would land inside.
        clean = parsed.hostname and not parsed.username and not parsed.password
        if clean and not parsed.query and not parsed.fragment:
            return platform_url.rstrip("/")
    raise ValueError("bad_url")


def platform_get(settings: dict, path: str) -> Any:
    """GET one of the three read routes on the member's platform with their read token."""
    if not any(route.fullmatch(path) for route in _PLATFORM_ROUTES):
        raise RefusedRoute(path)
    base = _checked_base(settings["platform_url"])
    request = urllib.request.Request(
        base + path,
        method="GET",
        headers={"authorization": "Bearer " + settings["token"], "accept": "application/json"},
    )
    with _OPENER.open(request, timeout=TIMEOUT_SECONDS) as response:  # noqa: S310 # nosec B310 - scheme and host checked above
        body = response.read(MAX_ANSWER_BYTES + 1)
    if len(body) > MAX_ANSWER_BYTES:
        raise ValueError("too_big")
    return json.loads(body.decode("utf-8") or "null")


def _failure(reason: str) -> dict:
    return {"ok": False, "reason": reason, "message": _SENTENCES[reason]}


def load_section(settings: dict, section: str) -> dict:
    """One panel section, as `{ok: true, data}` or `{ok: false, reason, message}`.

    The message is always a plain sentence: nothing the platform said, no status code and never
    the token is passed through.
    """
    if not settings["platform_url"] or not settings["token"]:
        return _failure("not_configured")
    if section == "needs":
        path = "/api/v1/prs?group=needs&limit=5"
    elif section == "alerts":
        path = "/api/v1/alerts"
    elif _POD_ID.fullmatch(settings["pod_id"]):
        path = "/api/v1/spaces/" + settings["pod_id"] + "/leaderboard"
    else:
        return _failure("bad_pod")
    try:
        return {"ok": True, "data": platform_get(settings, path)}
    except RefusedRoute:
        return _failure("failed")
    except ValueError as error:
        return _failure("bad_url") if str(error) == "bad_url" else _failure("failed")
    except urllib.error.HTTPError as error:
        error.close()
        if error.code == 401:
            return _failure("reconnect")
        if error.code == 403:
            return _failure("forbidden")
        if error.code == 404:
            return _failure("pod_missing" if section == "leaderboard" else "failed")
        if error.code == 429:
            return _failure("slow_down")
        return _failure("unreachable" if error.code >= 500 else "failed")
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        # A dropped, half-sent or garbled answer: the platform did not answer properly.
        return _failure("unreachable")


def status_payload(settings: dict) -> dict:
    """Whether the plugin is set up, and nothing else: never a value from the settings."""
    return {"configured": bool(settings["platform_url"] and settings["token"]), "has_pod": bool(settings["pod_id"])}


def _live_settings() -> dict:
    """The active profile's settings, read through the host's own accessors."""
    from agent.secret_scope import get_secret
    from hermes_cli.config import load_config_readonly

    return read_settings(load_config_readonly(), get_secret)


class _StandInRoute:
    """What `fastapi.APIRouter` records for a route, as far as the tests look at it."""

    def __init__(self, path: str, methods: set, endpoint: Callable[..., Any]) -> None:
        self.path = path
        self.methods = methods
        self.endpoint = endpoint


class _StandInRouter:
    """A tiny router for a machine without fastapi, so the route rules are checked there too.

    The host always has fastapi and mounts the real router; this one only records routes, which is
    all the unit tests inspect (which paths, which methods, whether a handler is a plain function).
    """

    def __init__(self) -> None:
        self.routes: list = []

    def get(self, path: str) -> Callable[[Callable[..., Any]], Callable[..., Any]]:
        def register(endpoint: Callable[..., Any]) -> Callable[..., Any]:
            self.routes.append(_StandInRoute(path, {"GET"}, endpoint))
            return endpoint

        return register


try:
    from fastapi import APIRouter
except ImportError:  # the host always has fastapi; a machine without it gets the stand-in
    APIRouter = _StandInRouter  # type: ignore[assignment,misc]

router = APIRouter()

# Plain `def`, not `async def`: each route makes a blocking network call, and the server runs a
# plain function in its thread pool instead of on the event loop every other request shares.


@router.get("/status")
def status() -> dict:
    return status_payload(_live_settings())


@router.get("/needs")
def needs() -> dict:
    return load_section(_live_settings(), "needs")


@router.get("/alerts")
def alerts() -> dict:
    return load_section(_live_settings(), "alerts")


@router.get("/leaderboard")
def leaderboard() -> dict:
    return load_section(_live_settings(), "leaderboard")
