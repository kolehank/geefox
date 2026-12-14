"""Tests for Actuator active-run tracking, fail-fast busy guards, and stop-active-run."""

from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path

import httpx
import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
for p in (REPO_ROOT / "geefox-actuator" / "src", REPO_ROOT / "geefox-agent" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from geefox_actuator.server.app import create_actuator_app  # noqa: E402


def _slow_wait_workflow(delay_ms: int = 60_000) -> dict:
    return {
        "version": "1.0",
        "id": "wf_slow",
        "name": "Slow Wait Workflow",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
            {
                "id": "wait",
                "slug": "wait",
                "label": "Wait Long",
                "type": "wait.until",
                "config": {"waitMode": "delay", "delayMs": delay_ms, "jitterMs": 0},
            },
        ],
        "edges": [{"id": "e1", "source": "start", "target": "wait"}],
    }


def _human_checkpoint_workflow() -> dict:
    return {
        "version": "1.0",
        "id": "wf_human",
        "name": "Human Checkpoint Workflow",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
            {
                "id": "cp1",
                "slug": "cp1",
                "label": "人工扫码",
                "type": "control.human_checkpoint",
                "config": {"title": "请完成登录验证", "timeoutSeconds": 120},
            },
        ],
        "edges": [{"id": "e1", "source": "start", "target": "cp1"}],
    }


def _fast_workflow() -> dict:
    return {
        "version": "1.0",
        "id": "wf_fast",
        "name": "Fast Workflow",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
        ],
        "edges": [],
    }


