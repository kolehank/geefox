"""Tests for Node Manager store/API, lazy browser lifecycle, human checkpoint, and extension nodes."""

from __future__ import annotations

import asyncio
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import threading
import time
from typing import Any
import zipfile

from fastapi.testclient import TestClient
import httpx
import jmespath
import openpyxl
from pypdf import PdfWriter
import pytest

from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.node_manager import NodeManagerStore
from geefox_actuator.server.app import create_actuator_app


# ---------------------------------------------------------------------------
# Helpers: tiny loopback HTTP server for testing net / llm / ocr / notify
# ---------------------------------------------------------------------------


def _start_mock_server():
    received: dict[str, list[dict[str, Any]]] = {
        "items": [],
        "upload": [],
        "llm": [],
        "ocr": [],
        "webhook": [],
    }

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            if self.path.startswith("/api/items"):
                received["items"].append({
                    "path": self.path,
                    "auth": self.headers.get("Authorization"),
                    "custom": self.headers.get("X-Default"),
                })
                body = json.dumps({
                    "data": {
                        "list": [
                            {"title": "Alpha News", "url": "https://news.test/1"},
                            {"title": "Beta News", "url": "https://news.test/2"},
                        ]
                    }
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if self.path == "/api/binary":
                body = b"BIN-DATA-GEEFOX-123"
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            self.send_response(404)
            self.end_headers()

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw_body = self.rfile.read(length)

            if self.path == "/api/upload":
                received["upload"].append({
                    "contentType": self.headers.get("Content-Type", ""),
                    "body": raw_body,
                })
                resp = json.dumps({"ok": True, "size": len(raw_body)}).encode("utf-8")
            elif self.path == "/v1/chat/completions":
                parsed = json.loads(raw_body.decode("utf-8"))
                received["llm"].append(parsed)
                resp = json.dumps({
                    "model": parsed.get("model", "mock-gpt"),
                    "choices": [{"message": {"content": '{"summary": "关键摘要", "score": 95}'}}],
                    "usage": {"total_tokens": 42},
                }).encode("utf-8")
            elif self.path == "/ocr":
                parsed = json.loads(raw_body.decode("utf-8"))
                received["ocr"].append({
                    "auth": self.headers.get("Authorization"),
                    "payload": parsed,
                })
                resp = json.dumps({
                    "result": {
                        "full_text": "GeeFox OCR 2026",
                        "lines": [{"text": "GeeFox"}, {"text": "OCR 2026"}],
                    }
                }).encode("utf-8")
            elif self.path == "/webhook":
                parsed = json.loads(raw_body.decode("utf-8"))
                received["webhook"].append(parsed)
                resp = json.dumps({"code": 0, "msg": "ok"}).encode("utf-8")
            else:
                self.send_response(404)
                self.end_headers()
                return

            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp)))
            self.end_headers()
            self.wfile.write(resp)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{srv.server_port}", received


def _make_docx_bytes(paragraph: str, table_rows: list[list[str]]) -> bytes:
    doc_xml = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>',
        f"<w:p><w:r><w:t>{paragraph}</w:t></w:r></w:p>",
        "<w:tbl>",
    ]
    for row in table_rows:
        doc_xml.append("<w:tr>")
        for cell in row:
            doc_xml.append(f"<w:tc><w:p><w:r><w:t>{cell}</w:t></w:r></w:p></w:tc>")
        doc_xml.append("</w:tr>")
    doc_xml.append("</w:tbl></w:body></w:document>")

    buf = BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("word/document.xml", "".join(doc_xml))
    return buf.getvalue()


# ---------------------------------------------------------------------------
# 1. Node Manager State Machine, Secrets, Multi-Profile & Preflight Lock
# ---------------------------------------------------------------------------


