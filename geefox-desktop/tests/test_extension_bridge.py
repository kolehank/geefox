"""Tests for DsCrawler MV3 browser extension bridge, VirtualCDPServer, store/server wiring, and Agent adaptation."""

from __future__ import annotations

import asyncio
from contextlib import suppress
import html
import json
import os
import struct
from pathlib import Path
import sys
import time
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient
from playwright.async_api import async_playwright
import pytest
from starlette.websockets import WebSocketDisconnect

from backend import extension_bridge, server
from backend.extension_bridge import (
    ExtensionBridgeHub,
    ExtensionBrowserProvider,
    VirtualCDPServer,
    normalize_extension_config,
)
from backend.server import create_desktop_app
from backend.store import DesktopStore
from geefox_actuator.browser.proxy import ProxySpec
from geefox_actuator.browser.session import BrowserSession
from geefox_agent.agent import _fetch_desktop_context, build_agent_system_prompt
from geefox_agent.graph_builder import CanvasGraphBuilder
from geefox_agent.toolkit import ActuatorToolkit


class _FakeExtensionClient:
    """In-memory mock of ExtensionClient responding to VirtualCDPServer RPCs."""

    def __init__(self) -> None:
        self.client_id = "ext_fake_1"
        self.is_connected = True
        self.browser_name = "chrome"
        self.product = "Chrome/136.0.0.0"
        self.user_agent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/136.0.0.0"
        self.extension_version = "1.0.0"
        self.runtime_id = "rt_extension_bridge"
        self.authorized_tab_id: int | None = None
        self.managed_tab_count = 0
        self._cdp_servers: set[VirtualCDPServer] = set()
        self._next_tab_id = 100
        self.tab_urls: dict[int, str] = {}
        self.rpc_log: list[tuple[str, dict[str, Any]]] = []
        self.closed_tabs: list[int] = []
        self.cookies: list[dict[str, Any]] = [
            {
                "name": "session_id",
                "value": "real_user_cookie_value",
                "domain": "example.com",
                "path": "/",
                "expires": -1,
                "size": 30,
                "httpOnly": True,
                "secure": True,
                "session": True,
                "priority": "Medium",
            }
        ]

    def register_cdp_server(self, server: VirtualCDPServer) -> None:
        self._cdp_servers.add(server)

    def unregister_cdp_server(self, server: VirtualCDPServer) -> None:
        self._cdp_servers.discard(server)

    async def rpc(self, method: str, params: dict[str, Any] | None = None, *, timeout: float = 25.0) -> Any:
        del timeout
        payload = dict(params or {})
        self.rpc_log.append((method, payload))
        if method == "get_browser_info":
            return {
                "protocolVersion": "1.3",
                "product": self.product,
                "userAgent": self.user_agent,
                "browserName": self.browser_name,
            }
        if method == "create_tab":
            tab_id = self._next_tab_id
            self._next_tab_id += 1
            self.managed_tab_count += 1
            tab_url = str(payload.get("url") or "about:blank")
            self.tab_urls[tab_id] = tab_url
            return {
                "tabId": tab_id,
                "targetId": f"geefox_tab_{tab_id}",
                "url": tab_url,
                "title": "New Tab",
                "windowId": 1,
                "ownedByGeeFox": True,
            }
        if method == "close_tab":
            tid = int(payload["tabId"])
            self.closed_tabs.append(tid)
            self.managed_tab_count = max(0, self.managed_tab_count - 1)
            return {"success": True}
        if method == "get_window_for_tab":
            return {
                "windowId": 1,
                "bounds": {"left": 0, "top": 0, "width": 1440, "height": 900, "windowState": "normal"},
            }
        if method == "get_cookies":
            return {"cookies": list(self.cookies)}
        if method == "cdp_send":
            cdp_method = str(payload.get("method") or "")
            tab_id = int(payload["tabId"])
            cdp_params = payload.get("params") or {}
            if cdp_method == "Page.getFrameTree":
                frame_url = self.tab_urls.get(tab_id, "about:blank")
                return {
                    "frameTree": {
                        "frame": {
                            "id": f"geefox_tab_{tab_id}",
                            "loaderId": f"loader_{tab_id}",
                            "url": frame_url,
                            "domainAndRegistry": "",
                            "securityOrigin": "://",
                            "mimeType": "text/html",
                        }
                    }
                }
            if cdp_method == "Page.createIsolatedWorld":
                return {"executionContextId": tab_id * 10 + 1}
            if cdp_method == "Page.navigate":
                nav_url = str(cdp_params.get("url") or "about:blank")
                self.tab_urls[tab_id] = nav_url
                for srv in list(self._cdp_servers):
                    asyncio.create_task(
                        srv.on_extension_cdp_event(
                            tab_id,
                            None,
                            "Page.frameNavigated",
                            {
                                "frame": {
                                    "id": f"geefox_tab_{tab_id}",
                                    "loaderId": f"loader_{tab_id}_nav",
                                    "url": nav_url,
                                    "securityOrigin": nav_url,
                                    "mimeType": "text/html",
                                }
                            },
                        )
                    )
                    asyncio.create_task(
                        srv.on_extension_cdp_event(
                            tab_id,
                            None,
                            "Page.loadEventFired",
                            {"timestamp": 1.0},
                        )
                    )
                return {"frameId": f"frame_{tab_id}", "loaderId": f"loader_{tab_id}_nav"}
            if cdp_method == "Runtime.evaluate":
                return {"result": {"type": "number", "value": 42}}
            return {}
        return {}


