"""Security regressions for the local Desktop sidecar (token + origin guard)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.server import create_desktop_app


TOKEN = "desktop-security-test-token"


def _app(tmp_path: Path):
    dist = tmp_path / "dist-web"
    dist.mkdir(parents=True, exist_ok=True)
    return create_desktop_app(data_dir=tmp_path / "data", dist_dir=dist)


def test_foreign_origin_is_rejected_even_without_token(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DSCRAWLER_DESKTOP_API_TOKEN", raising=False)
    monkeypatch.delenv("DSCRAWLER_ACTUATOR_API_TOKEN", raising=False)
    app = _app(tmp_path)
    with TestClient(app) as client:
        # Non-browser local clients (no Origin) keep working in open mode.
        assert client.get("/desktop/rules").status_code == 200
        # A cross-site page must not read or mutate anything.
        assert client.get("/desktop/bootstrap", headers={"Origin": "https://evil.example"}).status_code == 403
        resp = client.post(
            "/desktop/rules",
            headers={"Origin": "https://evil.example"},
            json={"workflow": {"version": "1.0", "id": "evil", "name": "evil", "description": "", "inputs": [], "stateSchema": [], "nodes": [], "edges": []}},
        )
        assert resp.status_code == 403
        # A WebSocket opened from a hostile page is refused.
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/actuator/sessions/demo", headers={"Origin": "https://evil.example"}):
                pass
        # The app's own origins remain usable.
        assert client.get("/desktop/rules", headers={"Origin": "dscrawler://app"}).status_code == 200
        assert client.get("/desktop/rules", headers={"Origin": "http://127.0.0.1:5174"}).status_code == 200


def test_api_token_is_required_for_http_and_websocket(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DSCRAWLER_DESKTOP_API_TOKEN", TOKEN)
    app = _app(tmp_path)
    headers = {"x-dscrawler-desktop-token": TOKEN}
    with TestClient(app) as client:
        # Unauthenticated requests are refused even with no Origin header.
        assert client.get("/desktop/rules").status_code == 401
        assert client.get("/desktop/bootstrap").status_code == 401
        assert client.get("/api/actuator/sessions").status_code == 401
        assert client.get("/desktop/rules", headers={"Origin": "https://evil.example"}).status_code == 401
        # Wrong token is refused.
        assert client.get("/desktop/rules", headers={"x-dscrawler-desktop-token": "wrong"}).status_code == 401
        # Correct token (header or Bearer) is accepted.
        assert client.get("/desktop/rules", headers=headers).status_code == 200
        assert client.get("/desktop/rules", headers={"Authorization": f"Bearer {TOKEN}"}).status_code == 200
        # A hostile preflight is rejected, not answered with CORS headers.
        preflight = client.options(
            "/desktop/rules",
            headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "POST"},
        )
        assert preflight.status_code == 403
        assert "access-control-allow-origin" not in preflight.headers
        # Low-sensitivity readiness/health routes stay open for the shell monitor.
        assert client.get("/desktop/ready").status_code == 200
        assert client.get("/desktop/health").status_code == 200
        # WebSocket requires the token (header or query parameter).
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/actuator/sessions/demo"):
                pass
        with client.websocket_connect(f"/ws/actuator/sessions/demo?token={TOKEN}") as ws:
            snapshot = ws.receive_json()
            assert snapshot["event"] == "browser.snapshot"
        # Mutations require the token as well: a cross-site POST cannot create a rule.
        evil = client.post(
            "/desktop/rules",
            headers={"Origin": "https://evil.example"},
            json={"workflow": {"version": "1.0", "id": "evil", "name": "evil", "description": "", "inputs": [], "stateSchema": [], "nodes": [], "edges": []}},
        )
        assert evil.status_code == 401
        created = client.post(
            "/desktop/rules",
            headers=headers,
            json={"workflow": {"version": "1.0", "id": "safe", "name": "safe", "description": "", "inputs": [], "stateSchema": [], "nodes": [], "edges": []}},
        )
        assert created.status_code == 200
        assert json.loads(created.text)["id"] == "safe"


def test_runtime_proxy_credentials_are_masked_and_preserved(tmp_path: Path) -> None:
    import sqlite3

    app = _app(tmp_path)
    with TestClient(app) as client:
        store = app.state.desktop_store
        saved = client.put(
            "/desktop/runtimes/rt_local_chrome",
            json={"proxyUrl": "http://proxy-user:super-secret-pw@proxy.example:8080"},
        )
        assert saved.status_code == 200
        body = saved.json()
        assert "super-secret-pw" not in saved.text
        assert body["proxyUrl"] == "http://proxy-user:***@proxy.example:8080"
        assert body["hasProxyCredentials"] is True

        # Raw storage still holds the real credential.
        with sqlite3.connect(store.db_path) as conn:
            raw = conn.execute("SELECT proxy_url FROM runtime_profiles WHERE id = 'rt_local_chrome'").fetchone()[0]
        assert raw == "http://proxy-user:super-secret-pw@proxy.example:8080"

        # Resubmitting the masked value (as the UI does) keeps the credential.
        resaved = client.put("/desktop/runtimes/rt_local_chrome", json={"proxyUrl": body["proxyUrl"]})
        assert resaved.status_code == 200
        with sqlite3.connect(store.db_path) as conn:
            raw2 = conn.execute("SELECT proxy_url FROM runtime_profiles WHERE id = 'rt_local_chrome'").fetchone()[0]
        assert raw2 == raw

        # Bootstrap responses never expose the credential.
        bootstrap = client.get("/desktop/bootstrap")
        assert "super-secret-pw" not in bootstrap.text


def test_error_text_is_redacted_before_returning(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from backend import server as server_mod
    from backend.safe_errors import mask_url_credentials, redact_sensitive_text

    assert mask_url_credentials("socks5://user:pw@host:1080") == "socks5://user:***@host:1080"
    text = redact_sensitive_text(
        "connect http://u:secret@proxy:8080 failed; token=abc123; Authorization: Bearer eyJabc.def"
    )
    assert "secret" not in text and "abc123" not in text and "eyJabc" not in text
    assert "token=***" in text

    monkeypatch.delenv("DSCRAWLER_DESKTOP_API_TOKEN", raising=False)
    app = _app(tmp_path / "redact")

    async def failing_test(kind, cfg):
        raise RuntimeError("connect http://u:topsecretpw@proxy:8080 failed?api_key=leakme")

    monkeypatch.setattr(server_mod, "test_output_target", failing_test)
    with TestClient(app) as client:
        resp = client.post(
            "/desktop/output-targets/test",
            json={"kind": "webhook", "config": {"url": "https://example.invalid/hook"}},
        )
        assert resp.status_code == 400
        assert "topsecretpw" not in resp.text
        assert "leakme" not in resp.text