def test_node_manager_state_machine_dpapi_profiles_and_http_routes(tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    nm: NodeManagerStore = app.state.node_manager

    with TestClient(app) as client:
        res = client.get("/node-manager/packages")
        assert res.status_code == 200
        cat = res.json()["catalog"]
        pkg_map = {p["id"]: p for p in cat["packages"]}
        assert pkg_map["builtin.core"]["enabled"] is True
        assert pkg_map["builtin.core"]["lockEnabled"] is True
        assert pkg_map["builtin.core"]["status"] == "available"
        assert pkg_map["builtin.cache"]["status"] == "needs_config"
        assert pkg_map["builtin.cache"]["enabled"] is False

        # Cannot disable builtin.core -> 409
        r_core = client.patch("/node-manager/packages/builtin.core/enabled", json={"enabled": False})
        assert r_core.status_code == 409

        # Cannot enable unconfigured builtin.cache -> 409
        r_cache = client.patch("/node-manager/packages/builtin.cache/enabled", json={"enabled": True})
        assert r_cache.status_code == 409

        # Preflight blocks workflow referencing disabled/unconfigured io.cache
        blocked_wf = {
            "nodes": [
                {"id": "start", "slug": "start", "label": "Start", "type": "flow.start"},
                {"id": "cache1", "slug": "cache1", "label": "Cache", "type": "io.cache", "config": {"operation": "exists", "key": "a"}},
            ],
            "edges": [{"id": "e1", "source": "start", "target": "cache1"}],
        }
        r_run = client.post("/runs", json={"workflow": blocked_wf, "captureStepFrames": False})
        assert r_run.status_code == 200
        assert r_run.json()["status"] == "failed"
        err_msg = r_run.json()["error"] or ""
        assert "io.cache" in err_msg and "不可用" in err_msg

        # Save secret on ai.llm and check encryption at rest + UI masking
        r_save = client.put(
            "/node-manager/configs/ai.llm/profiles/prof_primary",
            json={
                "name": "主大模型",
                "isDefault": True,
                "enableAfterSave": True,
                "values": {
                    "mode": "custom",
                    "baseUrl": "https://api.example.com/v1",
                    "apiKey": "sk-super-secret-token-9999",
                    "model": "gpt-4o-mini",
                },
            },
        )
        assert r_save.status_code == 200
        saved_prof = r_save.json()["profile"]
        assert "apiKey" in saved_prof["configuredSecrets"]
        assert "sk-super-secret-token-9999" not in json.dumps(saved_prof, ensure_ascii=False)
        assert "sk-super-secret-token-9999" not in nm.state_file.read_text("utf-8")

        # Save second non-default profile on ai.llm and test override resolution
        r_save2 = client.put(
            "/node-manager/configs/ai.llm/profiles/prof_backup",
            json={
                "name": "备用模型",
                "isDefault": False,
                "enableAfterSave": False,
                "values": {
                    "mode": "custom",
                    "baseUrl": "https://backup.example.com/v1",
                    "apiKey": "sk-backup-7777",
                    "model": "qwen-max",
                },
            },
        )
        assert r_save2.status_code == 200
        assert nm.resolve_profile("ai.llm", "")["values"]["model"] == "gpt-4o-mini"
        assert nm.resolve_profile("ai.llm", "prof_backup")["values"]["model"] == "qwen-max"
        assert nm.resolve_profile("ai.llm", "prof_backup")["values"]["apiKey"] == "sk-backup-7777"

        # Toggle ai.llm off & back on now succeeds because it is configured
        assert client.patch("/node-manager/nodes/ai.llm/enabled", json={"enabled": False}).status_code == 200
        assert client.patch("/node-manager/nodes/ai.llm/enabled", json={"enabled": True}).status_code == 200


# ---------------------------------------------------------------------------
# 2. Lazy Browser & Pure HTTP / Cache / Data Execution
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_lazy_browser_never_launches_chromium_on_non_browser_workflow(tmp_path: Path):
    srv, base_url, received = _start_mock_server()
    try:
        nm = NodeManagerStore(tmp_path / "nm")
        session = BrowserSession(artifact_dir=tmp_path / "artifacts")
        runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

        wf = {
            "nodes": [
                {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
                {"id": "http1", "slug": "http1", "label": "HTTP", "type": "net.http_request", "config": {
                    "method": "GET",
                    "url": f"{base_url}/api/items",
                    "jmespath": "data.list[*].title",
                }},
                {"id": "text1", "slug": "text1", "label": "Join", "type": "data.text_parse", "config": {
                    "operation": "join",
                    "input": {"$kind": "ref", "path": "http1.data"},
                    "separator": " | ",
                }},
            ],
            "edges": [
                {"id": "e1", "source": "start", "target": "http1"},
                {"id": "e2", "source": "http1", "target": "text1"},
            ],
        }
        res = await runner.run(wf, session=session)
        assert res.status == "completed", res.error
        assert session.is_started is False
        assert received["items"]
        assert res.traces[-1].output["value"] == "Alpha News | Beta News"

        # browserMode="none" explicitly rejects page.navigate
        wf_none = {
            "nodes": [
                {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
                {"id": "nav", "slug": "nav", "label": "Open", "type": "page.navigate", "config": {"url": base_url}},
            ],
            "edges": [{"id": "e1", "source": "start", "target": "nav"}],
        }
        res_none = await runner.run(wf_none, session=session)
        assert res_none.status == "failed"
        assert "无浏览器" in (res_none.error or "") or "browserMode" in (res_none.error or "")
        assert session.is_started is False
    finally:
        await session.close()
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------------------
# 3. io.cache (SQLite TTL, filterNew, slidingTtl, namespace, profile override)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_io_cache_sqlite_ttl_filter_new_and_profiles(tmp_path: Path):
    nm = NodeManagerStore(tmp_path / "nm")
    nm.save_profile(
        "builtin.cache",
        "prof_main",
        name="本地主缓存",
        is_default=True,
        enable_after_save=True,
        values={"driver": "sqlite_local", "dbName": "main_cache.db", "maxEntries": 1000, "keyPrefix": "gf", "defaultTtlSeconds": 3600},
    )
    nm.save_profile(
        "builtin.cache",
        "prof_alt",
        name="本地隔离缓存",
        is_default=False,
        enable_after_save=False,
        values={"driver": "sqlite_local", "dbName": "alt_cache.db", "maxEntries": 1000, "keyPrefix": "alt", "defaultTtlSeconds": 3600},
    )

    session = BrowserSession(artifact_dir=tmp_path / "artifacts")
    runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

    # First write + filterNew(markImmediately) + filterNew(claimNx) + profile override
    wf = {
        "id": "wf_cache_test",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "set1", "slug": "set1", "label": "Set", "type": "io.cache", "config": {
                "operation": "set", "namespace": "news", "key": "https://x.test/1", "value": {"seen": True}, "ttlSeconds": 60, "condition": "always",
            }},
            {"id": "nx_skip", "slug": "nx_skip", "label": "SetNX", "type": "io.cache", "config": {
                "operation": "set", "namespace": "news", "key": "https://x.test/1", "value": {"seen": "overwrite"}, "condition": "ifAbsent",
            }},
            {"id": "filter1", "slug": "filter1", "label": "Filter1", "type": "io.cache", "config": {
                "operation": "filterNew",
                "namespace": "news",
                "items": [{"url": "https://x.test/1", "id": 1}, {"url": "https://x.test/2", "id": 2}],
                "itemKeyExpr": "url",
                "writeMode": "markImmediately",
            }},
            {"id": "filter2", "slug": "filter2", "label": "Filter2", "type": "io.cache", "config": {
                "operation": "filterNew",
                "namespace": "news",
                "items": [{"url": "https://x.test/1", "id": 1}, {"url": "https://x.test/2", "id": 2}, {"url": "https://x.test/3", "id": 3}],
                "itemKeyExpr": "url",
                "writeMode": "claimNx",
            }},
            {"id": "alt_get", "slug": "alt_get", "label": "AltGet", "type": "io.cache", "config": {
                "profileId": "prof_alt",
                "operation": "get",
                "namespace": "news",
                "key": "https://x.test/1",
                "defaultValue": "MISSING",
            }},
            {"id": "main_get", "slug": "main_get", "label": "MainGet", "type": "io.cache", "config": {
                "operation": "get",
                "namespace": "news",
                "key": "https://x.test/1",
                "slidingTtl": True,
                "ttlSeconds": 120,
            }},
            {"id": "set_short", "slug": "set_short", "label": "ShortTTL", "type": "io.cache", "config": {
                "operation": "set", "namespace": "short", "key": "k_ttl", "value": "temp", "ttlSeconds": 1, "hashKey": False,
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "set1"},
            {"id": "e2", "source": "set1", "target": "nx_skip"},
            {"id": "e3", "source": "nx_skip", "target": "filter1"},
            {"id": "e4", "source": "filter1", "target": "filter2"},
            {"id": "e5", "source": "filter2", "target": "alt_get"},
            {"id": "e6", "source": "alt_get", "target": "main_get"},
            {"id": "e7", "source": "main_get", "target": "set_short"},
        ],
    }
    res = await runner.run(wf, session=session)
    assert res.status == "completed", res.error
    by_id = {t.nodeId: t.output for t in res.traces}
    assert by_id["set1"]["written"] is True
    assert by_id["nx_skip"]["written"] is False
    assert [x["id"] for x in by_id["filter1"]["freshItems"]] == [2]
    assert by_id["filter1"]["cachedCount"] == 1
    assert [x["id"] for x in by_id["filter2"]["freshItems"]] == [3]
    assert by_id["filter2"]["cachedCount"] == 2
    assert by_id["alt_get"]["found"] is False
    assert by_id["alt_get"]["value"] == "MISSING"
    assert by_id["main_get"]["found"] is True
    assert by_id["main_get"]["value"] == {"seen": True}
    assert by_id["main_get"]["ttlRemaining"] > 60

    # Wait past 1s TTL -> k_ttl should expire
    await asyncio.sleep(1.15)
    wf_check_expiry = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "ex", "slug": "ex", "label": "Exists", "type": "io.cache", "config": {
                "operation": "exists", "namespace": "short", "key": "k_ttl", "hashKey": False,
            }},
            {"id": "del", "slug": "del", "label": "DelPrefix", "type": "io.cache", "config": {
                "operation": "delete", "namespace": "news", "key": "", "deleteByPrefix": True,
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "ex"},
            {"id": "e2", "source": "ex", "target": "del"},
        ],
    }
    res2 = await runner.run(wf_check_expiry, session=session)
    assert res2.status == "completed", res2.error
    by_id2 = {t.nodeId: t.output for t in res2.traces}
    assert by_id2["ex"]["exists"] is False
    assert by_id2["del"]["deletedCount"] >= 3


