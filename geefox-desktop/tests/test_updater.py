from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from fastapi.testclient import TestClient
import httpx
import pytest

DESKTOP_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = DESKTOP_ROOT.parent
for path in (DESKTOP_ROOT, REPO_ROOT / "geefox-actuator" / "src", REPO_ROOT / "geefox-agent" / "src"):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

from backend.server import create_desktop_app
from backend.updater import (
    GITHUB_UNREACHABLE_ERROR,
    DesktopUpdaterService,
    _normalize_proxy_url,
    is_allowed_download_url,
    is_newer_version,
    sanitize_error_message,
)


def _start_mock_server(payload: bytes, manifest_builder):
    tamper_mode = {"bad_hash": False, "range_drops_once": True}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):  # noqa: A002
            return

        def do_GET(self):  # noqa: N802
            if self.path == "/latest.json":
                port = self.server.server_port
                manifest = manifest_builder(port, tamper_mode["bad_hash"])
                body = json.dumps(manifest).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if self.path == "/DsCrawler-Desktop-0.0.2-Windows-x64.exe":
                range_hdr = self.headers.get("Range")
                if range_hdr and range_hdr.startswith("bytes="):
                    start = int(range_hdr.split("=", 1)[1].split("-", 1)[0] or 0)
                    chunk = payload[start:]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{len(payload) - 1}/{len(payload)}")
                    self.send_header("Content-Length", str(len(chunk)))
                    self.end_headers()
                    self.wfile.write(chunk)
                    return

                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                if tamper_mode["range_drops_once"]:
                    tamper_mode["range_drops_once"] = False
                    # Send partial body then drop connection abruptly to verify Range resume.
                    self.wfile.write(payload[: len(payload) // 2])
                    self.wfile.flush()
                    self.connection.close()
                    return
                self.wfile.write(payload)
                return

            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, tamper_mode


def test_semver_proxy_sanitization_and_url_allowlist():
    assert is_newer_version("0.0.2", "0.0.1") is True
    assert is_newer_version("v0.1.0", "0.0.9") is True
    assert is_newer_version("0.0.2", "0.0.2-beta.1") is True
    assert is_newer_version("0.0.1", "0.0.1") is False
    assert is_newer_version("0.0.1", "0.0.2") is False

    assert _normalize_proxy_url("127.0.0.1:7890") == "http://127.0.0.1:7890"
    assert _normalize_proxy_url("socks=127.0.0.1:1080") == "socks5://127.0.0.1:1080"
    assert _normalize_proxy_url("socks://127.0.0.1:1080") == "socks5://127.0.0.1:1080"

    assert is_allowed_download_url("https://github.com/gee-fox/geefox/releases/download/v0.0.2/a.exe") is False  # 白标后上游仓库地址不再在下载白名单
    assert is_allowed_download_url("https://objects.githubusercontent.com/github-production-release-asset/1") is True
    assert is_allowed_download_url("https://evil.example.com/a.exe") is False
    assert is_allowed_download_url("http://127.0.0.1:9999/a.exe", "http://127.0.0.1:9999/latest.json") is True
    assert is_allowed_download_url("http://127.0.0.1:8888/a.exe", "http://127.0.0.1:9999/latest.json") is False

    sanitized = sanitize_error_message("failed requesting https://secret.example.org/token/abc123?k=1 due to timeout")
    assert "[URL]" in sanitized and "abc123" not in sanitized


def test_updater_check_unreachable_github(tmp_path: Path, monkeypatch):
    # Pick an unused localhost port so connection fails quickly as unreachable.
    import socket

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        unused_port = s.getsockname()[1]

    monkeypatch.setenv("DSCRAWLER_UPDATE_MANIFEST_URL", f"http://127.0.0.1:{unused_port}/latest.json")
    service = DesktopUpdaterService(tmp_path / "data")
    state = asyncio.run(
        service.check_for_updates(current_version="0.0.1", target_key="win32-x64", network_mode="direct", source="manual")
    )
    assert state["status"] == "error"
    assert state["error"] == GITHUB_UNREACHABLE_ERROR


def test_cancel_during_slow_download_write_leaves_no_partial_file(tmp_path: Path, monkeypatch):
    service = DesktopUpdaterService(tmp_path)
    data = b"update" * 32768
    url = "https://objects.githubusercontent.com/github-production-release-asset/v1/update.exe"
    service._state["latest"] = {"version": "1", "asset": {"url": url, "file": "update.exe", "size": len(data),
                                                        "sha256": hashlib.sha256(data).hexdigest()}}
    loop_thread = threading.get_ident()
    started = threading.Event()
    release = threading.Event()
    original_open = Path.open

    def build_client(*args, **kwargs):
        assert threading.get_ident() != loop_thread
        return httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, content=data)))

    class SlowFile:
        def __init__(self, fp):
            self.fp = fp

        def write(self, chunk):
            assert threading.get_ident() != loop_thread
            started.set()
            assert release.wait(5)
            return self.fp.write(chunk)

        def close(self):
            self.fp.close()

    def open_file(path, mode="r", *args, **kwargs):
        fp = original_open(path, mode, *args, **kwargs)
        return SlowFile(fp) if path.suffix == ".part" and "w" in mode else fp

    monkeypatch.setattr(service, "_build_client", build_client)
    monkeypatch.setattr(Path, "open", open_file)

    async def download_and_cancel():
        await service.start_download()
        try:
            assert await asyncio.to_thread(started.wait, 3)
            cancellation = asyncio.create_task(service.cancel_download())
            await asyncio.sleep(0)
            assert not cancellation.done()
        finally:
            release.set()
        assert (await cancellation)["status"] == "available"
        assert not (tmp_path / "updates" / "1" / "update.exe.part").exists()
        assert not (tmp_path / "updates" / "1" / "update.exe").exists()

    asyncio.run(download_and_cancel())


