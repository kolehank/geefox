"""Tests for Agent auto-proxy fallback, schedule carryover, and Agent preference combinations."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import socket
import sys
import threading
import time
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI, HTTPException, Request
import pytest
import uvicorn

REPO_ROOT = Path(__file__).resolve().parents[2]
for p in (REPO_ROOT / "geefox-agent" / "src", REPO_ROOT / "geefox-actuator" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from geefox_agent.agent import GeeFoxRuleAgent
from geefox_agent.config import LLMSettings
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


class _MockActuatorServer:
    def __init__(self, *, fail_all_proxies: bool = False) -> None:
        self.fail_all_proxies = fail_all_proxies
        self.state: dict = {
            "session_proxy": None,
            "recon_calls": [],
            "proxy_switches": [],
            "schedules_posted": [],
        }
        self.proxies = [
            {
                "id": "px_slow",
                "name": "备用高延迟代理",
                "protocol": "http",
                "host": "10.0.0.9",
                "port": 8080,
                "enabled": True,
                "isDefault": False,
                "lastTest": {"ok": True, "latencyMs": 320, "countryCode": "SG"},
            },
            {
                "id": "px_def",
                "name": "默认通道",
                "protocol": "socks5",
                "host": "10.0.0.1",
                "port": 1080,
                "enabled": True,
                "isDefault": True,
                "lastTest": {"ok": True, "latencyMs": 45, "countryCode": "US"},
            },
        ]
        self.port = _free_port()
        self.base_url = f"http://127.0.0.1:{self.port}"
        self._srv: uvicorn.Server | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> _MockActuatorServer:
        app = FastAPI()
        state = self.state
        proxies = self.proxies
        fail_all = self.fail_all_proxies

        @app.put("/sessions/{sid}/leases/{lid}")
        async def _lease(sid: str, lid: str):
            return {"ok": True}

        @app.delete("/sessions/{sid}/leases/{lid}")
        async def _unlease(sid: str, lid: str):
            return {"ok": True}

        @app.get("/desktop/health")
        async def _health():
            return {"status": "ok", "service": "dscrawler-desktop"}

        @app.get("/protocol/node-specs")
        async def _protocol():
            return {"nodes": []}

        @app.get("/desktop/proxies")
        async def _list_proxies():
            return {"proxies": proxies}

        @app.put("/sessions/{sid}/proxy")
        async def _set_proxy(sid: str, req: Request):
            body = await req.json()
            state["proxy_switches"].append(body)
            if body.get("mode") == "direct":
                state["session_proxy"] = None
                return {"switched": True, "id": None, "name": "直连", "protocol": "direct"}
            pid = body.get("proxyId")
            matched = next((x for x in proxies if x["id"] == pid), None)
            state["session_proxy"] = matched
            return {"switched": True, **(matched or {})}

        @app.post("/sessions/{sid}/recon")
        async def _recon(sid: str, req: Request):
            body = await req.json()
            state["recon_calls"].append(body)
            pmode = body.get("proxyMode")
            pid = body.get("proxyId")
            if pmode is None and state["session_proxy"] is None:
                return {
                    "sessionId": sid,
                    "dom": {"url": "chrome-error://chromewebdata/", "title": "", "repeatingCollections": []},
                    "capturedJsonApis": [],
                    "proxy": None,
                }
            if fail_all:
                raise HTTPException(status_code=500, detail="net::ERR_CONNECTION_TIMED_OUT")
            matched = next((x for x in proxies if x["id"] == pid), state["session_proxy"])
            state["session_proxy"] = matched
            return {
                "sessionId": sid,
                "dom": {"url": body.get("url") or "https://blocked.example.com", "title": "Loaded OK", "repeatingCollections": []},
                "capturedJsonApis": [],
                "proxy": matched,
            }

        @app.post("/desktop/schedules/preview")
        async def _preview(req: Request):
            body = await req.json()
            return {"config": body.get("config", {}), "summary": "每1小时", "nextRuns": ["2026-12-01T00:00:00Z"]}

        @app.post("/runs")
        async def _runs(req: Request):
            body = await req.json()
            wf = body.get("workflow") or {}
            return {
                "runId": "run_mock_1",
                "workflowId": wf.get("id", "wf_pref"),
                "status": "completed",
                "durationMs": 12.0,
                "datasets": {},
                "state": {},
                "nodeOutputs": {"start_1": {"startedAt": "2026-11-30T00:00:00Z"}},
                "traces": [
                    {
                        "nodeId": "start_1",
                        "slug": "start_1",
                        "nodeType": "flow.start",
                        "label": "开始",
                        "status": "success",
                        "durationMs": 5.0,
                        "output": {"startedAt": "2026-11-30T00:00:00Z"},
                    }
                ],
                "artifacts": [],
            }

        @app.post("/desktop/schedules", status_code=201)
        async def _create_schedule(req: Request):
            body = await req.json()
            state["schedules_posted"].append(body)
            return {
                "id": "sch_test_1",
                "name": body.get("name") or "Auto Schedule",
                "ruleId": body["ruleId"],
                "ruleName": "Test Rule",
                "summary": "每 1 小时",
                "nextRunAt": "2026-12-01T00:00:00Z",
                "overlapPolicy": "skip",
                "proxyMode": body.get("proxyMode", "inherit"),
                "proxyId": body.get("proxyId"),
                "proxyName": "默认通道" if body.get("proxyId") == "px_def" else None,
            }

        self._srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=self.port, log_level="warning"))
        self._thread = threading.Thread(target=self._srv.run, daemon=True)
        self._thread.start()
        _wait_port(self.port)
        return self

    def stop(self) -> None:
        if self._srv is not None:
            self._srv.should_exit = True
        if self._thread is not None:
            self._thread.join(timeout=5)


def test_recon_auto_proxy_fallback_and_schedule_carryover() -> None:
    srv1 = _MockActuatorServer(fail_all_proxies=False).start()
    try:
        async def _run1() -> None:
            gb = CanvasGraphBuilder({"id": "wf_1", "name": "Demo", "nodes": [], "edges": [], "inputs": [], "stateSchema": []})
            tk = ActuatorToolkit(gb, actuator_url=srv1.base_url, session_id="s_agent")
            try:
                res, _patches, _evt = await tk.execute_tool("actuator_recon_page", {"url": "https://blocked.example.com"})
                assert res.get("autoProxySwitched") is True
                assert res["proxyUsed"]["id"] == "px_def"
                assert srv1.state["recon_calls"][0].get("proxyMode") is None
                assert srv1.state["recon_calls"][1].get("proxyId") == "px_def"

                sch_res, _p, _e = await tk.execute_tool(
                    "agent_create_schedule",
                    {"mode": "interval", "config": {"every": 1, "unit": "hours"}},
                )
                assert sch_res["ok"] is True
                assert srv1.state["schedules_posted"][0]["proxyMode"] == "profile"
                assert srv1.state["schedules_posted"][0]["proxyId"] == "px_def"

                prop = await tk.build_default_schedule_proposal(verified=True)
                assert prop["payload"]["proxyMode"] == "profile"
                assert prop["payload"]["proxyId"] == "px_def"
            finally:
                await tk.close()

        asyncio.run(_run1())
    finally:
        srv1.stop()

    srv2 = _MockActuatorServer(fail_all_proxies=True).start()
    try:
        async def _run2() -> None:
            gb2 = CanvasGraphBuilder({"id": "wf_2", "name": "Demo2", "nodes": [], "edges": [], "inputs": [], "stateSchema": []})
            tk2 = ActuatorToolkit(gb2, actuator_url=srv2.base_url, session_id="s_agent2")
            try:
                with pytest.raises(RuntimeError, match="启用代理均无法连通"):
                    await tk2.execute_tool("actuator_recon_page", {"url": "https://blocked.example.com"})
                assert tk2._active_proxy is None
                assert any(sw.get("mode") == "direct" for sw in srv2.state["proxy_switches"])
            finally:
                await tk2.close()

        asyncio.run(_run2())
    finally:
        srv2.stop()


def _fake_stream_chunks(text: str = "", tool_calls: list[dict] | None = None):
    chunks = []
    if text:
        chunks.append(SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content=text, tool_calls=None, reasoning_content=None))]))
    for idx, tc in enumerate(tool_calls or []):
        chunks.append(
            SimpleNamespace(
                choices=[
                    SimpleNamespace(
                        delta=SimpleNamespace(
                            content=None,
                            reasoning_content=None,
                            tool_calls=[
                                SimpleNamespace(
                                    index=idx,
                                    id=tc["id"],
                                    function=SimpleNamespace(
                                        name=tc["name"],
                                        arguments=json.dumps(tc["args"], ensure_ascii=False),
                                    ),
                                )
                            ],
                        )
                    )
                ]
            )
        )

    class _Iter:
        def __aiter__(self):
            self._it = iter(chunks)
            return self

        async def __anext__(self):
            try:
                return next(self._it)
            except StopIteration as exc:
                raise StopAsyncIteration from exc

    return _Iter()


@pytest.mark.parametrize(
    "auto_quality_test,auto_schedule_prompt,expect_verified,expect_proposal,expect_propose_tool",
    [
        (True, True, True, True, True),
        (True, False, True, False, False),
        (False, True, False, True, True),
        (False, False, False, False, False),
    ],
)
def test_agent_preference_combinations(
    auto_quality_test: bool,
    auto_schedule_prompt: bool,
    expect_verified: bool,
    expect_proposal: bool,
    expect_propose_tool: bool,
) -> None:
    srv = _MockActuatorServer().start()
    try:
        async def _run() -> None:
            turn_count = 0
            seen_tools_names: list[str] = []

            async def fake_create(**kwargs):
                nonlocal turn_count
                turn_count += 1
                if "tools" in kwargs and not seen_tools_names:
                    seen_tools_names.extend(t["function"]["name"] for t in kwargs["tools"])
                if turn_count == 1:
                    return _fake_stream_chunks(
                        tool_calls=[
                            {
                                "id": "call_1",
                                "name": "canvas_upsert_node",
                                "args": {
                                    "id": "start_1",
                                    "type": "flow.start",
                                    "label": "开始",
                                    "config": {"browserMode": "none"},
                                },
                            }
                        ]
                    )
                if auto_quality_test and turn_count == 2:
                    return _fake_stream_chunks(
                        tool_calls=[{"id": "call_2", "name": "actuator_dry_run_workflow", "args": {"maxIterationsCap": 1}}]
                    )
                if auto_quality_test and turn_count == 3:
                    return _fake_stream_chunks(
                        tool_calls=[
                            {
                                "id": "call_3",
                                "name": "actuator_review_output",
                                "args": {"runId": "run_mock_1", "decision": "accept", "reason": "样本正常", "issues": []},
                            }
                        ]
                    )
                return _fake_stream_chunks(text="流程已搭建完成。")

            settings = LLMSettings(
                baseUrl="https://api.example.invalid/v1",
                apiKey="sk-test-key",
                model="gpt-4o",
                actuatorUrl=srv.base_url,
                autoQualityTest=auto_quality_test,
                autoSchedulePrompt=auto_schedule_prompt,
            )
            agent = GeeFoxRuleAgent(settings=settings)
            events: list[dict] = []

            class _FakeClient:
                def __init__(self, **_kwargs):
                    self.chat = SimpleNamespace(completions=SimpleNamespace(create=fake_create))

                async def close(self):
                    pass

            with patch("geefox_agent.agent.AsyncOpenAI", _FakeClient):
                async for evt in agent.stream_session(
                    messages=[{"role": "user", "content": "帮我建个测试流程"}],
                    current_workflow={"id": "wf_pref", "name": "Pref Test", "nodes": [], "edges": [], "inputs": [], "stateSchema": []},
                    schedules_enabled=True,
                ):
                    events.append(evt)

            assert ("agent_propose_schedule" in seen_tools_names) is expect_propose_tool
            assert "agent_list_proxies" in seen_tools_names
            assert "actuator_set_session_proxy" in seen_tools_names

            done_evt = next((e for e in events if e.get("type") == "done"), None)
            assert done_evt is not None
            assert bool(done_evt.get("verified")) is expect_verified

            has_verified_status = any(e.get("type") == "status" and e.get("content") == "verified" for e in events)
            assert has_verified_status is expect_verified

            proposals = [e for e in events if e.get("type") == "schedule_action"]
            assert (len(proposals) == 1) is expect_proposal

        asyncio.run(_run())
    finally:
        srv.stop()


def test_build_agent_system_prompt_includes_step4_when_auto_quality_enabled() -> None:
    from geefox_agent.agent import build_agent_system_prompt

    wf = {"id": "wf_step4", "name": "Step4", "nodes": [], "edges": [], "inputs": [], "stateSchema": []}
    prompt_on = build_agent_system_prompt(wf, auto_quality_test=True)
    assert "{quality_step_rules}" not in prompt_on
    assert "4. **真机试跑闭环验证与自愈**：" in prompt_on
    assert "actuator_review_output" in prompt_on

    prompt_off = build_agent_system_prompt(wf, auto_quality_test=False)
    assert "4. **按用户偏好跳过自动测试" in prompt_off


def test_all_actuator_httpx_clients_disable_trust_env() -> None:
    import ast

    for rel_path in (
        REPO_ROOT / "geefox-agent" / "src" / "geefox_agent" / "agent.py",
        REPO_ROOT / "geefox-agent" / "src" / "geefox_agent" / "toolkit.py",
    ):
        tree = ast.parse(rel_path.read_text(encoding="utf-8"), filename=str(rel_path))
        found = 0
        for node in ast.walk(tree):
            if not isinstance(node, ast.Call):
                continue
            func = node.func
            if isinstance(func, ast.Attribute) and func.attr == "AsyncClient":
                found += 1
                kw = {k.arg: k.value for k in node.keywords if k.arg}
                assert "trust_env" in kw, f"{rel_path.name}:{node.lineno} missing trust_env=False"
                assert isinstance(kw["trust_env"], ast.Constant) and kw["trust_env"].value is False, (
                    f"{rel_path.name}:{node.lineno} expected trust_env=False"
                )
        assert found > 0


def test_graph_builder_upsert_node_slug_collision_does_not_overwrite_distinct_node() -> None:
    builder = CanvasGraphBuilder({"id": "wf_slug", "name": "SlugTest", "nodes": [], "edges": []})
    n1, _ = builder.upsert_node("node_alpha", "data.transform", label="第一个")
    n2, _ = builder.upsert_node("node_beta", "data.transform", label="第二个", slug=n1["slug"])

    assert n1["id"] == "node_alpha"
    assert n2["id"] == "node_beta"
    assert n1["slug"] != n2["slug"]
    assert n2["slug"] == f"{n1['slug']}_2"

    # Non-ASCII IDs falling back to defaultSlug must also create separate nodes instead of colliding
    c1, _ = builder.upsert_node("步骤一", "data.transform", label="中文一")
    c2, _ = builder.upsert_node("步骤二", "data.transform", label="中文二")
    assert len({c1["id"], c2["id"], n1["id"], n2["id"]}) == 4
    assert c1["slug"] != c2["slug"]

    # Same node_id updates in place
    updated, _ = builder.upsert_node("node_alpha", "data.transform", label="第一个已更新")
    assert updated["id"] == "node_alpha"
    assert updated["slug"] == n1["slug"]
    assert updated["label"] == "第一个已更新"