def test_store_seeds_migrates_and_persists_extension_runtime(tmp_path: Path) -> None:
    store = DesktopStore(data_dir=tmp_path)
    runtimes = store.list_runtimes()
    ext_rt = next(rt for rt in runtimes if rt["id"] == "rt_extension_bridge")

    assert ext_rt["name"] == "DsCrawler 插件连接"
    assert ext_rt["kind"] == "extension-bridge"
    assert ext_rt["logoKey"] == "geefox"
    assert ext_rt["connectionMode"] == "connect"
    assert ext_rt["headless"] is False
    assert ext_rt["extensionConfig"] == {
        "targetBrowser": "auto",
        "profileDirectory": "",
        "tabOpenMode": "background",
    }

    token1 = store.get_or_create_extension_pair_token()
    assert len(token1) >= 20
    store2 = DesktopStore(data_dir=tmp_path)
    assert store2.get_or_create_extension_pair_token() == token1

    updated = store2.update_runtime(
        "rt_extension_bridge",
        {
            "headless": True,  # ignored / coerced back to False for extension-bridge
            "connectionMode": "launch",  # coerced back to connect
            "extensionConfig": {
                "targetBrowser": "edge",
                "profileDirectory": "Profile 2",
                "tabOpenMode": "authorized_first",
            },
        },
    )
    assert updated["connectionMode"] == "connect"
    assert updated["headless"] is False
    assert updated["extensionConfig"] == {
        "targetBrowser": "edge",
        "profileDirectory": "Profile 2",
        "tabOpenMode": "authorized_first",
    }

    # Existing DB missing rt_extension_bridge gets auto-migrated cleanly
    with store2._connect() as conn, conn:
        conn.execute("DELETE FROM runtime_profiles WHERE id = 'rt_extension_bridge'")
    migrated = DesktopStore(data_dir=tmp_path)
    restored = migrated.get_runtime("rt_extension_bridge")
    assert restored["logoKey"] == "geefox"
    assert restored["connectionMode"] == "connect"