@pytest.mark.asyncio
async def test_io_cache_sqlite_probe_and_legacy_schema_migration(tmp_path: Path):
    import sqlite3

    nm = NodeManagerStore(tmp_path / "nm")
    # 1. Probe-first path on brand new sqlite DB must create full schema (including updated_at)
    probe_vals = {"driver": "sqlite_local", "dbName": "probed_first.db", "maxEntries": 1000, "keyPrefix": "p", "defaultTtlSeconds": 3600}
    probe_res = await nm.test_profile("builtin.cache", probe_vals)
    assert probe_res["ok"] is True, probe_res

    nm.save_profile("builtin.cache", "prof_probed", name="先测再写缓存", is_default=True, enable_after_save=True, values=probe_vals)
    session = BrowserSession(artifact_dir=tmp_path / "artifacts")
    runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)
    wf_probe = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "f1", "slug": "f1", "label": "Filter", "type": "io.cache", "config": {
                "operation": "filterNew",
                "namespace": "dedup",
                "items": [{"url": "https://a.test/1"}],
                "itemKeyExpr": "url",
                "writeMode": "claimNx",
            }},
        ],
        "edges": [{"id": "e1", "source": "start", "target": "f1"}],
    }
    r1 = await runner.run(wf_probe, session=session)
    assert r1.status == "completed", r1.error

    # 2. Existing legacy 3-column sqlite DB must auto-migrate without losing existing rows
    legacy_db = (nm.root.parent / "cache" / "legacy.db").resolve()
    legacy_db.parent.mkdir(parents=True, exist_ok=True)
    with sqlite3.connect(legacy_db) as conn:
        conn.execute("CREATE TABLE cache_entries (k TEXT PRIMARY KEY, v TEXT, expires_at REAL)")
        conn.execute('INSERT INTO cache_entries (k, v, expires_at) VALUES (?, ?, NULL)', ("leg:ns:k1", '{"_t":"s","v":"kept"}'))

    legacy_vals = {"driver": "sqlite_local", "dbName": "legacy.db", "maxEntries": 1000, "keyPrefix": "leg", "defaultTtlSeconds": 3600}
    nm.save_profile("builtin.cache", "prof_legacy", name="旧库自动升级", is_default=False, enable_after_save=False, values=legacy_vals)
    legacy_probe = await nm.test_profile("builtin.cache", legacy_vals, profile_id="prof_legacy")
    assert legacy_probe["ok"] is True, legacy_probe

    wf_legacy = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "get_old", "slug": "get_old", "label": "GetOld", "type": "io.cache", "config": {
                "profileId": "prof_legacy", "operation": "get", "namespace": "ns", "key": "k1", "hashKey": False,
            }},
            {"id": "write_new", "slug": "write_new", "label": "FilterNew", "type": "io.cache", "config": {
                "profileId": "prof_legacy",
                "operation": "filterNew",
                "namespace": "ns",
                "items": [{"url": "https://legacy.test/2"}],
                "itemKeyExpr": "url",
                "writeMode": "markImmediately",
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "get_old"},
            {"id": "e2", "source": "get_old", "target": "write_new"},
        ],
    }
    r2 = await runner.run(wf_legacy, session=session)
    assert r2.status == "completed", r2.error
    out_map = {t.nodeId: t.output for t in r2.traces}
    assert out_map["get_old"]["found"] is True
    assert out_map["get_old"]["value"] == "kept"
    assert len(out_map["write_new"]["freshItems"]) == 1