def test_updater_resume_download_sha256_and_tamper_rejection(tmp_path: Path, monkeypatch):
    payload = b"DSCRAWLER_UPDATE_BINARY_" * 2048
    valid_sha = hashlib.sha256(payload).hexdigest()

    def build_manifest(port: int, bad_hash: bool):
        return {
            "version": "0.0.2",
            "tag": "v0.0.2",
            "publishedAt": "2026-12-01T10:00:00Z",
            "releaseUrl": "https://update.example.internal/releases/tag/v0.0.2",
            "notesZh": "- 新增自动更新",
            "notesEn": "- Added auto-updater",
            "assets": {
                "win32-x64": {
                    "file": "DsCrawler-Desktop-0.0.2-Windows-x64.exe",
                    "url": f"http://127.0.0.1:{port}/DsCrawler-Desktop-0.0.2-Windows-x64.exe",
                    "size": len(payload),
                    "sha256": ("0" * 64) if bad_hash else valid_sha,
                }
            },
        }

    srv, tamper = _start_mock_server(payload, build_manifest)
    try:
        monkeypatch.setenv("DSCRAWLER_UPDATE_MANIFEST_URL", f"http://127.0.0.1:{srv.server_port}/latest.json")
        service = DesktopUpdaterService(tmp_path / "data")

        async def run_good_and_bad():
            st = await service.check_for_updates(current_version="0.0.1", target_key="win32-x64", network_mode="direct")
            assert st["status"] == "available"
            assert st["latest"]["version"] == "0.0.2"

            await service.start_download(network_mode="direct")
            for _ in range(80):
                cur = service.snapshot()
                if cur["status"] in ("ready", "error"):
                    break
                await asyncio.sleep(0.05)
            cur = service.snapshot()
            assert cur["status"] == "ready"
            assert cur["percent"] == 100
            assert Path(cur["installerPath"]).read_bytes() == payload

            # Now test tamper rejection on a fresh data directory.
            tamper["bad_hash"] = True
            tamper["range_drops_once"] = False
            bad_service = DesktopUpdaterService(tmp_path / "data_tampered")
            st2 = await bad_service.check_for_updates(current_version="0.0.1", target_key="win32-x64", network_mode="direct")
            assert st2["status"] == "available"
            await bad_service.start_download(network_mode="direct")
            for _ in range(80):
                cur2 = bad_service.snapshot()
                if cur2["status"] in ("ready", "error"):
                    break
                await asyncio.sleep(0.05)
            cur2 = bad_service.snapshot()
            assert cur2["status"] == "error"
            assert "SHA-256" in (cur2["error"] or "")

        asyncio.run(run_good_and_bad())

        # Verify cleanup removes older downloaded folders <= current_version
        old_dir = tmp_path / "data" / "updates" / "0.0.1"
        old_dir.mkdir(parents=True, exist_ok=True)
        (old_dir / "old.exe").write_bytes(b"old")
        res = service.cleanup_old_updates("0.0.2")
        assert res["removed"] >= 1
        assert not (tmp_path / "data" / "updates" / "0.0.2").exists()
        assert not old_dir.exists()
    finally:
        srv.shutdown()