def test_extension_ws_auth_origin_and_http_routes(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist-web"
    dist_dir.mkdir(parents=True, exist_ok=True)
    app = create_desktop_app(data_dir=tmp_path, dist_dir=dist_dir, listen_port=18765)

    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        token = store.get_or_create_extension_pair_token()

        health = client.get("/desktop/health").json()
        assert health["status"] == "ok"
        assert "activeRuntime" in health
        assert health["activeRuntime"]["id"] in {r["id"] for r in store.list_runtimes()}

        status0 = client.get("/desktop/extension/status").json()
        assert status0["connected"] is False
        assert status0["listenPort"] == 18765
        assert status0["extensionDirExists"] is True
        assert "chrome" in status0["userProfiles"] and "edge" in status0["userProfiles"]

        # An unknown/forged wake token must not reveal the permanent pairing token.
        forged_resp = client.get("/desktop/extension/wake", params={"token": "not-a-real-wake-token"})
        assert forged_resp.status_code == 200
        assert token not in html.unescape(forged_resp.text)

        wake_token = app.state.extension_hub.issue_wake_token()
        wake_resp = client.get("/desktop/extension/wake", params={"token": wake_token, "runtimeId": "rt_extension_bridge"})
        assert wake_resp.status_code == 200
        assert 'name="geefox-extension-wake"' in wake_resp.text
        unescaped_wake = html.unescape(wake_resp.text)
        assert token in unescaped_wake
        assert f'"wakeToken": "{wake_token}"' in unescaped_wake

        # Invalid token rejected
        with pytest.raises(WebSocketDisconnect) as exc_bad_tok:
            with client.websocket_connect(
                "/desktop/ws/extension?token=wrong",
                headers={"origin": "chrome-extension://testext"},
            ):
                pass
        assert exc_bad_tok.value.code == 4401

        # Evil web origin rejected even with valid token
        with pytest.raises(WebSocketDisconnect) as exc_bad_origin:
            with client.websocket_connect(
                f"/desktop/ws/extension?token={token}",
                headers={"origin": "https://evil.example.com"},
            ):
                pass
        assert exc_bad_origin.value.code == 4403

        # Switch default runtime to extension bridge and connect extension WS
        store.set_default_runtime("rt_extension_bridge")
        with client.websocket_connect(
            f"/desktop/ws/extension?token={token}",
            headers={"origin": "chrome-extension://geefoxextension"},
        ) as ws:
            ws.send_text(
                json.dumps(
                    {
                        "type": "hello",
                        "browserName": "edge",
                        "product": "Edg/136.0.0.0",
                        "extensionVersion": "1.0.0",
                        "runtimeId": "rt_extension_bridge",
                        "managedTabCount": 1,
                    }
                )
            )
            ws.send_text(json.dumps({"type": "ping", "ts": 123}))
            pong = json.loads(ws.receive_text())
            assert pong["type"] == "pong"
            assert pong["ts"] == 123

            status1 = client.get("/desktop/extension/status").json()
            assert status1["connected"] is True
            assert status1["clients"][0]["browserName"] == "edge"

            health2 = client.get("/desktop/health").json()
            assert health2["activeRuntime"]["kind"] == "extension-bridge"
            assert health2["activeRuntime"]["extensionConnected"] is True


def test_extension_bridge_accepts_pair_token_as_websocket_subprotocol(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist-web"
    dist_dir.mkdir(parents=True, exist_ok=True)
    app = create_desktop_app(data_dir=tmp_path, dist_dir=dist_dir, listen_port=18768)
    with TestClient(app) as client:
        token = app.state.desktop_store.get_or_create_extension_pair_token()
        with client.websocket_connect(
            "/desktop/ws/extension",
            subprotocols=["dscrawler-pair", f"pair.{token}"],
            headers={"origin": "chrome-extension://testext"},
        ) as ws:
            ws.send_text(json.dumps({
                "type": "hello",
                "browserName": "chrome",
                "product": "Chrome/137.0.0.0",
                "instanceId": "subproto:chrome",
                "extensionVersion": "1.0.0",
                "runtimeId": "rt_extension_bridge",
            }))
            ws.send_text(json.dumps({"type": "ping", "ts": 7}))
            pong = json.loads(ws.receive_text())
            assert pong["type"] == "pong" and pong["ts"] == 7
            assert client.get("/desktop/extension/status").json()["connected"] is True


def test_virtual_cdp_playwright_handshake_and_session_guards(tmp_path: Path) -> None:
    async def _run() -> None:
        fake_client = _FakeExtensionClient()
        cdp_server = VirtualCDPServer(fake_client, tab_open_mode="background")
        ws_url = await cdp_server.start()
        pw = await async_playwright().start()
        browser = None
        try:
            browser = await pw.chromium.connect_over_cdp(ws_url, timeout=15000)
            assert len(browser.contexts) == 1
            context = browser.contexts[0]

            page = await context.new_page()
            assert any(m == "create_tab" for m, _ in fake_client.rpc_log)

            cdp_sess = await context.new_cdp_session(page)
            ver = await cdp_sess.send("Browser.getVersion")
            assert ver["product"] == "Chrome/136.0.0.0"
            await cdp_sess.detach()

            cookies = await context.cookies()
            assert any(c["name"] == "session_id" and c["value"] == "real_user_cookie_value" for c in cookies)

            # Popup target initiated from extension triggers Playwright's page popup listener
            fake_client.tab_urls[555] = "https://example.com/detail"
            popup_future = context.wait_for_event("page", timeout=5000)
            await cdp_server.on_popup_attached(
                {
                    "tabId": 555,
                    "targetId": "geefox_tab_555",
                    "openerTabId": 100,
                    "url": "https://example.com/detail",
                    "title": "Detail",
                }
            )
            popup_page = await popup_future
            assert "detail" in popup_page.url

            # BrowserSession respects ExtensionBrowserProvider capability guards
            provider = ExtensionBrowserProvider(
                None,
                extension_config=normalize_extension_config({"targetBrowser": "chrome", "tabOpenMode": "background"}),
            )
            assert provider.preserves_user_viewport is True
            assert provider.page_scoped_routing_only is True
            assert provider.supports_proxy_override is False
            assert provider.supports_cloak_fingerprint is False

            session = BrowserSession(session_id="ext_sess", provider=provider, headless=False, artifact_dir=str(tmp_path))
            session.context = context
            session.page = page
            await session.apply_browser_config(
                page,
                {"viewport": {"width": 800, "height": 600}, "blocked_types": {"image"}},
            )
            # Viewport must NOT have been resized on user's window
            assert page.viewport_size is None
            # Routing registered at page scope cleanly
            await page.unroute("**/*")

            with pytest.raises(RuntimeError, match="不支持动态切换"):
                await session.switch_proxy(ProxySpec(protocol="http", host="127.0.0.1", port=8888))
        finally:
            if browser is not None:
                with suppress(Exception):
                    await browser.close()
            await cdp_server.close(close_owned_tabs=True)
            await pw.stop()

        # Closing VirtualCDPServer closes tabs owned by DsCrawler (initial + popup)
        assert set(fake_client.closed_tabs) >= {100, 555}

    asyncio.run(_run())


def test_agent_adaptation_for_extension_bridge(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path, dist_dir=tmp_path / "dist")
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        store.set_default_runtime("rt_extension_bridge")
        health_payload = client.get("/desktop/health").json()
        assert health_payload["activeRuntime"]["kind"] == "extension-bridge"

    # Prompt adapts cleanly when active_runtime is extension-bridge
    prompt_ext = build_agent_system_prompt(
        {"id": "wf_1", "name": "Test Workflow", "nodes": [], "edges": []},
        schedules_enabled=True,
        available_proxies=[{"id": "px_1", "name": "US Proxy", "protocol": "http", "host": "1.2.3.4", "port": 8080}],
        active_runtime={
            "id": "rt_extension_bridge",
            "name": "DsCrawler 插件连接",
            "kind": "extension-bridge",
            "extensionConnected": True,
            "targetBrowser": "chrome",
        },
    )
    assert "DsCrawler 扩展" in prompt_ext
    assert "actuator_set_session_proxy" in prompt_ext and "禁止调用" in prompt_ext
    assert "autoProxySwitched" not in prompt_ext
    assert "CloakBrowser 深度指纹" not in prompt_ext
    assert "cloak.*" in prompt_ext and "禁止添加" in prompt_ext

    # Toolkit blocks actuator_set_session_proxy and skips recon proxy auto-fallback
    builder = CanvasGraphBuilder({"id": "wf_1", "name": "Test", "nodes": [], "edges": []})
    toolkit = ActuatorToolkit(
        graph_builder=builder,
        actuator_url="http://127.0.0.1:8765",
        active_runtime={"id": "rt_extension_bridge", "kind": "extension-bridge"},
    )
    proxy_res, _, _ = asyncio.run(toolkit._tool_set_session_proxy({"mode": "profile", "proxyId": "px_1"}))
    assert proxy_res["ok"] is False
    assert proxy_res["errorCode"] == "PROXY_UNSUPPORTED_IN_EXTENSION_MODE"

    with patch.object(toolkit, "_use_remote_actuator", new=AsyncMock(return_value=True)), \
         patch.object(toolkit, "_fetch_desktop_proxies", new=AsyncMock(return_value=[{"id": "px_1", "host": "1.2.3.4", "port": 8080}])) as mock_fetch, \
         patch("geefox_agent.toolkit.httpx.AsyncClient") as mock_http:
        resp_mock = AsyncMock()
        resp_mock.is_success = True
        resp_mock.json = lambda: {"sessionId": "s1", "dom": {"url": "chrome-error://chromewebdata/"}}
        client_inst = AsyncMock()
        client_inst.__aenter__ = AsyncMock(return_value=client_inst)
        client_inst.__aexit__ = AsyncMock(return_value=False)
        client_inst.post = AsyncMock(return_value=resp_mock)
        mock_http.return_value = client_inst

        with pytest.raises(RuntimeError, match="chrome-error"):
            asyncio.run(toolkit._tool_recon_page({"url": "https://example.com", "proxyMode": "profile", "proxyId": "px_1"}))
        # Proxy fields stripped & fallback never queried in extension mode
        sent_payload = client_inst.post.call_args.kwargs["json"]
        assert "proxyMode" not in sent_payload and "proxyId" not in sent_payload
        mock_fetch.assert_not_called()

    # Check _fetch_desktop_context fallback when legacy mock omits activeRuntime
    async def _check_legacy() -> dict[str, Any]:
        with patch("geefox_agent.agent.httpx.AsyncClient") as mock_http:
            resp = AsyncMock()
            resp.is_success = True
            resp.json = lambda: {"status": "ok", "service": "dscrawler-desktop"}
            inst = AsyncMock()
            inst.__aenter__ = AsyncMock(return_value=inst)
            inst.__aexit__ = AsyncMock(return_value=False)
            inst.get = AsyncMock(return_value=resp)
            mock_http.return_value = inst
            return await _fetch_desktop_context("http://127.0.0.1:8765")

    legacy_ctx = asyncio.run(_check_legacy())
    assert legacy_ctx == {"isDesktop": True, "activeRuntime": None}


def test_clean_user_browser_env_strips_electron_crashpad_and_geefox(monkeypatch: pytest.MonkeyPatch) -> None:
    from backend.runtime_providers import _clean_user_browser_env

    monkeypatch.setenv("CHROME_CRASHPAD_PIPE_NAME", "\\\\.\\pipe\\crashpad_123")
    monkeypatch.setenv("ELECTRON_RUN_AS_NODE", "1")
    monkeypatch.setenv("electron_custom", "val")
    monkeypatch.setenv("GEEFOX_DESKTOP_SHUTDOWN_TOKEN", "abc")
    monkeypatch.setenv("DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN", "abc")
    monkeypatch.setenv("PYTHONPATH", "C:\\custom\\py")
    monkeypatch.setenv("UV_CACHE_DIR", "C:\\uv")
    monkeypatch.setenv("GF_KEEP_TEST_VAR", "keep-me")

    cleaned = _clean_user_browser_env()
    assert "CHROME_CRASHPAD_PIPE_NAME" not in cleaned
    assert "ELECTRON_RUN_AS_NODE" not in cleaned
    assert "electron_custom" not in cleaned
    assert "GEEFOX_DESKTOP_SHUTDOWN_TOKEN" not in cleaned
    assert "DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN" not in cleaned
    assert "PYTHONPATH" not in cleaned
    assert "UV_CACHE_DIR" not in cleaned
    assert cleaned.get("GF_KEEP_TEST_VAR") == "keep-me"


def test_sidecar_job_limits_allow_breakaway(monkeypatch: pytest.MonkeyPatch) -> None:
    import ctypes
    from backend import windows_sidecars

    if sys.platform != "win32":
        pytest.skip("Windows-only Job Object flags test")

    captured_flags: list[int] = []
    fake_api = MagicMock()
    fake_api.CreateJobObjectW.return_value = 999
    fake_api.AssignProcessToJobObject.return_value = 1

    def _capture_set_info(_job: Any, _cls: Any, ptr: Any, _size: int) -> int:
        limits = ctypes.cast(ptr, ctypes.POINTER(windows_sidecars.JobLimits)).contents
        captured_flags.append(int(limits.basic.flags))
        return 1

    fake_api.SetInformationJobObject.side_effect = _capture_set_info
    monkeypatch.setattr(windows_sidecars, "_kernel", lambda: fake_api)
    monkeypatch.delenv("GEEFOX_DESKTOP_OWNER_PID", raising=False)

    windows_sidecars.contain_sidecar("0" * 32, "actuator")
    assert captured_flags == [windows_sidecars.KILL_ON_JOB_CLOSE | windows_sidecars.BREAKAWAY_OK]


def test_windows_explorer_launcher_spawns_clean_detached_process(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if sys.platform != "win32":
        pytest.skip("Windows-only explorer.exe parent launch test")

    from backend.runtime_providers import (
        _clean_user_browser_env,
        _find_session_explorer_pid,
        _launch_windows_via_explorer,
    )

    exp_pid = _find_session_explorer_pid()
    if not exp_pid:
        pytest.skip("No explorer.exe process found in current Windows session")

    # Use base pythonw.exe directly (IMAGE_SUBSYSTEM_WINDOWS_GUI, no venv shim)
    base_exe = Path(getattr(sys, "_base_executable", sys.executable))
    pyw_exe = base_exe.with_name("pythonw.exe")
    if not pyw_exe.is_file():
        pyw_exe = Path(sys.executable).with_name("pythonw.exe")
    if not pyw_exe.is_file():
        pytest.skip("pythonw.exe not available")

    monkeypatch.setenv("CHROME_CRASHPAD_PIPE_NAME", "\\\\.\\pipe\\contaminated")
    monkeypatch.setenv("ELECTRON_NO_ATTACH_CONSOLE", "1")
    clean_env = _clean_user_browser_env()
    marker = tmp_path / "spawn_probe.json"
    probe_script = tmp_path / "probe_script.py"
    probe_script.write_text(
        "\n".join([
            "import ctypes, json, os",
            "in_job = ctypes.c_int(0)",
            "ctypes.windll.kernel32.IsProcessInJob(ctypes.windll.kernel32.GetCurrentProcess(), None, ctypes.byref(in_job))",
            f"with open({str(marker)!r}, 'w', encoding='utf-8') as f:",
            "    json.dump({",
            "        'pid': os.getpid(),",
            "        'ppid': os.getppid(),",
            "        'inJob': in_job.value,",
            "        'cwd': os.getcwd(),",
            "        'hasCrashpad': 'CHROME_CRASHPAD_PIPE_NAME' in os.environ,",
            "        'hasElectron': any(k.upper().startswith('ELECTRON_') for k in os.environ),",
            "    }, f)",
        ]),
        encoding="utf-8",
    )
    launched = _launch_windows_via_explorer([str(pyw_exe), str(probe_script)], clean_env, str(tmp_path))
    assert launched is True

    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline and not marker.is_file():
        time.sleep(0.05)
    assert marker.is_file(), "Child process spawned via explorer.exe did not produce probe output"
    info = json.loads(marker.read_text(encoding="utf-8"))
    if str(base_exe.parent).lower() == str(pyw_exe.parent).lower():
        assert info["ppid"] == exp_pid
    else:
        assert info["ppid"] != os.getpid()
    assert info["inJob"] == 0
    assert Path(info["cwd"]).resolve() == tmp_path.resolve()
    assert info["hasCrashpad"] is False
    assert info["hasElectron"] is False


def test_extension_client_rpc_timeout_raises_descriptive_error() -> None:
    from backend.extension_bridge import ExtensionClient

    fake_ws = AsyncMock()
    fake_ws.send_text = AsyncMock(return_value=None)
    client = ExtensionClient("ext_timeout_1", fake_ws)

    async def _run() -> None:
        with pytest.raises(RuntimeError) as exc_info:
            await client.rpc("create_tab", {"url": "https://example.com"}, timeout=0.05)
        msg = str(exc_info.value)
        assert "create_tab" in msg and "超时" in msg

    asyncio.run(_run())


def test_extension_hub_evicts_duplicate_instance_id(tmp_path: Path) -> None:
    dist_dir = tmp_path / "dist-web"
    dist_dir.mkdir(parents=True, exist_ok=True)
    app = create_desktop_app(data_dir=tmp_path, dist_dir=dist_dir, listen_port=18766)

    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        token = store.get_or_create_extension_pair_token()
        headers = {"origin": "chrome-extension://extdupcheck"}

        with client.websocket_connect(f"/desktop/ws/extension?token={token}", headers=headers) as ws1:
            ws1.send_text(
                json.dumps(
                    {
                        "type": "hello",
                        "browserName": "chrome",
                        "product": "Chrome/136.0.0.0",
                        "instanceId": "extdupcheck:chrome",
                        "extensionVersion": "1.0.0",
                    }
                )
            )
            ws1.send_text(json.dumps({"type": "ping", "ts": 1}))
            assert json.loads(ws1.receive_text())["type"] == "pong"

            with client.websocket_connect(f"/desktop/ws/extension?token={token}", headers=headers) as ws2:
                ws2.send_text(
                    json.dumps(
                        {
                            "type": "hello",
                            "browserName": "chrome",
                            "product": "Chrome/137.0.0.0",
                            "instanceId": "extdupcheck:chrome",
                            "extensionVersion": "1.0.0",
                        }
                    )
                )
                ws2.send_text(json.dumps({"type": "ping", "ts": 2}))
                assert json.loads(ws2.receive_text())["type"] == "pong"

                status = client.get("/desktop/extension/status").json()
                assert len(status["clients"]) == 1
                assert status["clients"][0]["product"] == "Chrome/137.0.0.0"


def _assert_extension_install_routes(client: TestClient, expected: Path, source: Path) -> None:
    opened = client.post("/desktop/extension/open-folder")
    assert opened.status_code == 200 and opened.json()["path"] == str(expected)
    status = client.get("/desktop/extension/status").json()
    assert status["extensionDirExists"] and status["extensionDir"] == str(expected)
    assert (expected / "manifest.json").read_bytes() == (source / "manifest.json").read_bytes()
    for language in ("zh-CN", "en-US"):
        wake = client.get("/desktop/extension/wake", params={"lang": language})
        assert wake.status_code == 200
        assert str(expected) in html.unescape(wake.text)
        assert str(source) not in html.unescape(wake.text)


@pytest.mark.parametrize("initially_blocked", [False, True])
def test_macos_extension_installation_paths(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, initially_blocked: bool) -> None:
    resources = tmp_path / "DsCrawler.app" / "Contents" / "Resources"
    source = resources / "extension"
    source.mkdir(parents=True)
    (source / "manifest.json").write_text('{"manifest_version":3}', encoding="utf-8")
    mac_home = tmp_path / "Mac User"
    support = mac_home / "Library" / "Application Support"
    expected = support / "DsCrawler" / "Browser Extension"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: mac_home))
    monkeypatch.setattr(extension_bridge, "__file__", str(resources / "backend" / "extension_bridge.py"))
    monkeypatch.setattr(extension_bridge, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setattr(extension_bridge, "discover_user_browser_profiles", lambda kind: [])
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="darwin"))
    finder = MagicMock()
    monkeypatch.setattr(server, "subprocess", SimpleNamespace(Popen=finder))

    if initially_blocked:
        support.parent.mkdir(parents=True)
        support.touch()  # Prevent the export until the next user-initiated attempt.
    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist")
    with TestClient(app) as client:
        if initially_blocked:
            status = client.get("/desktop/extension/status").json()
            assert not status["extensionDirExists"] and not status["extensionDir"]
            wake = client.get("/desktop/extension/wake", params={"lang": "zh-CN"})
            assert "重新准备并打开扩展目录" in wake.text
            assert str(source) not in html.unescape(wake.text)
            assert client.post("/desktop/extension/open-folder").status_code == 500
            finder.assert_not_called()
            support.unlink()
        else:
            assert client.get("/desktop/extension/status").json()["extensionDir"] == str(expected)

        _assert_extension_install_routes(client, expected, source)
        finder.assert_called_once_with(["open", str(expected)])


