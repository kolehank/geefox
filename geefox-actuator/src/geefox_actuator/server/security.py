"""Shared local-service security helpers for the Actuator / Agent / Desktop sidecars.

The desktop app exposes powerful local capabilities (browser control, workflow
execution, file/script nodes).  Those capabilities must never be reachable from
an arbitrary web page or an unprivileged local process:

* Browser origins are restricted to the app's own custom scheme and local dev
  servers (``dscrawler://app``, Vite ports 5173/5174).
* When an API token is configured (packaged Desktop always sets one), every
  non-exempt HTTP/WebSocket request must present it.
"""

from __future__ import annotations

import hmac
import json
import os
from urllib.parse import parse_qs

DEFAULT_ALLOWED_ORIGINS = frozenset(
    {
        "dscrawler://app",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:5174",
        "http://localhost:5174",
    }
)

TOKEN_HEADER_NAMES = (
    b"x-dscrawler-desktop-token",
    b"x-dscrawler-api-token",
)

DESKTOP_TOKEN_ENV = "DSCRAWLER_DESKTOP_API_TOKEN"
AGENT_TOKEN_ENV = "DSCRAWLER_AGENT_API_TOKEN"
ACTUATOR_TOKEN_ENV = "DSCRAWLER_ACTUATOR_API_TOKEN"


def allowed_origins() -> set[str]:
    origins = set(DEFAULT_ALLOWED_ORIGINS)
    extra = os.getenv("DSCRAWLER_ALLOWED_ORIGINS", "")
    for item in extra.split(","):
        clean = item.strip().rstrip("/").lower()
        if clean:
            origins.add(clean)
    return origins


def _normalize_origin(origin: str | None) -> str:
    return str(origin or "").strip().rstrip("/").lower()


def is_origin_allowed(origin: str | None) -> bool:
    # Non-browser clients (Electron main process, CLI, tests) send no Origin.
    if not origin:
        return True
    return _normalize_origin(origin) in allowed_origins()


def api_token(
    env_names: tuple[str, ...] = (
        DESKTOP_TOKEN_ENV,
        ACTUATOR_TOKEN_ENV,
        AGENT_TOKEN_ENV,
    ),
) -> str:
    for name in env_names:
        value = os.getenv(name, "").strip()
        if value:
            return value
    return ""


def _header_value(raw_headers: list[tuple[bytes, bytes]], names: tuple[bytes, ...]) -> str:
    for raw_name, raw_value in raw_headers:
        if raw_name.lower() in names:
            return raw_value.decode("latin-1").strip()
    return ""


def request_token(raw_headers: list[tuple[bytes, bytes]], query_string: bytes = b"") -> str:
    header = _header_value(raw_headers, TOKEN_HEADER_NAMES)
    if header:
        return header
    auth = _header_value(raw_headers, (b"authorization",))
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    if query_string:
        try:
            values = parse_qs(query_string.decode("latin-1")).get("token") or []
        except (UnicodeDecodeError, ValueError):
            values = []
        if values:
            return str(values[0]).strip()
    return ""


class LocalServiceGuard:
    """ASGI middleware enforcing origin + token checks for HTTP and WebSocket."""

    def __init__(
        self,
        app,
        *,
        token_env: tuple[str, ...] = (),
        exempt_paths: tuple[str, ...] = (),
        exempt_prefixes: tuple[str, ...] = (),
        service_name: str = "local service",
    ) -> None:
        self.app = app
        self.token_env = tuple(token_env)
        self.exempt_paths = frozenset(exempt_paths)
        self.exempt_prefixes = tuple(exempt_prefixes)
        self.service_name = service_name

    def _exempt(self, path: str) -> bool:
        if path in self.exempt_paths:
            return True
        return any(path.startswith(prefix) for prefix in self.exempt_prefixes)

    async def _reject_http(self, scope, receive, send, status: int, detail: str) -> None:
        body = json.dumps({"detail": detail}, ensure_ascii=False).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json; charset=utf-8"),
                    (b"content-length", str(len(body)).encode("ascii")),
                    (b"cache-control", b"no-store"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})

    async def _reject_websocket(self, send, code: int = 1008) -> None:
        await send({"type": "websocket.close", "code": code})

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return

        path = str(scope.get("path") or "")
        if self._exempt(path):
            await self.app(scope, receive, send)
            return

        raw_headers = list(scope.get("headers") or [])
        origin = _header_value(raw_headers, (b"origin",)) or None
        token = api_token(self.token_env) if self.token_env else ""

        if scope["type"] == "websocket":
            if token:
                presented = request_token(raw_headers, scope.get("query_string") or b"")
                if not hmac.compare_digest(presented, token):
                    await self._reject_websocket(send)
                    return
            elif not is_origin_allowed(origin):
                await self._reject_websocket(send)
                return
            await self.app(scope, receive, send)
            return

        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method") or "GET").upper()
        # CORS preflight is answered by the CORS middleware for allowlisted
        # origins and rejected outright for everyone else.
        if method == "OPTIONS":
            if origin and not is_origin_allowed(origin):
                await self._reject_http(scope, receive, send, 403, "Origin not allowed")
                return
            await self.app(scope, receive, send)
            return

        if token:
            presented = request_token(raw_headers)
            if not hmac.compare_digest(presented, token):
                await self._reject_http(scope, receive, send, 401, "Missing or invalid API token")
                return
        elif origin and not is_origin_allowed(origin):
            await self._reject_http(scope, receive, send, 403, "Origin not allowed")
            return

        await self.app(scope, receive, send)