@pytest.mark.asyncio
async def test_anonymous_run_registers_and_is_visible_via_active_run(tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://actuator.test",
            timeout=15.0,
        ) as client:
            req_task = asyncio.create_task(
                client.post(
                    "/runs",
                    json={
                        "workflow": _slow_wait_workflow(),
                        "sessionId": "anon_sess",
                        "source": "agent_dry_run",
                        "captureStepFrames": False,
                    },
                )
            )
            try:
                async with asyncio.timeout(10):
                    while True:
                        ar = (await client.get("/sessions/anon_sess/active-run")).json()
                        if ar["hasActiveRun"] and (ar["activeRun"] or {}).get("currentNodeId") == "wait":
                            break
                        await asyncio.sleep(0.02)

                assert ar["executionLocked"] is True
                run_info = ar["activeRun"]
                assert run_info["requestId"].startswith("run_")
                assert run_info["source"] == "agent_dry_run"
                assert run_info["currentNodeLabel"] == "Wait Long"
                assert run_info["awaitingHuman"] is False

                stop_res = (await client.post("/sessions/anon_sess/stop-active-run")).json()
                assert stop_res["ok"] is True
                assert stop_res["stopped"] is True
                assert stop_res["hadActiveRun"] is True
                assert stop_res["lockReleased"] is True
                assert stop_res["activeRun"] is None

                after = (await client.get("/sessions/anon_sess/active-run")).json()
                assert after["hasActiveRun"] is False
                assert after["executionLocked"] is False

                run_resp = await req_task
                assert run_resp.json()["status"] == "stopped"
            finally:
                if not req_task.done():
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_fail_if_busy_returns_409_without_blocking_for_runs_stream_and_browser_endpoints(tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://actuator.test",
            timeout=15.0,
        ) as client:
            req_task = asyncio.create_task(
                client.post(
                    "/runs",
                    json={
                        "workflow": _slow_wait_workflow(),
                        "sessionId": "busy_sess",
                        "requestId": "busy_run_1",
                        "source": "agent_dry_run",
                        "captureStepFrames": False,
                    },
                )
            )
            try:
                async with asyncio.timeout(10):
                    while True:
                        ar = (await client.get("/sessions/busy_sess/active-run")).json()
                        if ar["hasActiveRun"] and (ar["activeRun"] or {}).get("currentNodeId") == "wait":
                            break
                        await asyncio.sleep(0.02)

                t0 = time.monotonic()
                busy_run = await client.post(
                    "/runs",
                    json={
                        "workflow": _fast_workflow(),
                        "sessionId": "busy_sess",
                        "failIfBusy": True,
                        "captureStepFrames": False,
                    },
                )
                assert time.monotonic() - t0 < 2.0
                assert busy_run.status_code == 409
                detail = busy_run.json()["detail"]
                assert detail["errorCode"] == "SESSION_RUN_BUSY"
                assert detail["activeRun"]["requestId"] == "busy_run_1"

                t1 = time.monotonic()
                busy_stream = await client.post(
                    "/runs/stream",
                    json={
                        "workflow": _fast_workflow(),
                        "sessionId": "busy_sess",
                        "failIfBusy": True,
                        "captureStepFrames": False,
                    },
                )
                assert time.monotonic() - t1 < 2.0
                assert busy_stream.status_code == 409
                assert busy_stream.json()["detail"]["errorCode"] == "SESSION_RUN_BUSY"

                t2 = time.monotonic()
                busy_dom = await client.post(
                    "/sessions/busy_sess/inspect-dom",
                    json={"selector": "body"},
                    headers={"X-Geefox-Fail-If-Busy": "1"},
                )
                assert time.monotonic() - t2 < 2.0
                assert busy_dom.status_code == 409
                assert busy_dom.json()["detail"]["errorCode"] == "SESSION_RUN_BUSY"
            finally:
                await client.post("/sessions/busy_sess/stop-active-run")
                if not req_task.done():
                    await asyncio.gather(req_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_stop_active_run_cancels_human_checkpoint_and_allows_immediate_rerun(tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://actuator.test",
            timeout=15.0,
        ) as client:
            req_task = asyncio.create_task(
                client.post(
                    "/runs",
                    json={
                        "workflow": _human_checkpoint_workflow(),
                        "sessionId": "human_sess",
                        "requestId": "human_run_1",
                        "autoSkipHumanCheckpoints": False,
                        "captureStepFrames": False,
                    },
                )
            )
            try:
                async with asyncio.timeout(10):
                    while True:
                        ar = (await client.get("/sessions/human_sess/active-run")).json()
                        if ar["hasActiveRun"] and (ar["activeRun"] or {}).get("awaitingHuman") is True:
                            break
                        await asyncio.sleep(0.02)

                assert ar["activeRun"]["checkpointId"]
                stop_res = (
                    await client.post(
                        "/sessions/human_sess/stop-active-run",
                        json={"waitTimeoutSeconds": 5.0},
                    )
                ).json()
                assert stop_res["ok"] is True
                assert stop_res["stopped"] is True
                assert stop_res["hadActiveRun"] is True
                assert stop_res["lockReleased"] is True
                assert stop_res["stoppedRun"]["awaitingHuman"] is True

                await req_task

                rerun = await client.post(
                    "/runs",
                    json={
                        "workflow": _fast_workflow(),
                        "sessionId": "human_sess",
                        "failIfBusy": True,
                        "captureStepFrames": False,
                    },
                )
                assert rerun.status_code == 200
                assert rerun.json()["status"] == "completed"
            finally:
                if not req_task.done():
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)


@pytest.mark.asyncio
async def test_legacy_stop_endpoint_preserves_exact_response_shape(tmp_path: Path):
    app = create_actuator_app(str(tmp_path))
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://actuator.test",
            timeout=15.0,
        ) as client:
            assert (await client.post("/runs/nonexistent/stop")).json() == {"stopping": False}
            req_task = asyncio.create_task(
                client.post(
                    "/runs",
                    json={
                        "workflow": _slow_wait_workflow(),
                        "sessionId": "legacy_sess",
                        "requestId": "legacy_1",
                        "captureStepFrames": False,
                    },
                )
            )
            try:
                async with asyncio.timeout(10):
                    while "legacy_1" not in app.state.hub.runners:
                        await asyncio.sleep(0.02)
                    assert (await client.post("/runs/legacy_1/stop")).json() == {"stopping": True}
                    res = await req_task
                assert res.json()["status"] == "stopped"
                assert (await client.post("/runs/legacy_1/stop")).json() == {"stopping": False}
            finally:
                if not req_task.done():
                    req_task.cancel()
                    await asyncio.gather(req_task, return_exceptions=True)