# ---------------------------------------------------------------------------
# 4. net.http_request (Profile Auth + Binary Artifact + Multipart Upload)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_net_http_request_profile_artifact_and_multipart(tmp_path: Path, monkeypatch):
    srv, base_url, received = _start_mock_server()
    try:
        nm = NodeManagerStore(tmp_path / "nm")
        nm.save_profile(
            "net.http_request",
            "api_prof",
            name="测试接口",
            is_default=True,
            enable_after_save=True,
            values={
                "baseUrl": base_url,
                "authType": "bearer",
                "apiKey": "tok-abc-123",
                "defaultHeaders": [{"key": "X-Default", "value": "yes"}],
            },
        )
        session = BrowserSession(artifact_dir=tmp_path / "artifacts")
        runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

        wf = {
            "nodes": [
                {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
                {"id": "get_items", "slug": "get_items", "label": "GetItems", "type": "net.http_request", "config": {
                    "profileId": "api_prof",
                    "method": "GET",
                    "url": "/api/items",
                    "queryParams": [{"key": "q", "value": "fox"}],
                    "jmespath": "data.list[0].title",
                }},
                {"id": "get_bin", "slug": "get_bin", "label": "GetBin", "type": "net.http_request", "config": {
                    "profileId": "api_prof",
                    "method": "GET",
                    "url": "/api/binary",
                    "responseType": "artifact",
                }},
                {"id": "upload", "slug": "upload", "label": "Upload", "type": "net.http_request", "config": {
                    "profileId": "api_prof",
                    "method": "POST",
                    "url": "/api/upload",
                    "bodyType": "multipart",
                    "formFields": [{"key": "tag", "value": {"$kind": "ref", "path": "get_items.data"}}],
                    "multipartFiles": [{"key": "file", "value": {"$kind": "ref", "path": "get_bin.artifact.artifactId"}}],
                }},
            ],
            "edges": [
                {"id": "e1", "source": "start", "target": "get_items"},
                {"id": "e2", "source": "get_items", "target": "get_bin"},
                {"id": "e3", "source": "get_bin", "target": "upload"},
            ],
        }
        transport = httpx.ASGITransport(app=create_actuator_app(str(tmp_path / "health")))
        async with httpx.AsyncClient(transport=transport, base_url="http://local") as health:
            loop = asyncio.get_running_loop()
            event_loop_thread = threading.get_ident()
            probed_stages = []

            def probe_during(stage, operation):
                def guarded(*args, **kwargs):
                    assert threading.get_ident() != event_loop_thread
                    response = asyncio.run_coroutine_threadsafe(health.get("/health"), loop).result(timeout=5)
                    assert response.json()["service"] == "dscrawler-actuator"
                    probed_stages.append(stage)
                    return operation(*args, **kwargs)
                return guarded

            monkeypatch.setattr(jmespath, "search", probe_during("filter", jmespath.search))
            monkeypatch.setattr(session.artifacts, "_write_bytes", probe_during("file", session.artifacts._write_bytes))
            res = await runner.run(wf, session=session)
        assert res.status == "completed", res.error
        assert probed_stages == ["filter", "file"]
        by_id = {t.nodeId: t.output for t in res.traces}
        assert by_id["get_items"]["data"] == "Alpha News"
        assert received["items"][0]["auth"] == "Bearer tok-abc-123"
        assert received["items"][0]["custom"] == "yes"
        assert "q=fox" in received["items"][0]["path"]
        assert by_id["get_bin"]["artifact"]["sizeBytes"] == len(b"BIN-DATA-GEEFOX-123")
        assert by_id["upload"]["json"]["ok"] is True
        assert b"BIN-DATA-GEEFOX-123" in received["upload"][0]["body"]
        assert b"Alpha News" in received["upload"][0]["body"]
    finally:
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------------------
# 5. doc.parse (HTML / RSS / CSV / XLSX / PDF / DOCX)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_doc_parse_all_formats(tmp_path: Path):
    nm = NodeManagerStore(tmp_path / "nm")
    session = BrowserSession(artifact_dir=tmp_path / "artifacts")
    runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

    # Create artifacts: xlsx, pdf, docx
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["name", "score"])
    ws.append(["Alice", 98])
    ws.append(["Bob", 87])
    xlsx_buf = BytesIO()
    wb.save(xlsx_buf)
    wb.close()
    a_xlsx = session.artifacts.save_bytes(xlsx_buf.getvalue(), "scores.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")

    pdf_writer = PdfWriter()
    pdf_writer.add_blank_page(width=200, height=200)
    pdf_buf = BytesIO()
    pdf_writer.write(pdf_buf)
    a_pdf = session.artifacts.save_bytes(pdf_buf.getvalue(), "doc.pdf", "application/pdf")

    docx_bytes = _make_docx_bytes("GeeFox DOCX Title", [["Col1", "Col2"], ["V1", "V2"]])
    a_docx = session.artifacts.save_bytes(docx_bytes, "doc.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document")

    html_sample = """
    <ul class="news">
      <li><a href="https://e.test/1">Item One</a></li>
      <li><a href="https://e.test/2">Item Two</a></li>
    </ul>
    """
    rss_sample = """<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>Feed</title>
      <item><title>Post A</title><link>https://e.test/a</link><description>Desc A</description></item>
    </channel></rss>
    """
    csv_sample = "title,count\nRow1,10\nRow2,20\n"

    wf = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "p_html", "slug": "p_html", "label": "HTML", "type": "doc.parse", "config": {
                "sourceType": "text", "format": "html", "content": html_sample,
                "itemSelector": "ul.news > li",
                "fields": [{"key": "title", "value": "a"}, {"key": "url", "value": "a@href"}],
            }},
            {"id": "p_rss", "slug": "p_rss", "label": "RSS", "type": "doc.parse", "config": {
                "sourceType": "text", "format": "rss", "content": rss_sample,
            }},
            {"id": "p_csv", "slug": "p_csv", "label": "CSV", "type": "doc.parse", "config": {
                "sourceType": "text", "format": "csv", "content": csv_sample,
            }},
            {"id": "p_xlsx", "slug": "p_xlsx", "label": "XLSX", "type": "doc.parse", "config": {
                "sourceType": "artifact", "format": "auto", "artifactId": a_xlsx["artifactId"],
            }},
            {"id": "p_pdf", "slug": "p_pdf", "label": "PDF", "type": "doc.parse", "config": {
                "sourceType": "artifact", "format": "auto", "artifactId": a_pdf["artifactId"],
            }},
            {"id": "p_docx", "slug": "p_docx", "label": "DOCX", "type": "doc.parse", "config": {
                "sourceType": "artifact", "format": "auto", "artifactId": a_docx["artifactId"],
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "p_html"},
            {"id": "e2", "source": "p_html", "target": "p_rss"},
            {"id": "e3", "source": "p_rss", "target": "p_csv"},
            {"id": "e4", "source": "p_csv", "target": "p_xlsx"},
            {"id": "e5", "source": "p_xlsx", "target": "p_pdf"},
            {"id": "e6", "source": "p_pdf", "target": "p_docx"},
        ],
    }
    res = await runner.run(wf, session=session)
    assert res.status == "completed", res.error
    by_id = {t.nodeId: t.output for t in res.traces}
    assert by_id["p_html"]["items"] == [
        {"title": "Item One", "url": "https://e.test/1"},
        {"title": "Item Two", "url": "https://e.test/2"},
    ]
    assert by_id["p_rss"]["items"][0]["title"] == "Post A"
    assert by_id["p_rss"]["items"][0]["link"] == "https://e.test/a"
    assert by_id["p_csv"]["items"] == [{"title": "Row1", "count": "10"}, {"title": "Row2", "count": "20"}]
    assert by_id["p_xlsx"]["format"] == "xlsx"
    assert by_id["p_xlsx"]["items"] == [{"name": "Alice", "score": 98}, {"name": "Bob", "score": 87}]
    assert by_id["p_pdf"]["format"] == "pdf"
    assert by_id["p_pdf"]["metadata"]["pageCount"] == 1
    assert by_id["p_docx"]["format"] == "docx"
    assert "GeeFox DOCX Title" in by_id["p_docx"]["text"]
    assert by_id["p_docx"]["tables"] == [[["Col1", "Col2"], ["V1", "V2"]]]