@pytest.mark.parametrize("custom_xdg", [True, False])
def test_linux_appimage_extension_survives_remount(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, custom_xdg: bool) -> None:
    user_home = tmp_path / "linux-user"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: user_home))
    if custom_xdg:
        data_home = tmp_path / "User Data"
        monkeypatch.setenv("XDG_DATA_HOME", str(data_home))
    else:
        data_home = user_home / ".local" / "share"
        monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    expected = data_home / "dscrawler" / "browser-extension"
    image = tmp_path / "DsCrawler.AppImage"
    image.touch()
    monkeypatch.setenv("APPIMAGE", str(image))
    monkeypatch.setattr(extension_bridge, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(extension_bridge, "discover_user_browser_profiles", lambda kind: [])
    monkeypatch.setattr(server, "sys", SimpleNamespace(platform="linux"))
    opener = MagicMock()
    monkeypatch.setattr(server, "subprocess", SimpleNamespace(Popen=opener))

    for mount in (".mount_DsCrawler123", ".mount_DsCrawler456"):
        appdir = tmp_path / mount
        monkeypatch.setenv("APPDIR", str(appdir))
        resources = appdir / "resources"
        source = resources / "extension"
        source.mkdir(parents=True)
        (source / "manifest.json").write_text('{"manifest_version":3}', encoding="utf-8")
        (source / "worker.js").write_text(f"// bundle {mount}", encoding="utf-8")
        monkeypatch.setattr(extension_bridge, "__file__", str(resources / "backend" / "extension_bridge.py"))
        app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist")
        with TestClient(app) as client:
            _assert_extension_install_routes(client, expected, source)
            assert (expected / "worker.js").read_text(encoding="utf-8") == f"// bundle {mount}"
            opener.assert_called_once_with(["xdg-open", str(expected)])
            opener.reset_mock()


@pytest.mark.parametrize(("platform", "relative_source"), [
    ("darwin", "repo/geefox-extension"),
    ("linux", "opt/DsCrawler/resources/extension"),
    ("win32", "Program Files/DsCrawler/resources/extension"),
])
def test_stable_extension_source_used_in_place(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, platform: str, relative_source: str,
) -> None:
    source = tmp_path / relative_source
    source.mkdir(parents=True)
    (source / "manifest.json").write_text("{}", encoding="utf-8")
    if platform == "win32":
        monkeypatch.setenv("APPIMAGE", str(tmp_path / "DsCrawler.AppImage"))
        monkeypatch.setenv("APPDIR", str(source.parent))
    else:
        monkeypatch.delenv("APPIMAGE", raising=False)
        monkeypatch.delenv("APPDIR", raising=False)
    monkeypatch.setattr(extension_bridge, "sys", SimpleNamespace(platform=platform))
    with patch.object(extension_bridge, "prepare_extension_folder") as export:
        hub = ExtensionBridgeHub(store=MagicMock(), extension_dir=source)
        assert hub.prepare_extension_dir() == source
        export.assert_not_called()


def test_extension_i18n_locales_and_wake_html(tmp_path: Path) -> None:
    ext_dir = Path(__file__).resolve().parents[2] / "geefox-extension"
    manifest_raw = (ext_dir / "manifest.json").read_bytes()
    assert not manifest_raw.startswith(b"\xef\xbb\xbf") and b"\r\n" not in manifest_raw
    manifest = json.loads(manifest_raw.decode("utf-8"))
    assert manifest["default_locale"] == "en"
    assert manifest["name"] == "DsCrawler"
    assert manifest["action"]["default_title"] == "DsCrawler"
    assert manifest["description"] == "__MSG_extDescription__"

    locales: dict[str, dict[str, dict[str, object]]] = {}
    for lang_dir in ("en", "zh_CN"):
        msg_path = ext_dir / "_locales" / lang_dir / "messages.json"
        assert msg_path.is_file()
        raw = msg_path.read_bytes()
        assert not raw.startswith(b"\xef\xbb\xbf") and b"\r\n" not in raw
        parsed = json.loads(raw.decode("utf-8"))
        assert isinstance(parsed, dict) and parsed
        for key, entry in parsed.items():
            assert isinstance(entry, dict) and str(entry.get("message") or "").strip(), (lang_dir, key)
        locales[lang_dir] = parsed

    assert set(locales["en"].keys()) == set(locales["zh_CN"].keys())

    dist_dir = tmp_path / "dist-web"
    dist_dir.mkdir(parents=True, exist_ok=True)
    app = create_desktop_app(data_dir=tmp_path, dist_dir=dist_dir, listen_port=18767)
    with TestClient(app) as client:
        en_explicit = client.get("/desktop/extension/wake?token=t1&lang=en-US")
        assert en_explicit.status_code == 200
        assert '<html lang="en">' in en_explicit.text
        assert "DsCrawler · One-Click Pair" in en_explicit.text

        en_header = client.get("/desktop/extension/wake?token=t1", headers={"Accept-Language": "en-US,en;q=0.9"})
        assert en_header.status_code == 200
        assert '<html lang="en">' in en_header.text
        assert "DsCrawler · One-Click Pair" in en_header.text

        zh_explicit = client.get("/desktop/extension/wake?token=t1&lang=zh-CN")
        assert zh_explicit.status_code == 200
        assert '<html lang="zh-CN">' in zh_explicit.text
        assert "DsCrawler · 一键配对" in zh_explicit.text


def test_extension_ws_handshake_selects_offered_subprotocol(tmp_path: Path) -> None:
    """Chromium rejects a handshake when subprotocols are offered but none selected."""
    import socket
    import struct
    import threading
    import time

    import uvicorn
    import websockets

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    app = create_desktop_app(data_dir=tmp_path, dist_dir=tmp_path / "dist")
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and not server.started:
            time.sleep(0.05)
        assert server.started
        token = app.state.desktop_store.get_or_create_extension_pair_token()

        async def handshake() -> None:
            async with websockets.connect(
                f"ws://127.0.0.1:{port}/desktop/ws/extension",
                subprotocols=["dscrawler-pair", f"pair.{token}"],
                origin="chrome-extension://testext",
            ) as ws:
                assert ws.subprotocol == "dscrawler-pair"
                await ws.send(json.dumps({"type": "ping", "ts": 11}))
                assert json.loads(await ws.recv()) == {"type": "pong", "ts": 11}

        asyncio.run(handshake())
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def test_extension_manifest_icons_are_brand_assets_of_declared_sizes() -> None:
    ext_dir = Path(__file__).resolve().parents[2] / "geefox-extension"
    manifest = json.loads((ext_dir / "manifest.json").read_text(encoding="utf-8"))
    declared = {**manifest["icons"], **manifest["action"]["default_icon"]}
    assert set(declared) >= {"16", "32", "48", "128"}
    for size, rel in declared.items():
        path = ext_dir / rel
        assert path.is_file(), rel
        raw = path.read_bytes()
        assert raw[:8] == b"\x89PNG\r\n\x1a\n"
        width, height = struct.unpack(">II", raw[16:24])
        assert (width, height) == (int(size), int(size)), rel
    # The old GeeFox fox icon must not remain referenced by the extension.
    popup = (ext_dir / "popup.html").read_text(encoding="utf-8")
    assert 'src="icons/icon48.png"' in popup


def test_extension_provider_receives_task_group_for_tab_grouping() -> None:
    from backend.runtime_providers import create_provider_from_profile

    provider = create_provider_from_profile(
        {"kind": "extension-bridge", "extensionConfig": {"targetBrowser": "chrome"}},
        task_group_key="run_group_1",
        task_group_title="Hacker News 采集",
    )
    assert provider.kind == "extension-bridge"
    assert provider.task_group_key == "run_group_1"
    assert provider.task_group_title == "Hacker News 采集"
    pooled = create_provider_from_profile(
        {"kind": "extension-bridge", "extensionConfig": {}},
        task_group_key="run_group_1",
        task_group_title="Other title",
    )
    assert not provider.can_reuse_for(pooled)
