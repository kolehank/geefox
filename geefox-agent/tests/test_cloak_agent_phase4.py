"""Tests for Phase 4 CloakBrowser extension guidance, GraphBuilder containers, and dry-run errors."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import socket
import sys
import threading
import time

from fastapi import FastAPI, HTTPException, Request
import uvicorn

REPO_ROOT = Path(__file__).resolve().parents[2]
for p in (REPO_ROOT / "geefox-agent" / "src", REPO_ROOT / "geefox-actuator" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from geefox_actuator.protocol import load_node_specs
from geefox_agent.agent import build_agent_system_prompt
from geefox_agent.graph_builder import CanvasGraphBuilder
from geefox_agent.toolkit import ActuatorToolkit


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def _wait_port(port: int, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.05)
    raise TimeoutError(f"Port {port} did not open in {timeout}s")


def _catalog_with_cloak_status(usable: bool, status: str) -> dict:
    specs = load_node_specs()
    nodes = []
    for raw in specs.get("nodes", []):
        item = dict(raw)
        if str(item.get("type", "")).startswith("cloak."):
            item["availability"] = {
                "usable": usable,
                "status": status,
                "enabled": usable,
                "configured": True,
                "missingFields": [] if usable else ["engine"],
                "reason": "" if usable else "CloakBrowser 扩展未启用或引擎未安装",
                "configTarget": {"packageId": "builtin.cloakbrowser", "configScope": "package"},
            }
        nodes.append(item)
    return {
        "nodes": nodes,
        "packages": [
            {
                "id": "builtin.cloakbrowser",
                "name": "CloakBrowser 深度指纹扩展包",
                "enabled": usable,
            }
        ],
    }


def test_agent_prompt_reflects_cloak_extension_availability() -> None:
    wf = {"id": "wf_cloak_prompt", "name": "Prompt Test", "nodes": [], "edges": []}

    prompt_disabled = build_agent_system_prompt(
        wf,
        catalog=_catalog_with_cloak_status(usable=False, status="disabled"),
    )
    assert "CloakBrowser 扩展包当前不可用（status=disabled）" in prompt_disabled
    assert "严禁将其传入 `canvas_upsert_node`" in prompt_disabled
    assert "agent_request_node_setup" in prompt_disabled

    prompt_missing = build_agent_system_prompt(
        wf,
        catalog=_catalog_with_cloak_status(usable=False, status="engine_missing"),
    )
    assert "CloakBrowser 扩展包当前不可用（status=engine_missing）" in prompt_missing

    prompt_enabled = build_agent_system_prompt(
        wf,
        catalog=_catalog_with_cloak_status(usable=True, status="available"),
    )
    assert "CloakBrowser 深度指纹与拟人扩展包（已启用 · 按需选用）" in prompt_enabled
    assert "cloak.human_action" in prompt_enabled
    assert "cloak.swarm_pool" in prompt_enabled
    assert "CLOAK_ENGINE_REQUIRED" in prompt_enabled


def test_toolkit_blocks_unavailable_cloak_nodes_and_allows_when_enabled() -> None:
    async def _run() -> None:
        gb_off = CanvasGraphBuilder(installed_specs=_catalog_with_cloak_status(False, "disabled")["nodes"])
        tk_off = ActuatorToolkit(gb_off, actuator_url="http://127.0.0.1:1")
        try:
            res_off, patches_off, _ = await tk_off.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "human_1",
                    "type": "cloak.human_action",
                    "label": "阅读预热",
                    "config": {"action": "browse_warmup"},
                },
            )
            assert res_off["ok"] is False
            assert res_off["errorCode"] == "NODE_UNAVAILABLE"
            assert patches_off == []
        finally:
            await tk_off.close()

        cat_on = _catalog_with_cloak_status(True, "available")
        gb_on = CanvasGraphBuilder(installed_specs=cat_on["nodes"])
        tk_on = ActuatorToolkit(gb_on, actuator_url="http://127.0.0.1:1", catalog=cat_on)
        try:
            res_start, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "start",
                    "type": "flow.start",
                    "label": "入口",
                    "config": {"humanizePreset": "default"},
                },
            )
            assert res_start["ok"] is True

            res_swarm, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "swarm",
                    "type": "cloak.swarm_pool",
                    "label": "并发池",
                    "connectFromId": "start",
                    "config": {
                        "dispatchMode": "worker_pool",
                        "concurrency": 2,
                        "items": [{"url": "https://example.com/1"}],
                    },
                },
            )
            assert res_swarm["ok"] is True

            res_human, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "warmup",
                    "type": "cloak.human_action",
                    "label": "预热",
                    "parentId": "swarm",
                    "config": {
                        "action": "browse_warmup",
                        "minMs": 500,
                        "maxMs": 800,
                    },
                },
            )
            assert res_human["ok"] is True
            assert res_human["containerEntry"] is True

            res_nav, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "open_detail",
                    "type": "page.navigate",
                    "label": "打开",
                    "parentId": "swarm",
                    "connectFromId": "warmup",
                    "config": {"action": "goto", "url": "{{ swarm.item.url }}"},
                },
            )
            assert res_nav["ok"] is True
            assert gb_on.scope_issues() == []

            # Also verify `connectFromHandle="body"` places first child inside `cloak.profile_scope`
            res_scope, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "prof_scope",
                    "type": "cloak.profile_scope",
                    "label": "档案作用域",
                    "connectFromId": "swarm",
                    "config": {"identityMode": "ephemeral_random"},
                },
            )
            assert res_scope["ok"] is True

            res_silent, _, _ = await tk_on.execute_tool(
                "canvas_upsert_node",
                {
                    "id": "silent_step",
                    "type": "cloak.human_action",
                    "label": "静默等待",
                    "connectFromId": "prof_scope",
                    "connectFromHandle": "body",
                    "config": {"action": "silent_wait", "minMs": 100, "maxMs": 150},
                },
            )
            assert res_silent["ok"] is True
            assert res_silent["parentId"] == "prof_scope"
            assert res_silent["containerEntry"] is True
        finally:
            await tk_on.close()

    asyncio.run(_run())


def test_dry_run_surfaces_cloak_engine_required_detail() -> None:
    port = _free_port()
    app = FastAPI()

    @app.get("/desktop/health")
    async def _health():
        return {"status": "ok", "service": "dscrawler-desktop"}

    @app.put("/sessions/{sid}/leases/{lid}")
    async def _lease(sid: str, lid: str):
        return {"ok": True}

    @app.delete("/sessions/{sid}/leases/{lid}")
    async def _unlease(sid: str, lid: str):
        return {"ok": True}

    @app.post("/runs")
    async def _runs(req: Request):
        raise HTTPException(
            status_code=400,
            detail="[CLOAK_ENGINE_REQUIRED] 请手动切换至 CloakBrowser 引擎后重试。",
        )

    srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=srv.run, daemon=True)
    th.start()
    _wait_port(port)
    try:
        async def _run() -> None:
            gb = CanvasGraphBuilder(
                {
                    "id": "wf_cloak_err",
                    "name": "Err",
                    "nodes": [
                        {
                            "id": "start",
                            "slug": "start",
                            "type": "flow.start",
                            "label": "入口",
                            "position": {"x": 0, "y": 0},
                            "config": {"browserMode": "lazy"},
                        }
                    ],
                    "edges": [],
                }
            )
            tk = ActuatorToolkit(gb, actuator_url=f"http://127.0.0.1:{port}", session_id="s_err")
            try:
                with_err = None
                try:
                    await tk.execute_tool("actuator_dry_run_workflow", {"maxIterationsCap": 1})
                except RuntimeError as exc:
                    with_err = str(exc)
                assert with_err is not None
                assert "CLOAK_ENGINE_REQUIRED" in with_err
            finally:
                await tk.close()

        asyncio.run(_run())
    finally:
        srv.should_exit = True
        th.join(timeout=5)