# ---------------------------------------------------------------------------
# 6. ai.llm, doc.ocr & net.notify (Mock HTTP Endpoints)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ai_llm_doc_ocr_and_net_notify(tmp_path: Path):
    srv, base_url, received = _start_mock_server()
    try:
        nm = NodeManagerStore(tmp_path / "nm")
        nm.save_profile(
            "ai.llm",
            "llm_mock",
            name="Mock LLM",
            is_default=True,
            enable_after_save=True,
            values={"mode": "custom", "baseUrl": f"{base_url}/v1", "apiKey": "sk-mock", "model": "mock-gpt"},
        )
        nm.save_profile(
            "doc.ocr",
            "ocr_mock",
            name="Mock OCR",
            is_default=True,
            enable_after_save=True,
            values={
                "endpointUrl": f"{base_url}/ocr",
                "method": "POST",
                "authType": "bearer",
                "apiKey": "ocr-secret",
                "payloadMode": "json_base64",
                "imageFieldName": "image",
                "textJmespath": "result.full_text",
                "linesJmespath": "result.lines[*].text",
            },
        )
        nm.save_profile(
            "net.notify",
            "notify_mock",
            name="Mock Webhook",
            is_default=True,
            enable_after_save=True,
            values={"provider": "webhook", "webhookUrl": f"{base_url}/webhook"},
        )
        session = BrowserSession(artifact_dir=tmp_path / "artifacts")
        runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

        wf = {
            "nodes": [
                {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
                {"id": "ocr1", "slug": "ocr1", "label": "OCR", "type": "doc.ocr", "config": {
                    "sourceType": "base64",
                    "base64Data": "aGVsbG8=",
                }},
                {"id": "llm1", "slug": "llm1", "label": "LLM", "type": "ai.llm", "config": {
                    "prompt": "提取要点：{{ ocr1.text }}",
                    "outputMode": "json",
                }},
                {"id": "notify1", "slug": "notify1", "label": "Notify", "type": "net.notify", "config": {
                    "title": "OCR 与分析完成",
                    "content": "摘要：{{ llm1.data.summary }}",
                    "format": "markdown",
                }},
            ],
            "edges": [
                {"id": "e1", "source": "start", "target": "ocr1"},
                {"id": "e2", "source": "ocr1", "target": "llm1"},
                {"id": "e3", "source": "llm1", "target": "notify1"},
            ],
        }
        res = await runner.run(wf, session=session)
        assert res.status == "completed", res.error
        by_id = {t.nodeId: t.output for t in res.traces}
        assert by_id["ocr1"]["text"] == "GeeFox OCR 2026"
        assert by_id["ocr1"]["lines"] == ["GeeFox", "OCR 2026"]
        assert received["ocr"][0]["auth"] == "Bearer ocr-secret"
        assert by_id["llm1"]["data"] == {"summary": "关键摘要", "score": 95}
        assert by_id["notify1"]["sent"] is True
        assert received["webhook"][0]["content"] == "摘要：关键摘要"
    finally:
        srv.shutdown()
        srv.server_close()


# ---------------------------------------------------------------------------
# 7. io.file Confinement, io.database SQLite Upsert & system.shell Allowlist
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_io_file_io_database_and_system_shell(tmp_path: Path):
    workspace_dir = tmp_path / "safe_root"
    workspace_dir.mkdir()
    nm = NodeManagerStore(tmp_path / "nm")
    nm.save_profile(
        "io.file",
        "file_prof",
        name="安全沙箱目录",
        is_default=True,
        enable_after_save=True,
        values={"rootDir": str(workspace_dir), "allowWrite": True},
    )
    nm.save_profile(
        "io.database",
        "db_prof",
        name="本地 SQLite 库",
        is_default=True,
        enable_after_save=True,
        values={"driver": "sqlite", "sqlitePath": str(tmp_path / "store.db")},
    )
    py_exe = Path(sys.executable).name
    # Running `python -m pytest` outside an activated venv leaves the interpreter dir off PATH.
    interp_dir = str(Path(sys.executable).parent)
    if interp_dir not in os.environ.get("PATH", "").split(os.pathsep):
        os.environ["PATH"] = interp_dir + os.pathsep + os.environ.get("PATH", "")
    nm.save_profile(
        "system.shell",
        "sh_prof",
        name="允许 Python",
        is_default=True,
        enable_after_save=True,
        values={"confirmRisk": True, "allowedCommands": py_exe, "maxTimeoutSeconds": 15},
    )

    session = BrowserSession(artifact_dir=tmp_path / "artifacts")
    runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

    wf = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "w_json", "slug": "w_json", "label": "Write", "type": "io.file", "config": {
                "operation": "writeJson", "path": "out/items.json", "data": [{"url": "https://a.test", "title": "First"}],
            }},
            {"id": "r_json", "slug": "r_json", "label": "Read", "type": "io.file", "config": {
                "operation": "readJson", "path": "out/items.json",
            }},
            {"id": "ddl", "slug": "ddl", "label": "DDL", "type": "io.database", "config": {
                "operation": "execute", "sql": "CREATE TABLE IF NOT EXISTS articles (url TEXT PRIMARY KEY, title TEXT)",
            }},
            {"id": "up1", "slug": "up1", "label": "Up1", "type": "io.database", "config": {
                "operation": "upsertBatch", "table": "articles",
                "items": [{"url": "https://a.test", "title": "V1"}], "conflictKeys": ["url"],
            }},
            {"id": "up2", "slug": "up2", "label": "Up2", "type": "io.database", "config": {
                "operation": "upsertBatch", "table": "articles",
                "items": [{"url": "https://a.test", "title": "V2"}], "conflictKeys": ["url"],
            }},
            {"id": "qry", "slug": "qry", "label": "Query", "type": "io.database", "config": {
                "operation": "query", "sql": "SELECT url, title FROM articles WHERE url = ?", "params": ["https://a.test"],
            }},
            {"id": "sh1", "slug": "sh1", "label": "Shell", "type": "system.shell", "config": {
                "command": py_exe, "args": ["-c", "print('shell-ok')"],
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "w_json"},
            {"id": "e2", "source": "w_json", "target": "r_json"},
            {"id": "e3", "source": "r_json", "target": "ddl"},
            {"id": "e4", "source": "ddl", "target": "up1"},
            {"id": "e5", "source": "up1", "target": "up2"},
            {"id": "e6", "source": "up2", "target": "qry"},
            {"id": "e7", "source": "qry", "target": "sh1"},
        ],
    }
    res = await runner.run(wf, session=session)
    assert res.status == "completed", res.error
    by_id = {t.nodeId: t.output for t in res.traces}
    assert by_id["r_json"]["items"] == [{"url": "https://a.test", "title": "First"}]
    assert by_id["qry"]["rows"] == [{"url": "https://a.test", "title": "V2"}]
    assert by_id["sh1"]["exitCode"] == 0
    assert "shell-ok" in by_id["sh1"]["stdout"]

    # Path traversal blocked
    wf_escape = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "bad", "slug": "bad", "label": "Escape", "type": "io.file", "config": {
                "operation": "readText", "path": "../outside.txt",
            }},
        ],
        "edges": [{"id": "e1", "source": "start", "target": "bad"}],
    }
    res_escape = await runner.run(wf_escape, session=session)
    assert res_escape.status == "failed"
    assert "越界" in (res_escape.error or "")

    # Disallowed command blocked
    wf_bad_cmd = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "bad", "slug": "bad", "label": "BadCmd", "type": "system.shell", "config": {
                "command": "whoami", "args": [],
            }},
        ],
        "edges": [{"id": "e1", "source": "start", "target": "bad"}],
    }
    res_bad_cmd = await runner.run(wf_bad_cmd, session=session)
    assert res_bad_cmd.status == "failed"
    assert "白名单" in (res_bad_cmd.error or "")