def test_desktop_updater_and_stop_all_routes(tmp_path: Path, monkeypatch):
    dist_dir = tmp_path / "dist-web"
    dist_dir.mkdir(parents=True, exist_ok=True)
    (dist_dir / "index.html").write_text("<html><body>DsCrawler</body></html>", encoding="utf-8")

    payload = b"DSCRAWLER_API_TEST" * 100
    valid_sha = hashlib.sha256(payload).hexdigest()

    def build_manifest(port: int, _bad: bool):
        return {
            "version": "0.0.2",
            "tag": "v0.0.2",
            "publishedAt": "2026-12-01T10:00:00Z",
            "releaseUrl": "https://update.example.internal/releases/tag/v0.0.2",
            "notesZh": "- 修复若干问题",
            "notesEn": "- Fixes",
            "assets": {
                "win32-x64": {
                    "file": "DsCrawler-Desktop-0.0.2-Windows-x64.exe",
                    "url": f"http://127.0.0.1:{port}/DsCrawler-Desktop-0.0.2-Windows-x64.exe",
                    "size": len(payload),
                    "sha256": valid_sha,
                }
            },
        }

    srv, _ = _start_mock_server(payload, build_manifest)
    try:
        monkeypatch.setenv("DSCRAWLER_UPDATE_MANIFEST_URL", f"http://127.0.0.1:{srv.server_port}/latest.json")
        app = create_desktop_app(data_dir=tmp_path / "app_data", dist_dir=dist_dir)
        store = app.state.desktop_store
        rules = store.list_rules()
        runtimes = store.list_runtimes()

        with TestClient(app) as client:
            # Seed both a queued task and an active running row so stop-all clears both.
            store.create_task_run(
                run_id="run_test_queued_1",
                rule_id=rules[0]["id"],
                rule_name=rules[0]["name"],
                runtime_id=runtimes[0]["id"],
                runtime_name=runtimes[0]["name"],
                workflow_snapshot=rules[0]["workflow"],
                queued_request={"inputs": {}},
            )
            store.create_task_run(
                run_id="run_test_active_1",
                rule_id=rules[0]["id"],
                rule_name=rules[0]["name"],
                runtime_id=runtimes[0]["id"],
                runtime_name=runtimes[0]["name"],
                workflow_snapshot=rules[0]["workflow"],
            )

            chk = client.post(
                "/api/actuator/desktop/updater/check",
                json={"currentVersion": "0.0.1", "targetKey": "win32-x64", "networkMode": "direct", "source": "manual"},
            )
            assert chk.status_code == 200
            body = chk.json()
            assert body["status"] == "available"
            assert body["activeTaskCount"] == 2

            with monkeypatch.context() as patch:
                def unexpected_query(*args, **kwargs):
                    pytest.fail("Progress polling must only read the updater's in-memory snapshot")

                patch.setattr(store, "task_page", unexpected_query)
                patch.setattr(store, "active_task_count", unexpected_query)
                progress = client.get("/api/actuator/desktop/updater/state?includeActiveTasks=false")
                assert progress.status_code == 200
                assert progress.json()["status"] == "available"
                assert "activeTaskCount" not in progress.json()
                checked = client.post(
                    "/api/actuator/desktop/updater/check?includeActiveTasks=false",
                    json={"currentVersion": "0.0.1", "targetKey": "win32-x64", "networkMode": "direct"},
                )
                assert checked.status_code == 200
                assert checked.json()["status"] == "available"

            for before, after in (("running", "pausing"), ("pausing", "paused")):
                assert store.set_task_state("run_test_active_1", (before,), after)
                assert client.get("/api/actuator/desktop/updater/state").json()["activeTaskCount"] == 2

            stop_resp = client.post("/api/actuator/desktop/tasks/stop-all")
            assert stop_resp.status_code == 200
            assert stop_resp.json()["stoppedCount"] == 2

            st_after = client.get("/api/actuator/desktop/updater/state")
            assert st_after.status_code == 200
            assert st_after.json()["activeTaskCount"] == 0
    finally:
        srv.shutdown()


def test_download_rejects_manifest_without_sha256(tmp_path: Path) -> None:
    service = DesktopUpdaterService(tmp_path)
    service._state["latest"] = {
        "version": "1",
        "asset": {
            "url": "https://objects.githubusercontent.com/github-production-release-asset/v1/update.exe",
            "file": "update.exe",
            "size": 10,
        },
    }
    with pytest.raises(ValueError, match="SHA-256"):
        asyncio.run(service.start_download())