# ---------------------------------------------------------------------------
# 8. purePython + data.text_parse + data.batch
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pure_python_and_data_text_batch_nodes(tmp_path: Path):
    nm = NodeManagerStore(tmp_path / "nm")
    session = BrowserSession(artifact_dir=tmp_path / "artifacts")
    runner = ActuatorRunner(headless=True, capture_step_frames=False, node_manager=nm)

    wf = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "py1", "slug": "py1", "label": "PurePy", "type": "code.script", "config": {
                "runtime": "purePython",
                "code": (
                    "async def run(ctx):\n"
                    "    return {\n"
                    "        'raw': 'id=101,id=202',\n"
                    "        'rows': [{'id': 2, 'score': 50}, {'id': 1, 'score': 90}, {'id': 2, 'score': 50}],\n"
                    "    }\n"
                ),
            }},
            {"id": "rx1", "slug": "rx1", "label": "Regex", "type": "data.text_parse", "config": {
                "operation": "regexExtractAll",
                "input": {"$kind": "ref", "path": "py1.raw"},
                "pattern": r"id=(\d+)",
                "groupIndex": 1,
            }},
            {"id": "dedupe1", "slug": "dedupe1", "label": "Dedupe", "type": "data.batch", "config": {
                "operation": "dedupe",
                "items": {"$kind": "ref", "path": "py1.rows"},
                "field": "id",
            }},
            {"id": "sort1", "slug": "sort1", "label": "Sort", "type": "data.batch", "config": {
                "operation": "sort",
                "items": {"$kind": "ref", "path": "dedupe1.items"},
                "field": "score",
                "order": "desc",
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "py1"},
            {"id": "e2", "source": "py1", "target": "rx1"},
            {"id": "e3", "source": "rx1", "target": "dedupe1"},
            {"id": "e4", "source": "dedupe1", "target": "sort1"},
        ],
    }
    res = await runner.run(wf, session=session)
    assert res.status == "completed", res.error
    assert session.is_started is False
    by_id = {t.nodeId: t.output for t in res.traces}
    assert by_id["rx1"]["matches"] == ["101", "202"]
    assert by_id["sort1"]["items"] == [{"id": 1, "score": 90}, {"id": 2, "score": 50}]


# ---------------------------------------------------------------------------
# 9. control.human_checkpoint (autoSkip + live pause/resolve)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_human_checkpoint_auto_skip_and_live_resume(tmp_path: Path):
    wf = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
            {"id": "wait_h", "slug": "wait_h", "label": "Human", "type": "control.human_checkpoint", "config": {
                "title": "请输入验证码",
                "instructions": "核对后输入 code",
                "openBrowserView": False,
                "inputFields": [{"key": "code", "label": "验证码", "default": "0000"}],
                "timeoutSeconds": 20,
            }},
        ],
        "edges": [{"id": "e1", "source": "start", "target": "wait_h"}],
    }
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://actuator.test") as client:
            # 1) autoSkipHumanCheckpoints=True completes right away with defaults
            r_skip = await client.post("/runs", json={
                "workflow": wf,
                "captureStepFrames": False,
                "autoSkipHumanCheckpoints": True,
            })
            assert r_skip.status_code == 200
            d_skip = r_skip.json()
            assert d_skip["status"] == "completed"
            assert d_skip["traces"][-1]["output"]["userInputs"] == {"code": "0000"}

            # 2) Live run pauses in hub.human_checkpoints until /human-checkpoints/{id}/resolve
            task = asyncio.create_task(client.post("/runs", json={
                "workflow": wf,
                "captureStepFrames": False,
                "autoSkipHumanCheckpoints": False,
            }))
            try:
                async with asyncio.timeout(10):
                    while not app.state.hub.human_checkpoints:
                        await asyncio.sleep(0.02)
                    cp_id = next(iter(app.state.hub.human_checkpoints.keys()))
                    res_cp = await client.post(
                        f"/human-checkpoints/{cp_id}/resolve",
                        json={"action": "resume", "userInputs": {"code": "8899"}},
                    )
                    assert res_cp.status_code == 200
                    run_resp = await task
                data = run_resp.json()
                assert data["status"] == "completed"
                assert data["traces"][-1]["output"]["resumed"] is True
                assert data["traces"][-1]["output"]["userInputs"] == {"code": "8899"}
            finally:
                if not task.done():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)


@pytest.mark.asyncio
async def test_human_checkpoint_allows_live_preview_action_without_deadlock(tmp_path: Path):
    class PageHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            html = (
                "<!doctype html><html><body style='margin:0'>"
                "<button id='btn' style='position:fixed;inset:0;width:100%;height:100%;font-size:24px' "
                "onclick=\"this.textContent='HUMAN_CLICKED'\">INITIAL_TEXT</button>"
                "</body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), PageHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    page_url = f"http://127.0.0.1:{srv.server_port}/"

    wf = {
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start"},
            {"id": "nav", "slug": "nav", "label": "Open", "type": "page.navigate", "config": {"url": page_url}},
            {"id": "wait_h", "slug": "wait_h", "label": "Human", "type": "control.human_checkpoint", "config": {
                "title": "请点击页面按钮",
                "openBrowserView": True,
                "timeoutSeconds": 20,
            }},
            {"id": "read_btn", "slug": "read_btn", "label": "Read", "type": "extract.scalar", "config": {
                "locator": {"strategy": "css", "selector": "#btn"},
                "target": "text",
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "nav"},
            {"id": "e2", "source": "nav", "target": "wait_h"},
            {"id": "e3", "source": "wait_h", "target": "read_btn"},
        ],
    }

    app = create_actuator_app(str(tmp_path))
    session_id = "cp-preview-live"
    try:
        async with app.router.lifespan_context(app):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://actuator.test") as client:
                task = asyncio.create_task(client.post("/runs", json={
                    "workflow": wf,
                    "sessionId": session_id,
                    "headless": True,
                    "captureStepFrames": True,
                    "autoSkipHumanCheckpoints": False,
                }))
                try:
                    async with asyncio.timeout(20):
                        while not app.state.hub.human_checkpoints:
                            await asyncio.sleep(0.05)

                    assert app.state.hub.sessions[session_id].awaiting_human is True
                    nav_info = (await client.get(f"/sessions/{session_id}/preview-navigation")).json()
                    click_resp = await asyncio.wait_for(
                        client.post(
                            f"/sessions/{session_id}/preview-action",
                            json={"action": "click", "x": 120, "y": 120, "pageVersion": nav_info["pageVersion"]},
                        ),
                        timeout=5.0,
                    )
                    assert click_resp.status_code == 200, click_resp.text

                    cp_id = next(iter(app.state.hub.human_checkpoints.keys()))
                    res_cp = await client.post(
                        f"/human-checkpoints/{cp_id}/resolve",
                        json={"action": "resume", "userInputs": {}},
                    )
                    assert res_cp.status_code == 200
                    run_resp = await task
                    data = run_resp.json()
                    assert data["status"] == "completed", data.get("error")
                    read_trace = next(t for t in data["traces"] if t["nodeId"] == "read_btn")
                    assert read_trace["output"] == "HUMAN_CLICKED"
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)
    finally:
        srv.shutdown()
        srv.server_close()
