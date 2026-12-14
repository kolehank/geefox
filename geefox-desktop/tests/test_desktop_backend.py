"""Tests for standalone DsCrawler Desktop backend wrapper inside `geefox-desktop/`."""

from __future__ import annotations

import asyncio
from hmac import digest
import importlib.util
import json
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import sys
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4
import httpx
import pytest

DESKTOP_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = DESKTOP_ROOT.parent
for p in (DESKTOP_ROOT, REPO_ROOT / "dscrawler-actuator" / "src", REPO_ROOT / "geefox-agent" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from fastapi.testclient import TestClient
from backend.runtime_providers import DesktopChromiumProvider, create_provider_from_profile, discover_local_browsers, probe_browser_profile
from backend.server import create_desktop_app
from backend.sidecar_ports import bind_sidecar_socket, read_sidecar_port, write_sidecar_status
from backend.store import DesktopStore, _legacy_seed_workflows, select_default_runtime_id
from backend import agent_server, cloakbrowser_installer, runtime_providers, windows_sidecars
from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.models.events import WorkflowRunResult
from geefox_actuator.server.sessions import SessionActivity


def wait_until(predicate, timeout: float = 4) -> None:
    deadline = monotonic() + timeout
    while not predicate():
        if monotonic() >= deadline:
            pytest.fail("Timed out waiting for the Desktop queue")
        sleep(.025)


def test_ready_and_actuator_respond_during_proxy_db_contention(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN", "health-test")
    app = create_desktop_app(data_dir=tmp_path / "data")
    store = app.state.desktop_store

    async def check():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()
        original_write = store.bulk_set_proxies_enabled

        def write(ids, enabled):
            loop.call_soon_threadsafe(entered.set)
            return original_write(ids, enabled)

        monkeypatch.setattr(store, "bulk_set_proxies_enabled", write)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://desktop") as client:
            created = await client.post("/desktop/proxies", json={"name": "local", "host": "127.0.0.1", "port": 8888})
            proxy_id = created.json()["proxy"]["id"]
            connection = sqlite3.connect(store.db_path)
            try:
                connection.execute("BEGIN IMMEDIATE")
                mutation = asyncio.create_task(client.post("/desktop/proxies/batch/enabled",
                                                           json={"ids": [proxy_id], "enabled": False}))
                await asyncio.wait_for(entered.wait(), 2)
                challenge = "a" * 32
                ready = await client.get("/desktop/ready", headers={"X-Dscrawler-Desktop-Challenge": challenge})
                proof = digest(b"health-test", f"dscrawler-desktop:{challenge}".encode(), "sha256").hex()
                assert ready.json() == {"status": "ok", "service": "dscrawler-desktop", "proof": proof}
                assert (await client.get("/api/actuator/health")).json()["service"] == "dscrawler-actuator"
                assert not mutation.done()
            finally:
                connection.close()
            assert (await mutation).json()["updated"] == 1
            assert (await client.get("/desktop/ready", headers={"X-Dscrawler-Desktop-Challenge": "short"})).status_code == 403

    asyncio.run(check())


def test_catalog_slow_runtime_lookup_keeps_health_responsive(tmp_path) -> None:
    app = create_desktop_app(data_dir=tmp_path / "data")

    async def check():
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = Event()
        reads = 0

        def runtime_status():
            nonlocal reads
            reads += 1
            loop.call_soon_threadsafe(started.set)
            assert release.wait(3)
            return {"cloakbrowserInstalled": True}

        app.state.node_manager.set_runtime_status_provider(runtime_status)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://desktop") as client:
            catalog = asyncio.create_task(client.get("/api/actuator/protocol/node-specs"))
            try:
                await asyncio.wait_for(started.wait(), 2)
                assert (await client.get("/desktop/ready")).status_code == 200
                assert not catalog.done()
            finally:
                release.set()
            assert (await catalog).status_code == 200
            assert reads == 1

    asyncio.run(check())


def test_desktop_providers_and_api(tmp_path: Path) -> None:
    discovered = discover_local_browsers()
    assert {"local-chrome", "local-edge", "cloakbrowser"} <= set(discovered.keys())

    p_chrome = create_provider_from_profile({"kind": "local-chrome", "headless": True})
    assert isinstance(p_chrome, DesktopChromiumProvider)
    assert p_chrome.channel == "chrome"

    p_edge = create_provider_from_profile({"kind": "local-edge", "headless": True})
    assert isinstance(p_edge, DesktopChromiumProvider)
    assert p_edge.channel == "msedge"

    p_cloak = create_provider_from_profile({"kind": "cloakbrowser", "headless": True})
    assert isinstance(p_cloak, DesktopChromiumProvider)
    assert p_cloak.channel is None

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    with TestClient(app) as client:
        # Both direct /desktop/bootstrap and /api/actuator/desktop/bootstrap work via PathRewriteMiddleware
        resp = client.get("/api/actuator/desktop/bootstrap")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["tasks"] == []
        assert all(rule["lastRunStatus"] == "idle" for rule in data["rules"])
        assert [r["name"] for r in data["runtimes"]] == ["本地Edge环境", "本地Chrome环境", "本地CloakBrowser环境", "DsCrawler 插件连接"]
        assert [r["tag"] for r in data["runtimes"]] == ["默认推荐", "默认推荐", "指纹浏览器", "真实浏览器"]
        assert [r["features"] for r in data["runtimes"]] == [
            ["本地启动", "CDP连接"], ["本地启动", "CDP连接"], ["本地启动", "CDP连接", "随机指纹"], ["一键配对", "真实登录态", "零端口冲突"],
        ]
        assert data["runtimes"][2]["summary"] == "CloakBrowser 是一款开源的指纹浏览器，可以随机/自定义指纹，适用于反爬对抗。"
        assert data["activeRuntime"]["id"] == select_default_runtime_id(discover_local_browsers())

        # Switch default runtime
        sw = client.post("/api/actuator/desktop/runtimes/rt_cloakbrowser/default")
        assert sw.status_code == 200
        assert sw.json()["activeRuntime"]["id"] == "rt_cloakbrowser"

        # Probe runtime
        pr = client.post("/api/actuator/desktop/runtimes/rt_local_chrome/probe", json={"liveLaunch": False})
        assert pr.status_code == 200
        assert pr.json()["probe"]["status"] == "not-tested"
        assert "latencyMs" not in pr.json()["probe"]

        # Task replay detail
        rule = data["rules"][0]
        run_id = "run_replay_test"
        app.state.desktop_store.create_task_run(
            run_id=run_id, rule_id=rule["id"], rule_name=rule["name"], runtime_id=rule["runtimeId"],
            runtime_name=rule["runtimeName"], workflow_snapshot=rule["workflow"],
        )
        td = client.get(f"/api/actuator/desktop/tasks/{run_id}")
        assert td.status_code == 200
        assert "workflowSnapshot" in td.json()


def test_task_history_upgrade_and_recovery(tmp_path: Path) -> None:
    store = DesktopStore(tmp_path)
    hn = store.get_rule("rule_hn_hot")
    books = store.get_rule("rule_books_paginated")

    def create_task(run_id: str, rule: dict) -> None:
        store.create_task_run(
            run_id=run_id, rule_id=rule["id"], rule_name=rule["name"], runtime_id=rule["runtimeId"],
            runtime_name=rule["runtimeName"], workflow_snapshot=rule["workflow"],
        )

    create_task("run_seed01", hn)
    create_task("run_seed02", books)
    create_task("run_older", hn)
    create_task("run_newer", hn)
    store.finalize_task_run("run_newer", rule_id=hn["id"], status="completed", duration_ms=20,
                            traces=[], datasets={"rows": [{"title": "Real result"}]})
    store.finalize_task_run("run_older", rule_id=hn["id"], status="failed", duration_ms=50, traces=[], datasets={})
    latest = store.get_rule(hn["id"])
    assert (latest["lastRunId"], latest["lastRunStatus"], latest["lastRunRows"]) == ("run_newer", "completed", 1)

    database = sqlite3.connect(store.db_path)
    with database:
        database.execute("PRAGMA user_version = 0")
        database.execute("UPDATE rules SET last_run_id = 'run_older' WHERE id = ?", (hn["id"],))
    database.close()

    migrated = DesktopStore(tmp_path)
    assert migrated.get_rule(hn["id"])["lastRunId"] == "run_newer"
    assert migrated.get_rule(books["id"])["lastRunStatus"] == "idle"
    assert {item["runId"] for item in migrated.list_tasks()} == {"run_older", "run_newer"}
    assert migrated.get_task("run_newer")["datasets"] == {"rows": [{"title": "Real result"}]}

    create_task("run_interrupted", hn)
    store.update_task_progress("run_interrupted", completed_steps=2, total_steps=4, current_label="测试", total_rows=0)
    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        task = client.get("/desktop/tasks/run_interrupted").json()
        assert task["status"] == "failed"
        assert task["completedSteps"] == 2
        assert "执行中断" in task["progressText"]
        assert task["finishedAt"]
        assert client.get(f"/desktop/rules/{hn['id']}").json()["lastRunId"] == "run_interrupted"
        assert client.get(f"/desktop/rules/{hn['id']}").json()["lastRunStatus"] == "failed"
        assert client.get("/desktop/tasks/run_newer").json()["status"] == "completed"


def test_boot_detects_browser_binaries_and_preserves_saved_paths(tmp_path, monkeypatch) -> None:
    chrome = tmp_path / "chrome.exe"
    edge = tmp_path / "msedge.exe"
    chrome.touch()
    old_chrome = tmp_path / "old" / "chrome.exe"
    old_chrome.parent.mkdir()
    old_chrome.touch()

    paths = {"local-chrome": [chrome], "local-edge": [edge], "cloakbrowser": []}
    monkeypatch.setattr(runtime_providers, "_candidate_paths", paths.__getitem__)
    find_spec = importlib.util.find_spec
    monkeypatch.setattr(importlib.util, "find_spec", lambda name: object() if name == "cloakbrowser" else find_spec(name))

    store = DesktopStore(tmp_path / "data")
    store.update_runtime("rt_local_chrome", {"executablePath": str(old_chrome)})
    old_chrome.unlink()

    stages = []
    app = create_desktop_app(data_dir=store.data_dir, report_boot_stage=stages.append)
    assert stages == ["database", "browsers", "actuator"]
    with TestClient(app) as client:
        edge_info, chrome_info, cloak_info, ext_info = client.get("/desktop/bootstrap").json()["runtimes"]
        assert ext_info["id"] == "rt_extension_bridge"
        assert chrome_info["executablePath"] == str(old_chrome)
        assert chrome_info["installation"] == {
            "installed": True, "executablePath": str(chrome), "configuredPathMissing": True, "packageInstalled": False,
        }
        assert not edge_info["installation"]["installed"]
        assert not cloak_info["installation"]["installed"]
        assert cloak_info["installation"]["packageInstalled"]

        edge.touch()
        report = client.post("/desktop/runtimes/rt_local_edge/probe", json={"liveLaunch": False}).json()
        assert report["installation"]["installed"]
        assert report["probe"]["status"] == "not-tested"


def test_default_runtime_and_explicit_task_override(tmp_path, monkeypatch) -> None:
    app = create_desktop_app(data_dir=tmp_path)
    captured = []

    async def finish(self, workflow, *, inputs, session):
        captured.append(session.provider.channel)
        return WorkflowRunResult(runId="internal", workflowId=workflow["id"], status="completed", durationMs=10)

    monkeypatch.setattr(ActuatorRunner, "run", finish)
    with TestClient(app) as client:
        rule = client.get("/desktop/bootstrap").json()["rules"][0]
        assert client.post("/desktop/runtimes/rt_local_edge/default").status_code == 200
        assert BrowserSession(artifact_dir=tmp_path).provider.channel == "msedge"
        assert client.get(f"/desktop/rules/{rule['id']}").json()["runtimeId"] == "rt_local_edge"
        assert client.post("/desktop/tasks/run", json={"ruleId": rule["id"]}).json()["runtimeId"] == "rt_local_edge"
        response = client.post("/desktop/tasks/run", json={"ruleId": rule["id"], "runtimeId": "rt_local_chrome"})
        assert response.json()["runtimeId"] == "rt_local_chrome"
        assert client.post("/desktop/tasks/run", json={"ruleId": rule["id"], "runtimeId": "missing"}).status_code == 404
        wait_until(lambda: len(captured) == 2)
    assert captured == ["msedge", "chrome"]


def test_task_search_covers_every_page_and_prioritizes_active_runs(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path)
    store = app.state.desktop_store
    rule = store.list_rules()[0]
    with TestClient(app) as client:
        for run_id in ("audit_running", "audit_old", "audit_new"):
            store.create_task_run(run_id=run_id, rule_id=rule["id"], rule_name=rule["name"], runtime_id=rule["runtimeId"],
                                  runtime_name=rule["runtimeName"], workflow_snapshot=rule["workflow"])
            if run_id != "audit_running":
                store.finalize_task_run(run_id, rule_id=rule["id"], status="completed", duration_ms=10, traces=[], datasets={})
        first = client.get("/desktop/tasks?pageSize=1").json()
        assert first["total"] == 3 and first["stats"]["running"] == 1
        assert first["tasks"][0]["runId"] == "audit_running"
        last = client.get("/desktop/tasks?pageSize=1&page=3").json()
        assert last["tasks"][0]["runId"] == "audit_old"
        found = client.get("/desktop/tasks?pageSize=1&q=audit_old").json()
        assert found["total"] == 1 and found["tasks"][0]["runId"] == "audit_old"
        completed = client.get("/desktop/tasks?pageSize=1&page=9&status=completed").json()
        assert completed["total"] == 2 and completed["page"] == 2
        assert completed["tasks"][0]["runId"] == "audit_old"
        assert completed["stats"]["total"] == 3 and completed["stats"]["running"] == 1
        assert client.get("/desktop/tasks?q=audit_running&status=completed").json()["tasks"] == []
        assert client.get("/desktop/tasks?q=audit_old&status=completed").json()["total"] == 1
        assert client.get("/desktop/tasks?status=invalid").status_code == 422


def test_queue_fifo_cancel_and_change_parallelism(tmp_path: Path, monkeypatch) -> None:
    started = []
    gates = {index: Event() for index in range(1, 7)}

    async def run(self, workflow, *, inputs, session):
        index = inputs["index"]
        started.append(index)
        while not gates[index].is_set():
            await asyncio.sleep(.02)
        return WorkflowRunResult(runId="internal", workflowId=workflow["id"], status="completed", durationMs=25)

    monkeypatch.setattr(ActuatorRunner, "run", run)
    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        assert client.post("/desktop/shutdown").status_code == 403
        assert client.get("/desktop/tasks").json()["maxParallel"] == 3
        assert client.put("/desktop/tasks/settings", json={"maxParallel": 0}).status_code == 422
        assert client.put("/desktop/tasks/settings", json={"maxParallel": 9}).status_code == 422
        assert client.put("/desktop/tasks/settings", json={"maxParallel": 2}).status_code == 200
        rule = client.get("/desktop/rules").json()["rules"][0]
        runs = {}
        for index in gates:
            response = client.post("/desktop/tasks/run", json={"ruleId": rule["id"], "inputs": {"index": index}})
            assert response.status_code == 202
            runs[index] = response.json()["runId"]

        def task(index):
            return client.get(f"/desktop/tasks/{runs[index]}").json()

        wait_until(lambda: started == [1, 2])
        page = client.get("/desktop/tasks").json()
        assert page["maxParallel"] == 2 and page["stats"]["running"] == 2 and page["stats"]["queued"] == 4
        assert task(3)["queuePosition"] == 1 and task(6)["queuePosition"] == 4
        assert client.post(f"/desktop/tasks/{runs[3]}/stop").json()["stopping"]
        assert task(3)["status"] == "stopped" and task(3)["startedAt"] is None
        assert task(4)["queuePosition"] == 1

        assert client.put("/desktop/tasks/settings", json={"maxParallel": 1}).json()["maxParallel"] == 1
        gates[2].set()
        wait_until(lambda: task(2)["status"] == "completed")
        assert task(4)["status"] == "queued"
        gates[1].set()
        wait_until(lambda: started == [1, 2, 4])
        assert client.put("/desktop/tasks/settings", json={"maxParallel": 2}).status_code == 200
        wait_until(lambda: started == [1, 2, 4, 5])
        assert task(6)["queuePosition"] == 1
        for index in (4, 5, 6):
            gates[index].set()
        wait_until(lambda: task(6)["status"] == "completed")
        assert started == [1, 2, 4, 5, 6]


def test_queue_resume_does_not_restart_interrupted_work(tmp_path: Path, monkeypatch) -> None:
    launches = []
    release = Event()

    async def run(self, workflow, *, inputs, session):
        launches.append((inputs["index"], session.provider.headless))
        while not release.is_set():
            await asyncio.sleep(.02)
        return WorkflowRunResult(runId="internal", workflowId=workflow["id"], status="completed", durationMs=20)

    monkeypatch.setattr(ActuatorRunner, "run", run)
    app = create_desktop_app(data_dir=tmp_path)
    rule = app.state.desktop_store.list_rules()[0]
    with TestClient(app) as client:
        client.put("/desktop/tasks/settings", json={"maxParallel": 1}).raise_for_status()
        first = client.post("/desktop/tasks/run", json={"ruleId": rule["id"], "inputs": {"index": 1}}).json()
        second = client.post("/desktop/tasks/run", json={"ruleId": rule["id"], "inputs": {"index": 2}, "headless": False}).json()
        wait_until(lambda: len(launches) == 1)
        assert client.get(f"/desktop/tasks/{second['runId']}").json()["status"] == "queued"
        with pytest.raises(RuntimeError, match="另一 DsCrawler Desktop"):
            with TestClient(create_desktop_app(data_dir=tmp_path)):
                pytest.fail("A second scheduler opened the same database")

    store = DesktopStore(tmp_path)
    assert store.get_task(first["runId"])["status"] == "failed"
    assert store.get_task(second["runId"])["status"] == "queued"
    release.set()
    with TestClient(create_desktop_app(data_dir=tmp_path)) as client:
        wait_until(lambda: client.get(f"/desktop/tasks/{second['runId']}").json()["status"] == "completed")
        assert client.get("/desktop/tasks").json()["maxParallel"] == 1
    assert launches == [(1, True), (2, False)]


def test_task_controls_pause_at_a_step_and_delete_finished_history(tmp_path, monkeypatch) -> None:
    first_step_started = Event()
    allow_boundary = Event()
    second_step_started = Event()

    async def execute_step(self, node):
        if node.slug == "first":
            first_step_started.set()
            while not allow_boundary.is_set():
                await asyncio.sleep(.01)
        else:
            second_step_started.set()
            await asyncio.Event().wait()

    async def run(self, workflow, *, inputs, session):
        for slug in ("first", "second"):
            await self._exec_node_with_policy(SimpleNamespace(slug=slug, type="flow.wait"))

    monkeypatch.setattr(ActuatorRunner, "_exec_node_with_policy", execute_step)
    monkeypatch.setattr(ActuatorRunner, "run", run)
    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        client.put("/desktop/tasks/settings", json={"maxParallel": 1}).raise_for_status()
        rule = client.get("/desktop/rules").json()["rules"][0]
        rule_url = f"/desktop/rules/{rule['id']}"

        def submit():
            response = client.post("/desktop/tasks/run", json={"ruleId": rule["id"]})
            response.raise_for_status()
            return f"/desktop/tasks/{response.json()['runId']}"

        running = submit()
        queued = submit()
        wait_until(first_step_started.is_set)
        assert client.post(f"{running}/pause").status_code == 200
        assert client.get(running).json()["status"] == "pausing"
        assert client.delete(running).status_code == 409
        assert client.delete(queued).status_code == 409
        allow_boundary.set()
        wait_until(lambda: client.get(running).json()["status"] == "paused")
        assert not second_step_started.is_set()
        assert client.get(queued).json()["status"] == "queued"
        assert client.get("/desktop/tasks").json()["stats"]["paused"] == 1

        assert client.post(f"{queued}/stop").json()["stopping"]
        assert client.delete(queued).status_code == 200
        assert client.get(queued).status_code == 404
        assert client.get(rule_url).json()["lastRunStatus"] == "paused"

        assert client.post(f"{running}/resume").status_code == 200
        wait_until(second_step_started.is_set)
        assert client.get(running).json()["status"] == "running"
        assert client.post(f"{running}/stop").json()["stopping"]
        wait_until(lambda: client.get(running).json()["status"] == "stopped")
        assert client.delete(running).status_code == 200
        assert client.get(rule_url).json()["lastRunStatus"] == "idle"
        assert client.get("/desktop/tasks").json()["total"] == 0


def test_tasks_validate_inputs_before_recording_and_samples_upgrade_selectively(tmp_path: Path) -> None:
    from copy import deepcopy

    store = DesktopStore(tmp_path)
    rule_id, _, example = _legacy_seed_workflows()[0]
    custom_id, _, custom = _legacy_seed_workflows()[1]
    custom = deepcopy(custom)
    custom["nodes"][1]["config"]["url"] = "https://local.invalid/saved-by-user"
    store.save_rule(example)
    store.save_rule(custom)
    database = sqlite3.connect(store.db_path)
    database.execute("PRAGMA user_version = 1")
    database.close()

    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        upgraded = client.get(f"/desktop/rules/{rule_id}").json()["workflow"]
        assert upgraded["nodes"][2]["config"]["locator"]["selector"] == "tr.athing"
        assert client.get(f"/desktop/rules/{custom_id}").json()["workflow"] == custom

        workflow = {**upgraded, "inputs": [{"name": "url", "type": "url", "required": True}]}
        assert client.post("/desktop/rules", json={"workflow": workflow}).status_code == 200
        missing = client.post("/desktop/tasks/run", json={"ruleId": rule_id})
        assert missing.status_code == 422 and "url" in missing.json()["detail"]
        assert client.get("/desktop/tasks").json()["total"] == 0
        assert client.post("/desktop/rules", json={"workflow": {"nodes": None}}).status_code == 422


def test_saved_minimal_workflow_has_layout_defaults_for_the_workbench(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path)
    minimal = {"id": "minimal", "nodes": [{"id": "start", "slug": "start", "type": "flow.start", "label": "开始"}]}
    app.state.desktop_store.save_rule(minimal)
    with TestClient(app) as client:
        legacy = client.get("/desktop/rules/minimal").json()["workflow"]
        assert legacy["nodes"][0]["position"] == {"x": 0.0, "y": 0.0}
        saved = client.post("/desktop/rules", json={"workflow": {**minimal, "id": "new-minimal"}}).json()["workflow"]
        assert saved["version"] == "1.0" and saved["edges"] == []
        assert saved["nodes"][0]["position"] == {"x": 0.0, "y": 0.0}


def test_configuration_changes_preserve_agent_session(tmp_path, monkeypatch) -> None:
    edge = tmp_path / "msedge.exe"
    edge.touch()
    monkeypatch.setattr(runtime_providers, "_candidate_paths", {"local-edge": [edge], "local-chrome": [], "cloakbrowser": []}.__getitem__)
    app = create_desktop_app(data_dir=tmp_path / "data")
    hub = app.state.hub
    close = AsyncMock()

    class Session:
        session_id = "active-preview"
        generation = "generation"

    session = Session()
    session.close = close
    with TestClient(app) as client:
        hub.sessions[session.session_id] = session
        hub.activity[session.session_id] = SessionActivity(pending=1, leases={"agent": float("inf")})
        saved = client.put("/desktop/runtimes/rt_local_edge", json={
            "connectionMode": "local-cdp",
        })
        assert saved.status_code == 200 and saved.json()["probe"] == {}
        assert saved.json()["connectionMode"] == "local-cdp"
        assert client.post("/desktop/runtimes/rt_local_edge/default").status_code == 200
        assert hub.sessions[session.session_id] is session
        assert close.await_count == 0
    assert close.await_count == 1


def test_editor_run_reuses_the_session_only_while_runtime_is_current(tmp_path, monkeypatch) -> None:
    seen = []

    async def run(self, workflow, *, inputs, session):
        seen.append((session.provider.channel, session.headless, session.provider.headless))
        return WorkflowRunResult(runId="fixture", workflowId=workflow.id, status="completed", durationMs=1)

    monkeypatch.setattr(ActuatorRunner, "run", run)
    app = create_desktop_app(data_dir=tmp_path)
    hub = app.state.hub
    initial_channel = {
        "rt_cloakbrowser": None,
        "rt_local_chrome": "chrome",
        "rt_local_edge": "msedge",
    }[app.state.desktop_store.get_runtime()["id"]]
    with TestClient(app) as client:
        rule = client.get("/desktop/rules").json()["rules"][0]
        payload = {"workflow": rule["workflow"], "sessionId": "editor-fixture", "captureStepInputs": True}

        def editor_run():
            response = client.post("/api/actuator/runs/stream", json=payload)
            assert '"status": "completed"' in response.text, response.text

        editor_run()
        previous = hub.sessions["editor-fixture"]
        editor_run()
        assert hub.sessions["editor-fixture"] is previous
        assert seen[-1] == (initial_channel, True, True)

        client.put("/desktop/runtimes/rt_local_edge", json={"headless": False, "connectionMode": "launch"}).raise_for_status()
        client.post("/desktop/runtimes/rt_local_edge/default").raise_for_status()
        assert hub.sessions["editor-fixture"] is previous
        # Non-editor callers can finish using their existing browser session.
        assert client.post("/api/actuator/runs", json=payload).json()["status"] == "completed"
        assert seen[-1][0] == initial_channel

        editor_run()
        current = hub.sessions["editor-fixture"]
        assert current is not previous and current.execution_lock is previous.execution_lock
        assert seen[-1] == ("msedge", False, False)
        current.provider._context_closed = True
        editor_run()
        assert hub.sessions["editor-fixture"] is not current
        assert seen[-1] == ("msedge", False, False)


def test_sidecar_reports_an_available_port_when_the_preferred_port_is_busy(tmp_path: Path) -> None:
    status_path = tmp_path / "owned-sidecar.txt"
    with socket.create_server(("127.0.0.1", 0)) as occupied:
        preferred = occupied.getsockname()[1]
        with bind_sidecar_socket("127.0.0.1", preferred) as listener:
            actual = listener.getsockname()[1]
            assert actual > 0 and actual != preferred
            write_sidecar_status(str(status_path), "starting", actual)
            assert read_sidecar_port(status_path) is None
            write_sidecar_status(str(status_path), "listening", actual)
            assert read_sidecar_port(status_path) == actual


@pytest.mark.skipif(sys.platform != "win32", reason="Windows job objects")
@pytest.mark.parametrize("owner_exits", [False, True])
def test_windows_sidecar_cleanup_stops_only_its_process_tree(tmp_path: Path, owner_exits: bool) -> None:
    token = uuid4().hex
    marker = tmp_path / "descendant-pid.txt"
    api = windows_sidecars._kernel()
    script = """
import subprocess, sys, time
from pathlib import Path
from backend.windows_sidecars import contain_sidecar
contain_sidecar(sys.argv[1], 'actuator')
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(25)'])
Path(sys.argv[2]).write_text(str(child.pid), encoding='ascii')
time.sleep(25)
"""
    unrelated = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(25)"])
    owner = subprocess.Popen([sys.executable, "-B", "-c", "import time; time.sleep(25)"])
    parent = subprocess.Popen([sys.executable, "-B", "-c", script, token, str(marker)], cwd=DESKTOP_ROOT,
                              env={**os.environ, "DSCRAWLER_DESKTOP_OWNER_PID": str(owner.pid)})
    child_handle = None
    try:
        wait_until(lambda: marker.is_file() and marker.stat().st_size > 0)
        child_pid = int(marker.read_text(encoding="ascii"))
        child_handle = api.OpenProcess(0x100001, False, child_pid)
        assert child_handle and api.WaitForSingleObject(child_handle, 0) == 258
        if owner_exits:
            owner.terminate()
        else:
            windows_sidecars.terminate_sidecars(token)
        assert parent.wait(timeout=3) == (1 if owner_exits else 0)
        assert api.WaitForSingleObject(child_handle, 3000) == 0
        assert unrelated.poll() is None
    finally:
        if child_handle:
            api.CloseHandle(child_handle)
        for process in (parent, unrelated, owner):
            if process.poll() is None:
                process.terminate()
            process.wait(timeout=3)


def test_tcp_listener_is_not_a_connected_chromium() -> None:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        report = asyncio.run(probe_browser_profile({
            "kind": "cdp",
            "connectionMode": "connect",
            "cdpEndpoint": f"ws://127.0.0.1:{listener.getsockname()[1]}/not-cdp",
        }, live_launch=True))
    assert report["mode"] == "connect" and report["status"] == "error"
    assert "webdriver" not in report


def test_existing_runtime_data_migration(tmp_path) -> None:
    old = DesktopStore(tmp_path)
    with sqlite3.connect(old.db_path) as database:
        database.execute("ALTER TABLE runtime_profiles DROP COLUMN connection_mode")
        database.execute("UPDATE runtime_profiles SET last_probe_json = ? WHERE id = 'rt_local_chrome'", (
            '{"status":"online","webdriver":false}',
        ))
        database.execute("UPDATE runtime_profiles SET cdp_endpoint = ? WHERE id = 'rt_local_edge'", (
            "ws://127.0.0.1:9991/configured",
        ))
    database.close()
    new = DesktopStore(tmp_path)
    assert [r["id"] for r in new.list_runtimes()] == ["rt_local_edge", "rt_local_chrome", "rt_cloakbrowser", "rt_extension_bridge"]
    assert new.get_runtime("rt_local_chrome")["connectionMode"] == "launch"
    assert new.get_runtime("rt_local_chrome")["probe"] == {}
    assert new.get_runtime("rt_local_edge")["connectionMode"] == "local-cdp"
    assert new.get_runtime("rt_local_edge")["cdpEndpoint"] == "ws://127.0.0.1:9991/configured"


def test_desktop_agent_cannot_override_actuator_or_use_local_fallback(monkeypatch) -> None:
    agent = agent_server.core_agent
    server = agent_server.core_server
    for module, names in ((agent, ("ActuatorToolkit",)), (server, ("GeeFoxRuleAgent", "get_llm_settings", "update_llm_settings"))):
        for name in names:
            monkeypatch.setattr(module, name, getattr(module, name))
    monkeypatch.setattr(agent_server, "get_llm_settings", lambda: agent_server.LLMSettings(actuatorUrl="http://127.0.0.1:8765"))
    monkeypatch.setattr(agent.GeeFoxRuleAgent, "stream_session", lambda self, **kwargs: kwargs)
    monkeypatch.setattr(agent_server.ActuatorToolkit, "_use_remote_actuator", AsyncMock(return_value=False))
    url = "http://127.0.0.1:18785"
    app = agent_server.create_desktop_agent(url)
    assert TestClient(app).get("/config").json()["actuatorUrl"] == url
    result = server.GeeFoxRuleAgent().stream_session(llm_override={"actuatorUrl": "http://127.0.0.1:8765"})
    assert result["llm_override"]["actuatorUrl"] == url
    with pytest.raises(RuntimeError, match="Desktop"):
        asyncio.run(agent_server.DesktopActuatorToolkit(graph_builder=agent.CanvasGraphBuilder())._use_remote_actuator())


def test_desktop_agent_settings_are_saved_and_failed_writes_are_reported(tmp_path, monkeypatch) -> None:
    agent = agent_server.core_agent
    server = agent_server.core_server
    for module, names in ((agent, ("ActuatorToolkit",)), (server, ("GeeFoxRuleAgent", "get_llm_settings", "update_llm_settings"))):
        for name in names:
            monkeypatch.setattr(module, name, getattr(module, name))
    path = tmp_path / "agent-settings.json"
    monkeypatch.setattr(agent_server.core_config, "_SETTINGS_FILE", path)
    monkeypatch.setattr(agent_server.core_config, "_CURRENT_SETTINGS", None)
    key = "test-model-key-for-local-fixture"
    client = TestClient(agent_server.create_desktop_agent("http://127.0.0.1:19876"))
    response = client.put("/config", json={
        "baseUrl": "http://127.0.0.1:12345/v1", "model": "fixture-model", "apiKey": key, "temperature": 0.5,
    })
    assert response.status_code == 200
    assert response.json()["hasApiKey"] is True
    assert response.json()["apiKeyMasked"] == key[:6] + "*" * (len(key) - 12) + key[-6:]
    assert key not in response.text
    assert json.loads(path.read_text(encoding="utf-8"))["apiKey"] == key
    assert client.put("/config", json={"model": "renamed-model", "apiKey": ""}).status_code == 200
    assert json.loads(path.read_text(encoding="utf-8"))["apiKey"] == key
    monkeypatch.setattr(agent_server.core_config, "_SETTINGS_FILE", tmp_path / "missing" / "agent.json")
    assert client.put("/config", json={"model": "unsaved-model"}).status_code == 500
    assert client.get("/config").json()["model"] == "renamed-model"


def test_desktop_agent_lists_and_tests_models_with_draft_settings(monkeypatch) -> None:
    import httpx

    agent = agent_server.core_agent
    server = agent_server.core_server
    for module, names in ((agent, ("ActuatorToolkit",)), (server, ("GeeFoxRuleAgent", "get_llm_settings", "update_llm_settings"))):
        for name in names:
            monkeypatch.setattr(module, name, getattr(module, name))
    monkeypatch.setattr(agent_server, "get_llm_settings", lambda: agent_server.LLMSettings(
        baseUrl="http://provider.example/v1", apiKey="local-fixture-credential",
    ))
    calls = []

    def provider(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer local-fixture-credential"
        calls.append(request.url.path)
        if request.url.path == "/v1/models":
            return httpx.Response(200, json={"object": "list", "data": [
                {"id": "example-model", "object": "model", "created": 0, "owned_by": "fixture"},
            ]})
        payload = json.loads(request.content)
        assert payload["model"] == "example-model"
        msg0 = payload["messages"][0]
        if msg0 == {"role": "user", "content": "hi"}:
            reply_content = "Hello"
        else:
            assert isinstance(msg0["content"], list)
            assert any(block.get("type") == "image_url" for block in msg0["content"])
            reply_content = "red"
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text=
            'data: {"id":"fixture","object":"chat.completion.chunk","created":0,"model":"example-model",'
            f'"choices":[{{"index":0,"delta":{{"content":"{reply_content}"}},"finish_reason":null}}]}}\n\ndata: [DONE]\n\n')

    openai_client = agent_server.AsyncOpenAI

    def make_client(**kwargs):
        return openai_client(**{**kwargs, "http_client": httpx.AsyncClient(transport=httpx.MockTransport(provider))})

    monkeypatch.setattr(agent_server, "AsyncOpenAI", make_client)
    test = TestClient(agent_server.create_desktop_agent("http://127.0.0.1:19876"))
    assert test.post("/config/models", json={"baseUrl": "http://other.example/v1"}).status_code == 422
    assert not calls
    config = {"baseUrl": "http://provider.example/v1"}
    assert test.post("/config/models", json=config).json() == {"models": ["example-model"]}
    response = test.post("/config/test", json={**config, "model": "example-model", "temperature": 0.4})
    assert response.status_code == 200
    body = response.json()
    assert body["firstTokenMs"] >= 0
    assert body["supportsVision"] is True
    assert body["visionProbeStatus"] == "supported"
    assert body["persisted"] is False
    assert calls == ["/v1/models", "/v1/chat/completions", "/v1/chat/completions"]


def test_desktop_agent_vision_probe_variants_and_persistence(tmp_path: Path, monkeypatch) -> None:
    import httpx

    agent = agent_server.core_agent
    server = agent_server.core_server
    for module, names in ((agent, ("ActuatorToolkit",)), (server, ("GeeFoxRuleAgent", "get_llm_settings", "update_llm_settings"))):
        for name in names:
            monkeypatch.setattr(module, name, getattr(module, name))
    settings_path = tmp_path / "agent-settings.json"
    monkeypatch.setattr(agent_server.core_config, "_SETTINGS_FILE", settings_path)
    monkeypatch.setattr(agent_server.core_config, "_CURRENT_SETTINGS", None)

    probe_mode = {"mode": "http_400"}

    def provider(request: httpx.Request) -> httpx.Response:
        payload = json.loads(request.content)
        msg0 = payload["messages"][0]
        if msg0 == {"role": "user", "content": "hi"}:
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text=
                'data: {"id":"f1","object":"chat.completion.chunk","created":0,"model":"text-only",'
                '"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: [DONE]\n\n')
        assert any(block.get("type") == "image_url" for block in msg0["content"])
        if probe_mode["mode"] == "http_400":
            return httpx.Response(400, json={"error": {"message": "image_url is not supported by this model"}})
        if probe_mode["mode"] == "refusal":
            return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text=
                'data: {"id":"f2","object":"chat.completion.chunk","created":0,"model":"text-only",'
                '"choices":[{"index":0,"delta":{"content":"抱歉，我是纯文本模型，无法查看图片。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n')
        if probe_mode["mode"] == "rate_limit":
            return httpx.Response(429, json={"error": {"message": "Too Many Requests"}})
        return httpx.Response(200, headers={"Content-Type": "text/event-stream"}, text=
            'data: {"id":"f3","object":"chat.completion.chunk","created":0,"model":"vision-model",'
            '"choices":[{"index":0,"delta":{"content":"Red"},"finish_reason":null}]}\n\ndata: [DONE]\n\n')

    openai_client = agent_server.AsyncOpenAI
    monkeypatch.setattr(
        agent_server,
        "AsyncOpenAI",
        lambda **kwargs: openai_client(**{**kwargs, "http_client": httpx.AsyncClient(transport=httpx.MockTransport(provider))}),
    )

    test = TestClient(agent_server.create_desktop_agent("http://127.0.0.1:19876"))
    test.put("/config", json={
        "baseUrl": "http://provider.example/v1",
        "model": "deepseek-chat",
        "apiKey": "sk-local-test-1234",
        "temperature": 0.2,
    }).raise_for_status()

    # Case 1: Saved model fails vision probe with HTTP 400 -> auto-persisted as supportsVision=False
    r_400 = test.post("/config/test", json={
        "baseUrl": "http://provider.example/v1",
        "model": "deepseek-chat",
        "temperature": 0.2,
    })
    assert r_400.status_code == 200
    d_400 = r_400.json()
    assert d_400["supportsVision"] is False
    assert d_400["visionProbeStatus"] == "unsupported"
    assert d_400["persisted"] is True
    assert test.get("/config").json()["supportsVision"] is False

    # Case 2: Text refusal returns supportsVision=False on draft model
    probe_mode["mode"] = "refusal"
    r_ref = test.post("/config/test", json={
        "baseUrl": "http://provider.example/v1",
        "model": "other-text-model",
        "temperature": 0.2,
    })
    assert r_ref.status_code == 200
    assert r_ref.json()["supportsVision"] is False
    assert r_ref.json()["visionProbeStatus"] == "unsupported"
    assert r_ref.json()["persisted"] is False

    # Case 3: Transient 429 returns unknown and does NOT overwrite saved supportsVision=False
    probe_mode["mode"] = "rate_limit"
    r_429 = test.post("/config/test", json={
        "baseUrl": "http://provider.example/v1",
        "model": "deepseek-chat",
        "temperature": 0.2,
    })
    assert r_429.status_code == 200
    assert r_429.json()["supportsVision"] is None
    assert r_429.json()["visionProbeStatus"] == "unknown"
    assert r_429.json()["persisted"] is False
    assert test.get("/config").json()["supportsVision"] is False

    # Case 4: Switching model via PUT /config resets stale supportsVision back to None
    upd = test.put("/config", json={"model": "gpt-4o"})
    assert upd.status_code == 200
    assert upd.json()["supportsVision"] is None

    # Case 5: Supported model updates saved supportsVision to True
    probe_mode["mode"] = "supported"
    r_ok = test.post("/config/test", json={
        "baseUrl": "http://provider.example/v1",
        "model": "gpt-4o",
        "temperature": 0.2,
    })
    assert r_ok.status_code == 200
    assert r_ok.json()["supportsVision"] is True
    assert r_ok.json()["persisted"] is True
    assert test.get("/config").json()["supportsVision"] is True


def test_initial_default_runtime_priority(tmp_path: Path, monkeypatch) -> None:
    cloak = tmp_path / "cloak" / "chrome.exe"
    chrome = tmp_path / "chrome" / "chrome.exe"
    edge = tmp_path / "edge" / "msedge.exe"
    for p in (cloak, chrome, edge):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.touch()

    cases = [
        ("all", {"cloakbrowser": [cloak], "local-chrome": [chrome], "local-edge": [edge]}, "rt_cloakbrowser"),
        ("chrome_edge", {"cloakbrowser": [], "local-chrome": [chrome], "local-edge": [edge]}, "rt_local_chrome"),
        ("edge_only", {"cloakbrowser": [], "local-chrome": [], "local-edge": [edge]}, "rt_local_edge"),
        ("none", {"cloakbrowser": [], "local-chrome": [], "local-edge": []}, "rt_local_edge"),
    ]
    for name, table, expected in cases:
        monkeypatch.setattr(runtime_providers, "_candidate_paths", table.__getitem__)
        store = DesktopStore(tmp_path / f"db_{name}")
        assert store.get_runtime()["id"] == expected

    # Verify cloakbrowser subdirectories skip staging dirs and prefer newer versions
    monkeypatch.undo()
    cache = tmp_path / "cloak_cache"
    # Mirror the extracted CloakBrowser binary name for this platform (chrome.exe / chrome / Chromium.app).
    if sys.platform == "darwin":
        exe_rel = Path("Chromium.app/Contents/MacOS/Chromium")
    else:
        exe_rel = Path("chrome.exe" if sys.platform == "win32" else "chrome")
    (cache / "chromium-146.0.7680.177.5").mkdir(parents=True)
    older = cache / "chromium-146.0.7680.177.5" / exe_rel
    older.parent.mkdir(parents=True)
    older.touch()
    (cache / "chromium-146.0.7680.177.10").mkdir(parents=True)
    newer = cache / "chromium-146.0.7680.177.10" / exe_rel
    newer.parent.mkdir(parents=True)
    newer.touch()
    partial = cache / "chromium-999.0.0.0.partial-abc"
    partial.mkdir(parents=True)
    part_exe = partial / exe_rel
    part_exe.parent.mkdir(parents=True)
    part_exe.touch()
    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache))
    detected = runtime_providers.detect_executable_path("cloakbrowser")
    assert detected == str(newer)


def test_cloakbrowser_installer_flow(tmp_path: Path, monkeypatch) -> None:
    import hashlib
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import io
    import tarfile
    from threading import Thread
    import zipfile

    _, archive_name, rel_binary = cloakbrowser_installer.get_platform_spec()
    payload_buf = io.BytesIO()
    raw_payload = os.urandom(128 * 1024)
    if archive_name.endswith(".zip"):
        with zipfile.ZipFile(payload_buf, "w", compression=zipfile.ZIP_STORED) as zf:
            zf.writestr(f"cloakbrowser-dist/{rel_binary}", raw_payload)
    else:
        with tarfile.open(fileobj=payload_buf, mode="w:gz") as tf:
            info = tarfile.TarInfo(f"cloakbrowser-dist/{rel_binary}")
            info.size = len(raw_payload)
            tf.addfile(info, io.BytesIO(raw_payload))
    archive_bytes = payload_buf.getvalue()
    valid_sha = hashlib.sha256(archive_bytes).hexdigest()
    slow_gate = Event()
    mode = {"sums": "valid", "slow": False}

    class MockReleaseHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            host = f"http://127.0.0.1:{self.server.server_port}"
            if self.path == "/releases":
                body = json.dumps([{
                    "tag_name": "chromium-v146.0.7680.177.5",
                    "draft": False,
                    "assets": [
                        {"name": archive_name, "browser_download_url": f"{host}/{archive_name}"},
                        {"name": "SHA256SUMS", "browser_download_url": f"{host}/SHA256SUMS"},
                    ],
                }]).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == "/SHA256SUMS":
                digest = valid_sha if mode["sums"] == "valid" else ("0" * 64)
                body = f"version=146.0.7680.177.5\n{digest}  {archive_name}\n".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if self.path == f"/{archive_name}":
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(archive_bytes)))
                self.end_headers()
                if mode["slow"]:
                    half = max(1, len(archive_bytes) // 2)
                    self.wfile.write(archive_bytes[:half])
                    self.wfile.flush()
                    slow_gate.wait(timeout=3.0)
                    try:
                        self.wfile.write(archive_bytes[half:])
                        self.wfile.flush()
                    except OSError:
                        pass
                else:
                    self.wfile.write(archive_bytes)
                return
            self.send_response(404)
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), MockReleaseHandler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        cache_dir = tmp_path / "cloak_cache"
        monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache_dir))
        monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_RELEASES_API", f"http://127.0.0.1:{server.server_port}/releases")
        monkeypatch.delenv("DSCRAWLER_CLOAKBROWSER_PATH", raising=False)
        monkeypatch.delenv("CLOAKBROWSER_BINARY_PATH", raising=False)

        app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
        with TestClient(app) as client:
            assert client.post("/desktop/runtimes/rt_local_chrome/install").status_code == 400
            assert client.get("/desktop/runtimes/rt_cloakbrowser/install").json()["state"] == "idle"

            # 1) Bad checksum fails cleanly and keeps cache clean
            mode["sums"] = "bad"
            assert client.post("/desktop/runtimes/rt_cloakbrowser/install").status_code == 200
            wait_until(lambda: client.get("/desktop/runtimes/rt_cloakbrowser/install").json()["state"] != "running", timeout=10)
            failed = client.get("/desktop/runtimes/rt_cloakbrowser/install").json()
            assert failed["state"] == "error"
            assert "校验失败" in (failed["error"] or "")
            assert not (cache_dir / "chromium-146.0.7680.177.5" / rel_binary).exists()

            # 2) Cancellation cleans up staging/temp files
            mode["sums"] = "valid"
            mode["slow"] = True
            slow_gate.clear()
            assert client.post("/desktop/runtimes/rt_cloakbrowser/install").status_code == 200
            wait_until(lambda: client.get("/desktop/runtimes/rt_cloakbrowser/install").json()["downloadedBytes"] > 0, timeout=5)
            assert client.delete("/desktop/runtimes/rt_cloakbrowser/install").status_code == 200
            slow_gate.set()
            wait_until(lambda: client.get("/desktop/runtimes/rt_cloakbrowser/install").json()["state"] != "running", timeout=5)
            cancelled = client.get("/desktop/runtimes/rt_cloakbrowser/install").json()
            assert cancelled["state"] == "cancelled"
            assert not any(p.name.startswith("cloakbrowser-") for p in cache_dir.glob("*"))

            # 3) Full successful download -> SHA-256 verify -> extract -> bootstrap installed=True
            mode["slow"] = False
            assert client.post("/desktop/runtimes/rt_cloakbrowser/install").status_code == 200
            wait_until(lambda: client.get("/desktop/runtimes/rt_cloakbrowser/install").json()["state"] != "running", timeout=10)
            done = client.get("/desktop/runtimes/rt_cloakbrowser/install").json()
            assert done["state"] == "completed"
            assert done["progress"] == 100
            expected_bin = cache_dir / "chromium-146.0.7680.177.5" / rel_binary
            assert expected_bin.is_file()
            assert done["executablePath"] == str(expected_bin)

            runtimes = client.get("/desktop/bootstrap").json()["runtimes"]
            cloak_rt = next(r for r in runtimes if r["id"] == "rt_cloakbrowser")
            assert cloak_rt["installation"]["installed"] is True
            assert cloak_rt["installation"]["executablePath"] == str(expected_bin)
    finally:
        slow_gate.set()
        server.shutdown()
        server.server_close()


def test_runtime_default_headless_and_unchanged_save_preserves_probe(tmp_path: Path, monkeypatch) -> None:
    chrome = tmp_path / "chrome.exe"
    chrome.touch()
    missing_edge = tmp_path / "missing" / "msedge.exe"
    paths = {"local-chrome": [chrome], "local-edge": [missing_edge], "cloakbrowser": []}
    monkeypatch.setattr(runtime_providers, "_candidate_paths", paths.__getitem__)

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    store = app.state.desktop_store
    with TestClient(app) as client:
        boot = client.get("/desktop/bootstrap").json()
        assert all(rt["headless"] is True for rt in boot["runtimes"] if rt["kind"] != "extension-bridge")
        assert next(rt for rt in boot["runtimes"] if rt["kind"] == "extension-bridge")["headless"] is False

        probe_payload = {
            "status": "online",
            "mode": "launch",
            "checkedAt": "2026-11-27T07:00:00+00:00",
            "kernelVersion": "Chrome 135.0.0.0",
        }
        with sqlite3.connect(store.db_path) as conn:
            conn.execute(
                "UPDATE runtime_profiles SET last_probe_json = ? WHERE id = 'rt_local_chrome'",
                (json.dumps(probe_payload),),
            )
            conn.execute(
                "UPDATE runtime_profiles SET executable_path = ? WHERE id = 'rt_local_edge'",
                (str(missing_edge),),
            )

        # Unchanged empty save and identical-value save must preserve probe report
        empty_save = client.put("/desktop/runtimes/rt_local_chrome", json={})
        assert empty_save.status_code == 200
        assert empty_save.json()["probe"] == probe_payload

        rt = empty_save.json()
        same_save = client.put("/desktop/runtimes/rt_local_chrome", json={
            "executablePath": rt["executablePath"],
            "connectionMode": rt["connectionMode"],
            "cdpEndpoint": rt["cdpEndpoint"],
            "userDataDir": rt["userDataDir"],
            "tabIsolation": rt["tabIsolation"],
            "headless": rt["headless"],
            "proxyUrl": rt["proxyUrl"],
        })
        assert same_save.status_code == 200
        assert same_save.json()["probe"] == probe_payload

        # Changing a field resets probe report
        changed_save = client.put("/desktop/runtimes/rt_local_chrome", json={"headless": False})
        assert changed_save.status_code == 200
        assert changed_save.json()["headless"] is False
        assert changed_save.json()["probe"] == {}

        # Uninstalled Edge with stale saved executable path reports uninstalled + configuredPathMissing
        refreshed = client.get("/desktop/bootstrap").json()["runtimes"]
        edge_rt = next(item for item in refreshed if item["id"] == "rt_local_edge")
        assert edge_rt["installation"]["installed"] is False
        assert edge_rt["installation"]["configuredPathMissing"] is True

        # CloakBrowser always enforces launch connection mode (both via API save and legacy DB normalization)
        cloak_exe = tmp_path / "cloak.exe"
        cloak_exe.touch()
        cloak_put = client.put(
            "/desktop/runtimes/rt_cloakbrowser",
            json={"connectionMode": "connect", "executablePath": str(cloak_exe)},
        )
        assert cloak_put.status_code == 200
        assert cloak_put.json()["connectionMode"] == "launch"

    with sqlite3.connect(store.db_path) as conn:
        conn.execute("UPDATE runtime_profiles SET connection_mode = 'connect', tag = '系统自带' WHERE id = 'rt_cloakbrowser'")
    reopened = DesktopStore(tmp_path / "data")
    cloak_after = reopened.get_runtime("rt_cloakbrowser")
    assert cloak_after["connectionMode"] == "launch"
    assert cloak_after["tag"] == "指纹浏览器"


def test_cloakbrowser_macos_linux_resolution_and_safe_tar_symlinks(tmp_path: Path, monkeypatch) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import io
    import tarfile
    from threading import Thread

    installer = cloakbrowser_installer.CloakBrowserInstaller()

    good_tar = tmp_path / "good-darwin.tar.gz"
    with tarfile.open(good_tar, "w:gz") as tf:
        d = tarfile.TarInfo("cloakbrowser-darwin-arm64/Chromium.app/Contents/Frameworks/Versions/145")
        d.type = tarfile.DIRTYPE
        d.mode = 0o755
        tf.addfile(d)

        core_bytes = b"core-framework"
        cf = tarfile.TarInfo("cloakbrowser-darwin-arm64/Chromium.app/Contents/Frameworks/Versions/145/Core")
        cf.size = len(core_bytes)
        tf.addfile(cf, io.BytesIO(core_bytes))

        bin_bytes = b"chromium-macho"
        bf = tarfile.TarInfo("cloakbrowser-darwin-arm64/Chromium.app/Contents/MacOS/Chromium")
        bf.size = len(bin_bytes)
        bf.mode = 0o755
        tf.addfile(bf, io.BytesIO(bin_bytes))

        sym = tarfile.TarInfo("cloakbrowser-darwin-arm64/Chromium.app/Contents/Frameworks/Versions/Current")
        sym.type = tarfile.SYMTYPE
        sym.linkname = "145"
        tf.addfile(sym)

    staging = tmp_path / "staging"
    staging.mkdir()
    installer._extract_tar(good_tar, staging, Event())
    cloakbrowser_installer._flatten_single_subdir(staging)
    assert (staging / "Chromium.app/Contents/MacOS/Chromium").is_file()
    current_link = staging / "Chromium.app/Contents/Frameworks/Versions/Current"
    assert current_link.is_symlink()
    assert (current_link / "Core").read_bytes() == b"core-framework"

    bad_tar = tmp_path / "bad-escape.tar.gz"
    with tarfile.open(bad_tar, "w:gz") as tf:
        bad_sym = tarfile.TarInfo("cloakbrowser-darwin-arm64/escape")
        bad_sym.type = tarfile.SYMTYPE
        bad_sym.linkname = "../../../outside"
        tf.addfile(bad_sym)

    bad_staging = tmp_path / "bad_staging"
    bad_staging.mkdir()
    with pytest.raises(RuntimeError, match="越界链接"):
        installer._extract_tar(bad_tar, bad_staging, Event())

    releases_payload = [
        {"tag_name": f"chromium-v150.0.0.{i}-pro", "draft": False, "assets": [{"name": "SHA256SUMS", "browser_download_url": "https://example/sums"}]}
        for i in range(35)
    ] + [
        {
            "tag_name": "chromium-v146.0.7680.177.5",
            "draft": False,
            "assets": [
                {"name": "cloakbrowser-linux-x64.tar.gz", "browser_download_url": "https://dl.example/linux-x64.tar.gz"},
                {"name": "cloakbrowser-linux-arm64.tar.gz", "browser_download_url": "https://dl.example/linux-arm64.tar.gz"},
            ],
        },
        {
            "tag_name": "chromium-v145.0.7632.109.2",
            "draft": False,
            "assets": [
                {"name": "cloakbrowser-darwin-arm64.tar.gz", "browser_download_url": "https://dl.example/darwin-arm64.tar.gz"},
                {"name": "cloakbrowser-darwin-x64.tar.gz", "browser_download_url": "https://dl.example/darwin-x64.tar.gz"},
            ],
        },
    ]

    class ReleasesHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            body = json.dumps(releases_payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), ReleasesHandler)
    Thread(target=srv.serve_forever, daemon=True).start()
    try:
        monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_RELEASES_API", f"http://127.0.0.1:{srv.server_port}/releases")
        ver_da, url_da, _ = cloakbrowser_installer._resolve_release("darwin-arm64", "cloakbrowser-darwin-arm64.tar.gz")
        ver_dx, url_dx, _ = cloakbrowser_installer._resolve_release("darwin-x64", "cloakbrowser-darwin-x64.tar.gz")
        ver_lx, url_lx, _ = cloakbrowser_installer._resolve_release("linux-x64", "cloakbrowser-linux-x64.tar.gz")
        ver_la, url_la, _ = cloakbrowser_installer._resolve_release("linux-arm64", "cloakbrowser-linux-arm64.tar.gz")
        assert (ver_da, url_da) == ("145.0.7632.109.2", "https://dl.example/darwin-arm64.tar.gz")
        assert (ver_dx, url_dx) == ("145.0.7632.109.2", "https://dl.example/darwin-x64.tar.gz")
        assert (ver_lx, url_lx) == ("146.0.7680.177.5", "https://dl.example/linux-x64.tar.gz")
        assert (ver_la, url_la) == ("146.0.7680.177.5", "https://dl.example/linux-arm64.tar.gz")
    finally:
        srv.shutdown()
        srv.server_close()


def test_local_cdp_windows_no_sandbox_and_direct_ws_endpoint(tmp_path: Path, monkeypatch) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    expected_ws = "ws://127.0.0.1:54321/devtools/browser/test-id"

    class VersionHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            assert self.path == "/json/version"
            body = json.dumps({"webSocketDebuggerUrl": expected_ws}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), VersionHandler)
    Thread(target=srv.serve_forever, daemon=True).start()
    captured: dict[str, object] = {}

    class FakeProc:
        pid = 43210
        returncode = None

        def terminate(self):
            self.returncode = 0

        def kill(self):
            self.returncode = -9

        async def wait(self):
            self.returncode = 0
            return 0

    class FakeSession:
        async def send(self, method: str):
            assert method == "SystemInfo.getProcessInfo"
            return {"processInfo": [{"type": "browser", "id": 43210}]}

        async def detach(self):
            return None

    class FakeBrowser:
        contexts = [object()]

        async def new_browser_cdp_session(self):
            return FakeSession()

    class FakeChromium:
        async def connect_over_cdp(self, endpoint: str, *, timeout: int):
            captured["endpoint"] = endpoint
            captured["timeout"] = timeout
            return FakeBrowser()

    async def fake_spawn(exe, *args, **kwargs):
        captured["exe"] = exe
        captured["args"] = list(args)
        return FakeProc()

    monkeypatch.setattr(runtime_providers.sys, "platform", "win32")
    monkeypatch.setattr(runtime_providers.subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(runtime_providers, "_available_local_port", lambda: srv.server_port)
    monkeypatch.setattr(runtime_providers.asyncio, "create_subprocess_exec", fake_spawn)

    fake_pw = SimpleNamespace(chromium=FakeChromium())
    try:
        browser, proc = asyncio.run(
            runtime_providers._open_local_cdp(
                fake_pw,
                tmp_path,
                {"executable_path": "chrome.exe", "headless": True},
                explicit_port=True,
            )
        )
        assert browser.contexts
        assert proc.pid == 43210
        assert captured["endpoint"] == expected_ws
        assert captured["timeout"] == 15000
        args = captured["args"]
        assert "--no-sandbox" in args
        assert "--no-first-run" in args
        assert "--no-default-browser-check" in args
        assert "--headless=new" in args
    finally:
        srv.shutdown()
        srv.server_close()


def test_desktop_node_manager_proxy_and_shared_execution(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    with TestClient(app) as client:
        pkg_res = client.get("/api/actuator/node-manager/packages")
        assert pkg_res.status_code == 200
        pkgs = {p["id"]: p for p in pkg_res.json()["packages"]}
        assert pkgs["builtin.core"]["enabled"] is True
        assert pkgs["builtin.cache"]["status"] == "needs_config"

        save_res = client.put(
            "/api/actuator/node-manager/configs/builtin.cache/profiles/prof_desk",
            json={
                "name": "桌面本地缓存",
                "isDefault": True,
                "enableAfterSave": True,
                "values": {"driver": "sqlite_local", "dbName": "desk_cache.db"},
            },
        )
        assert save_res.status_code == 200
        assert app.state.node_manager.node_availability("io.cache")["usable"] is True

        run_res = client.post(
            "/api/actuator/runs",
            json={
                "captureStepFrames": False,
                "workflow": {
                    "nodes": [
                        {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "none"}},
                        {"id": "c1", "slug": "c1", "label": "Cache", "type": "io.cache", "config": {
                            "operation": "set", "key": "desktop_proxy_key", "value": "ok",
                        }},
                    ],
                    "edges": [{"id": "e1", "source": "start", "target": "c1"}],
                },
            },
        )
        assert run_res.status_code == 200
        body = run_res.json()
        assert body["status"] == "completed", body.get("error")
        assert body["traces"][-1]["output"]["written"] is True


def test_desktop_task_human_checkpoint_live_state_and_preview_interaction(tmp_path: Path) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    class PageHandler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def do_GET(self):
            html = (
                "<!doctype html><html><body style='margin:0'>"
                "<button id='cp-btn' style='position:fixed;inset:0;width:100%;height:100%;font-size:28px' "
                "onclick=\"this.textContent='TASK_BACKEND_OPERATED'\">WAIT</button>"
                "</body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), PageHandler)
    Thread(target=srv.serve_forever, daemon=True).start()
    page_url = f"http://127.0.0.1:{srv.server_port}/"

    workflow = {
        "version": "1.0",
        "id": "rule_task_human_live",
        "name": "任务中心人工介入联调测试",
        "inputs": [],
        "stateSchema": [],
        "nodes": [
            {"id": "start", "slug": "start", "type": "flow.start", "label": "入口"},
            {"id": "nav", "slug": "nav", "type": "page.navigate", "label": "打开网页", "config": {
                "action": "goto", "url": page_url, "waitUntil": "domcontentloaded",
            }},
            {"id": "cp", "slug": "cp", "type": "control.human_checkpoint", "label": "人工点击操作", "config": {
                "title": "请点击按钮", "instructions": "请在实时浏览器中点击按钮", "openBrowserView": True, "timeoutSeconds": 60,
            }},
            {"id": "ext", "slug": "ext", "type": "extract.scalar", "label": "读取结果", "config": {
                "locator": {"strategy": "css", "selector": "#cp-btn"}, "source": "innerText",
            }},
            {"id": "emit", "slug": "emit", "type": "output.emit", "label": "输出结果", "config": {
                "datasetName": "items",
                "source": [{"result": {"$kind": "ref", "path": "ext"}}],
                "exportFormat": "none",
            }},
        ],
        "edges": [
            {"id": "e1", "source": "start", "target": "nav"},
            {"id": "e2", "source": "nav", "target": "cp"},
            {"id": "e3", "source": "cp", "target": "ext"},
            {"id": "e4", "source": "ext", "target": "emit"},
        ],
    }

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    try:
        with TestClient(app) as client:
            runtimes = client.get("/desktop/runtimes").json()["runtimes"]
            installed = {r["id"]: r for r in runtimes if (r.get("installation") or {}).get("installed")}
            runtime_id = (
                "rt_local_chrome" if "rt_local_chrome" in installed
                else "rt_local_edge" if "rt_local_edge" in installed
                else None
            )
            save_resp = client.post("/desktop/rules", json={"workflow": workflow})
            assert save_resp.status_code == 200, save_resp.text
            run_payload = {"ruleId": "rule_task_human_live", "headless": True}
            if runtime_id:
                run_payload["runtimeId"] = runtime_id
            run_resp = client.post("/desktop/tasks/run", json=run_payload)
            assert run_resp.status_code == 202, run_resp.text
            run_id = run_resp.json()["runId"]
            session_id = f"task_{run_id}"

            wait_until(
                lambda: len(client.get("/desktop/tasks").json().get("pendingCheckpoints") or []) == 1,
                timeout=25,
            )
            task_page = client.get("/desktop/tasks").json()
            assert task_page["stats"]["waitingHuman"] == 1
            pending = task_page["pendingCheckpoints"][0]
            assert pending["runId"] == run_id
            checkpoint_id = pending["checkpoint"]["checkpointId"]
            task_row = next(t for t in task_page["tasks"] if t["runId"] == run_id)
            assert task_row["sessionId"] == session_id
            assert task_row["activeCheckpoint"]["checkpointId"] == checkpoint_id

            boot = client.get("/desktop/bootstrap").json()
            assert len(boot["pendingCheckpoints"]) == 1 and boot["pendingCheckpoints"][0]["runId"] == run_id

            detail = client.get(f"/desktop/tasks/{run_id}").json()
            assert detail["sessionId"] == session_id
            assert detail["activeCheckpoint"]["checkpointId"] == checkpoint_id
            live_state = detail["liveState"]
            assert live_state["nodeStatuses"]["nav"] == "success"
            assert live_state["nodeStatuses"]["cp"] == "running"
            assert any(t["nodeId"] == "cp" and t["status"] == "running" for t in detail["traces"])

            shot = client.get(f"/api/actuator/sessions/{session_id}/screenshot").json()
            assert shot["pageVersion"]
            click_resp = client.post(
                f"/api/actuator/sessions/{session_id}/preview-action",
                json={"action": "click", "x": 300, "y": 240, "pageVersion": shot["pageVersion"], "captureScreenshot": True},
            )
            assert click_resp.status_code == 200, click_resp.text

            resolve_resp = client.post(
                f"/api/actuator/human-checkpoints/{checkpoint_id}/resolve",
                json={"action": "resume", "userInputs": {}},
            )
            assert resolve_resp.status_code == 200

            wait_until(lambda: client.get(f"/desktop/tasks/{run_id}").json()["status"] == "completed", timeout=15)
            final_detail = client.get(f"/desktop/tasks/{run_id}").json()
            assert final_detail["activeCheckpoint"] is None
            assert final_detail["liveState"] is None
            assert final_detail["datasets"]["items"] == [{"result": "TASK_BACKEND_OPERATED"}]
            assert client.get("/desktop/tasks").json()["stats"]["waitingHuman"] == 0
    finally:
        srv.shutdown()
        srv.server_close()


def test_agent_conversation_history_scoped_per_rule_and_deleted_with_rule(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    with TestClient(app) as client:
        template_wf = client.get("/desktop/rules").json()["rules"][0]["workflow"]
        for rid, name in (("rule_agent_a", "流程 A"), ("rule_agent_b", "流程 B")):
            resp = client.post("/desktop/rules", json={"workflow": {**template_wf, "id": rid, "name": name}})
            assert resp.status_code == 200, resp.text

        t1_msgs = [
            {"id": "u1", "role": "user", "parts": [{"type": "text", "content": "帮我抓取标题"}]},
            {"id": "a1", "role": "assistant", "parts": [{"type": "text", "content": "好的，已添加到流程 A"}]},
        ]
        t2_msgs = [
            {"id": "u2", "role": "user", "parts": [{"type": "text", "content": "补充翻页提取"}]},
            {"id": "a2", "role": "assistant", "parts": [{"type": "text", "content": "已增加下一页循环"}]},
        ]
        tb_msgs = [
            {"id": "ub", "role": "user", "parts": [{"type": "text", "content": "流程 B 的需求"}]},
            {"id": "ab", "role": "assistant", "parts": [{"type": "text", "content": "流程 B 已规划完成"}]},
        ]

        r1 = client.put(
            "/desktop/rules/rule_agent_a/agent-threads/thr_a1",
            json={"title": "对话 1", "messages": t1_msgs, "lastStatus": "done", "preview": "好的，已添加到流程 A"},
        )
        assert r1.status_code == 200, r1.text
        created_at_a1 = r1.json()["createdAt"]
        sleep(0.015)

        r2 = client.put(
            "/desktop/rules/rule_agent_a/agent-threads/thr_a2",
            json={"title": "对话 2", "messages": t2_msgs, "lastStatus": "done", "preview": "已增加下一页循环"},
        )
        assert r2.status_code == 200, r2.text

        rb = client.put(
            "/desktop/rules/rule_agent_b/agent-threads/thr_b1",
            json={"title": "流程 B 对话", "messages": tb_msgs, "lastStatus": "done", "preview": "流程 B 已规划完成"},
        )
        assert rb.status_code == 200, rb.text

        list_a = client.get("/api/actuator/desktop/rules/rule_agent_a/agent-threads").json()["threads"]
        assert [t["id"] for t in list_a] == ["thr_a2", "thr_a1"]
        assert all(t["ruleId"] == "rule_agent_a" for t in list_a)

        list_b = client.get("/desktop/rules/rule_agent_b/agent-threads").json()["threads"]
        assert [t["id"] for t in list_b] == ["thr_b1"]

        full_a1 = client.get("/desktop/rules/rule_agent_a/agent-threads/thr_a1").json()
        assert full_a1["messages"] == t1_msgs

        updated_msgs = [*t1_msgs, {"id": "u1b", "role": "user", "parts": [{"type": "text", "content": "继续对话 1"}]}]
        upd_a1 = client.put(
            "/desktop/rules/rule_agent_a/agent-threads/thr_a1",
            json={"title": "对话 1", "messages": updated_msgs, "lastStatus": "done", "preview": "继续对话 1"},
        ).json()
        assert upd_a1["createdAt"] == created_at_a1
        assert upd_a1["messageCount"] == 3
        assert client.get("/desktop/rules/rule_agent_a/agent-threads").json()["threads"][0]["id"] == "thr_a1"

        del_one = client.delete("/desktop/rules/rule_agent_a/agent-threads/thr_a1")
        assert del_one.status_code == 200
        assert client.get("/desktop/rules/rule_agent_a/agent-threads/thr_a1").status_code == 404
        assert [t["id"] for t in client.get("/desktop/rules/rule_agent_a/agent-threads").json()["threads"]] == ["thr_a2"]

        del_rule = client.delete("/desktop/rules/rule_agent_a")
        assert del_rule.status_code == 200
        assert client.get("/desktop/rules/rule_agent_a/agent-threads").json()["threads"] == []
        assert [t["id"] for t in client.get("/desktop/rules/rule_agent_b/agent-threads").json()["threads"]] == ["thr_b1"]


def test_task_step_screenshots_setting_default_toggle_and_execution(tmp_path: Path) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    class PageHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            return

        def do_GET(self):
            body = b"<html><body><h1>Step Shot Target</h1></body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = ThreadingHTTPServer(("127.0.0.1", 0), PageHandler)
    Thread(target=srv.serve_forever, daemon=True).start()
    target_url = f"http://127.0.0.1:{srv.server_port}/"

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    try:
        with TestClient(app) as client:
            boot = client.get("/desktop/bootstrap").json()
            assert boot["taskCaptureStepScreenshots"] is True
            assert client.get("/desktop/tasks").json()["captureStepScreenshots"] is True

            # Backward compatibility: updating maxParallel alone must keep captureStepScreenshots intact
            put_parallel = client.put("/desktop/tasks/settings", json={"maxParallel": 4})
            assert put_parallel.status_code == 200
            put_parallel_body = put_parallel.json()
            assert put_parallel_body["maxParallel"] == 4
            assert put_parallel_body["captureStepScreenshots"] is True
            assert "schedulerSettings" in put_parallel_body

            workflow = {
                "version": "1.0",
                "id": "rule_step_shots",
                "name": "步骤截图开关测试",
                "description": "测试开启和关闭执行时截图",
                "inputs": [],
                "stateSchema": [],
                "nodes": [
                    {
                        "id": "s_start",
                        "slug": "start",
                        "type": "flow.start",
                        "label": "流程入口",
                        "position": {"x": 50, "y": 100},
                        "config": {"viewportWidth": 1280, "viewportHeight": 800},
                    },
                    {
                        "id": "s_nav",
                        "slug": "nav",
                        "type": "page.navigate",
                        "label": "打开测试页",
                        "position": {"x": 320, "y": 100},
                        "config": {"action": "goto", "url": target_url, "waitUntil": "domcontentloaded"},
                    },
                ],
                "edges": [{"id": "e1", "source": "s_start", "target": "s_nav", "sourceHandle": "out", "targetHandle": "in"}],
            }
            saved_rule = client.post("/desktop/rules", json={"workflow": workflow})
            assert saved_rule.status_code == 200, saved_rule.text

            # Disable step screenshots and run a real task
            put_off = client.put("/desktop/tasks/settings", json={"captureStepScreenshots": False})
            assert put_off.status_code == 200
            put_off_body = put_off.json()
            assert put_off_body["maxParallel"] == 4
            assert put_off_body["captureStepScreenshots"] is False
            assert client.get("/desktop/bootstrap").json()["taskCaptureStepScreenshots"] is False

            run_off = client.post("/desktop/tasks/run", json={"ruleId": "rule_step_shots", "headless": True})
            assert run_off.status_code == 202, run_off.text
            run_id_off = run_off.json()["runId"]
            wait_until(lambda: client.get(f"/desktop/tasks/{run_id_off}").json()["status"] == "completed", timeout=20)
            detail_off = client.get(f"/desktop/tasks/{run_id_off}").json()
            nav_trace_off = next(t for t in detail_off["traces"] if t["nodeId"] == "s_nav")
            assert nav_trace_off["screenshotArtifact"] is None

            # Re-enable step screenshots and run again
            put_on = client.put("/desktop/tasks/settings", json={"captureStepScreenshots": True})
            assert put_on.status_code == 200
            assert put_on.json()["captureStepScreenshots"] is True

            run_on = client.post("/desktop/tasks/run", json={"ruleId": "rule_step_shots", "headless": True})
            assert run_on.status_code == 202, run_on.text
            run_id_on = run_on.json()["runId"]
            wait_until(lambda: client.get(f"/desktop/tasks/{run_id_on}").json()["status"] == "completed", timeout=20)
            detail_on = client.get(f"/desktop/tasks/{run_id_on}").json()
            nav_trace_on = next(t for t in detail_on["traces"] if t["nodeId"] == "s_nav")
            assert nav_trace_on["screenshotArtifact"] is not None
            assert nav_trace_on["screenshotArtifact"]["url"]
    finally:
        srv.shutdown()
        srv.server_close()


def test_scheduler_modes_preview_cron_vixie_and_subsecond_stability() -> None:
    from datetime import datetime, timezone
    from backend.scheduler import CronSchedule, compute_next_run, compute_preview_runs, describe_schedule

    now_utc = datetime(2026, 12, 1, 8, 0, 30, tzinfo=timezone.utc)

    # 1. Single-shot (`once`)
    once_preview = compute_preview_runs(
        "once", {"runAt": "2026-12-01T10:30:00Z"}, timezone_name="UTC", now=now_utc
    )
    assert once_preview["nextRuns"] == ["2026-12-01T10:30:00Z"]
    assert once_preview["summary"].startswith("单次")
    assert compute_next_run(
        "once", {"runAt": "2026-12-01T10:30:00Z"}, after=datetime(2026, 12, 1, 10, 30, 0, tzinfo=timezone.utc), timezone_name="UTC"
    ) is None

    # 2. Interval with sub-second anchor stability (never double-fire on same minute)
    anchor_dt = datetime(2026, 12, 1, 10, 0, 0, 800000, tzinfo=timezone.utc)
    fire_check_dt = datetime(2026, 12, 1, 10, 1, 0, 200000, tzinfo=timezone.utc)
    nxt_interval = compute_next_run(
        "interval", {"every": 1, "unit": "minutes", "jitterSec": 0}, after=fire_check_dt, timezone_name="UTC", anchor=anchor_dt
    )
    assert nxt_interval == datetime(2026, 12, 1, 10, 2, 0, tzinfo=timezone.utc)

    iv_preview = compute_preview_runs(
        "interval",
        {"every": 2, "unit": "hours", "startAt": "2026-12-01T09:00:00Z", "endAt": "2026-12-01T13:30:00Z"},
        timezone_name="UTC",
        count=5,
        now=now_utc,
    )
    assert iv_preview["nextRuns"] == [
        "2026-12-01T09:00:00Z",
        "2026-12-01T11:00:00Z",
        "2026-12-01T13:00:00Z",
    ]

    # 3. Date + Time Window Interval (`window_interval`)
    # 2026-12-01 is Tuesday; weekdays=[1,3,5] matches Mon/Wed/Fri -> starts Wed 2026-12-02
    win_preview = compute_preview_runs(
        "window_interval",
        {
            "startDate": "2026-12-01",
            "endDate": "2026-12-05",
            "weekdays": [1, 3, 5],
            "timeWindows": [
                {"start": "09:00", "end": "10:00"},
                {"start": "14:00", "end": "14:30"},
            ],
            "every": 30,
            "unit": "minutes",
        },
        timezone_name="UTC",
        count=5,
        now=now_utc,
    )
    assert win_preview["nextRuns"] == [
        "2026-12-02T09:00:00Z",
        "2026-12-02T09:30:00Z",
        "2026-12-02T10:00:00Z",
        "2026-12-02T14:00:00Z",
        "2026-12-02T14:30:00Z",
    ]
    assert "09:00–10:00 / 14:00–14:30" in win_preview["summary"]

    with pytest.raises(ValueError, match="结束时间必须晚于开始时间"):
        compute_preview_runs(
            "window_interval",
            {"every": 30, "unit": "minutes", "timeWindows": [{"start": "18:00", "end": "09:00"}]},
            timezone_name="UTC",
        )

    # 4. Cron parsing, Chinese summary & Vixie DOM/DOW OR semantics
    cron_preview = compute_preview_runs("cron", {"expression": "0 9 * * 1-5"}, timezone_name="UTC", count=5, now=now_utc)
    assert cron_preview["summary"] == "工作日 09:00"
    assert cron_preview["nextRuns"] == [
        "2026-12-01T09:00:00Z",  # Tue
        "2026-12-02T09:00:00Z",  # Wed
        "2026-12-03T09:00:00Z",  # Thu
        "2026-12-04T09:00:00Z",  # Fri
        "2026-12-07T09:00:00Z",  # Mon
    ]
    vixie = CronSchedule("0 12 15 * 1")  # 15th OR Monday
    from datetime import date
    assert vixie.matches_day(date(2026, 12, 7))   # Monday (not 15th)
    assert vixie.matches_day(date(2026, 12, 15))  # 15th (Tuesday)
    assert not vixie.matches_day(date(2026, 12, 16))
    assert describe_schedule("cron", {"expression": "*/15 * * * *"}) == "每 15 分钟"

    with pytest.raises(ValueError):
        CronSchedule("0 9 * *")
    with pytest.raises(ValueError, match="2 月 31 日"):
        CronSchedule("0 9 31 2 *")


def test_schedule_api_crud_overlap_skip_misfire_and_cascade(tmp_path: Path) -> None:
    from datetime import datetime, timedelta, timezone
    from backend.scheduler import _to_utc_iso

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        scheduler = app.state.desktop_scheduler

        boot = client.get("/desktop/bootstrap").json()
        assert boot["schedules"] == []
        assert boot["scheduleStats"]["total"] == 0

        template_wf = boot["rules"][0]["workflow"]
        simple_wf = {
            "version": "1.0",
            "id": "rule_sched_main",
            "name": "计划测试流程",
            "description": "",
            "inputs": [{"name": "tag", "type": "string", "required": True, "default": "daily"}],
            "stateSchema": [],
            "nodes": [
                {"id": "st", "slug": "start", "type": "flow.start", "label": "入口"},
                {
                    "id": "em",
                    "slug": "emit",
                    "type": "output.emit",
                    "label": "输出",
                    "config": {"datasetName": "rows", "source": [{"tag": "{{ $inputs.tag }}"}], "exportFormat": "none"},
                },
            ],
            "edges": [{"id": "e1", "source": "st", "target": "em", "sourceHandle": "out", "targetHandle": "in"}],
        }
        # Invalid Cron returns 422
        bad_prev = client.post("/desktop/schedules/preview", json={"mode": "cron", "config": {"expression": "* * *"}})
        assert bad_prev.status_code == 422

        # Create schedule with inline workflow auto-upsert (simulating direct Agent creation before debounce save)
        create_resp = client.post(
            "/desktop/schedules",
            json={
                "name": "每30分钟窗口抓数",
                "ruleId": "rule_sched_main",
                "workflow": simple_wf,
                "enabled": True,
                "mode": "window_interval",
                "config": {
                    "every": 30,
                    "unit": "minutes",
                    "weekdays": [1, 2, 3, 4, 5, 6, 7],
                    "timeWindows": [{"start": "00:00", "end": "23:59"}],
                    "jitterSec": 0,
                },
                "overlapPolicy": "skip",
                "inputs": {"tag": "auto"},
                "headless": True,
                "createdBy": "agent",
            },
        )
        assert create_resp.status_code == 201, create_resp.text
        sch = create_resp.json()
        sch_id = sch["id"]
        assert sch["overlapPolicy"] == "skip"
        assert sch["createdBy"] == "agent"
        assert len(sch["previewRuns"]) == 5

        rule_after = client.get("/desktop/rules/rule_sched_main").json()
        assert rule_after["activeScheduleCount"] == 1
        assert rule_after["totalScheduleCount"] == 1
        assert rule_after["nextScheduledRunAt"] == sch["nextRunAt"]

        # Disable & re-enable
        dis_resp = client.patch(f"/desktop/schedules/{sch_id}/enabled", json={"enabled": False})
        assert dis_resp.status_code == 200
        assert dis_resp.json()["enabled"] is False
        assert dis_resp.json()["status"] == "paused"
        assert dis_resp.json()["nextRunAt"] is None

        en_resp = client.patch(f"/desktop/schedules/{sch_id}/enabled", json={"enabled": True})
        assert en_resp.status_code == 200
        assert en_resp.json()["enabled"] is True
        assert en_resp.json()["nextRunAt"] is not None

        # Trigger immediately via run-now and verify Task Center metadata (`triggerSource == 'schedule'`)
        run_now_resp = client.post(f"/desktop/schedules/{sch_id}/run-now")
        assert run_now_resp.status_code == 202, run_now_resp.text
        triggered_task = run_now_resp.json()["task"]
        assert triggered_task["triggerSource"] == "schedule"
        assert triggered_task["scheduleId"] == sch_id
        assert triggered_task["scheduleName"] == "每30分钟窗口抓数"
        wait_until(lambda: client.get(f"/desktop/tasks/{triggered_task['runId']}").json()["status"] == "completed", timeout=15)
        tasks_list = client.get("/desktop/tasks").json()["tasks"]
        row = next(t for t in tasks_list if t["runId"] == triggered_task["runId"])
        assert row["triggerSource"] == "schedule"
        assert row["scheduleName"] == "每30分钟窗口抓数"

        # Overlap policy `skip`: simulate active run for schedule + past next_run_at
        active_run_id = "run_overlap_active"
        store.create_task_run(
            run_id=active_run_id,
            rule_id="rule_sched_main",
            rule_name="计划测试流程",
            runtime_id="rt_local_chrome",
            runtime_name="Google Chrome",
            workflow_snapshot=simple_wf,
            queued_request=None,
            trigger_source="schedule",
            schedule_id=sch_id,
            schedule_name="每30分钟窗口抓数",
        )
        past_iso = _to_utc_iso(datetime.now(timezone.utc) - timedelta(minutes=2))
        store.update_schedule_next_run(sch_id, next_run_at=past_iso, status="active", enabled=True)

        # Also add a broken schedule whose rule no longer exists to verify dispatch isolation
        broken_sch = store.create_schedule(
            name="损坏的计划",
            rule_id="rule_missing_404",
            enabled=True,
            status="active",
            mode="interval",
            config={"every": 5, "unit": "minutes", "jitterSec": 0},
            summary="每 5 分钟",
            next_run_at=past_iso,
        )

        # Add a valid second schedule with a different rule to prove it dispatches even if broken_sch fails
        wf2 = {
            **simple_wf,
            "id": "rule_sch_2",
            "name": "第二流程",
            "inputs": [],
            "nodes": [
                {"id": "st2", "slug": "start", "type": "flow.start", "label": "入口"},
                {
                    "id": "em2",
                    "slug": "emit",
                    "type": "output.emit",
                    "label": "输出",
                    "config": {"datasetName": "rows", "source": [{"tag": "ok"}], "exportFormat": "none"},
                },
            ],
            "edges": [{"id": "e2", "source": "st2", "target": "em2", "sourceHandle": "out", "targetHandle": "in"}],
        }
        client.post("/desktop/rules", json={"workflow": wf2})
        sch2 = client.post(
            "/desktop/schedules",
            json={
                "name": "正常周期计划",
                "ruleId": "rule_sch_2",
                "enabled": True,
                "mode": "interval",
                "config": {"every": 5, "unit": "minutes", "jitterSec": 0},
                "headless": True,
            },
        ).json()
        store.update_schedule_next_run(sch2["id"], next_run_at=past_iso, status="active", enabled=True)

        scheduler.notify()
        wait_until(
            lambda: (
                client.get(f"/desktop/schedules/{sch_id}").json().get("skipCount", 0) >= 1
                and client.get(f"/desktop/schedules/{broken_sch['id']}").json().get("lastTriggerStatus") == "error"
                and client.get(f"/desktop/schedules/{sch2['id']}").json().get("runCount", 0) >= 1
            ),
            timeout=10,
        )

        sch_after_skip = client.get(f"/desktop/schedules/{sch_id}").json()
        assert sch_after_skip["lastTriggerStatus"] == "skipped_overlap"
        assert sch_after_skip["skipCount"] == 1
        assert sch_after_skip["nextRunAt"] > past_iso

        broken_after = client.get(f"/desktop/schedules/{broken_sch['id']}").json()
        assert broken_after["lastTriggerStatus"] == "error"
        assert broken_after["enabled"] is False

        sch2_after = client.get(f"/desktop/schedules/{sch2['id']}").json()
        assert sch2_after["runCount"] == 1

        # Clean up simulated active task before TestClient shutdown
        store.finalize_task_run(
            active_run_id, rule_id="rule_sched_main", status="completed", duration_ms=10, traces=[], datasets={}
        )
        wait_until(lambda: not store.has_active_run_for_schedule(sch2["id"]), timeout=15)

        # Startup misfire reconciliation: expired `once` transitions to `missed`
        past_once = store.create_schedule(
            name="过期单次",
            rule_id="rule_sched_main",
            enabled=True,
            status="active",
            mode="once",
            config={"runAt": _to_utc_iso(datetime.now(timezone.utc) - timedelta(hours=2))},
            summary="单次",
            misfire_policy="skip",
            misfire_grace_sec=1800,
            next_run_at=_to_utc_iso(datetime.now(timezone.utc) - timedelta(hours=2)),
        )
        scheduler.reconcile_on_startup()
        past_once_after = client.get(f"/desktop/schedules/{past_once['id']}").json()
        assert past_once_after["status"] == "missed"
        assert past_once_after["enabled"] is False

        # Rule deletion cascades to scheduled_jobs
        del_rule = client.delete("/desktop/rules/rule_sched_main")
        assert del_rule.status_code == 200
        assert client.get(f"/desktop/schedules/{sch_id}").status_code == 404
        assert client.get(f"/desktop/schedules/{past_once['id']}").status_code == 404


def test_scheduler_settings_defaults_and_offline_misfire_policies(tmp_path: Path) -> None:
    from datetime import datetime, timedelta, timezone
    import time as py_time
    from backend.scheduler import _to_utc_iso, compute_missed_window

    app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        scheduler = app.state.desktop_scheduler

        # Only the simulated clock below should claim the scheduled catch-up runs.
        client.portal.call(scheduler.close)
        boot = client.get("/desktop/bootstrap").json()
        assert boot["schedulerSettings"] == {
            "recurringMisfirePolicy": "skip",
            "misfireGraceMinutes": 30,
            "detectSleepWakeMisfire": False,
            "startupCatchupDelaySec": 0,
        }
        assert boot["missedSchedules"] == []

        # Persist decomposed scheduler settings cleanly while preserving existing task settings
        bad_res = client.put("/desktop/tasks/settings", json={"schedulerSettings": {"recurringMisfirePolicy": "bogus"}})
        assert bad_res.status_code == 422
        bad_grace = client.put("/desktop/tasks/settings", json={"schedulerSettings": {"misfireGraceMinutes": -5}})
        assert bad_grace.status_code == 422

        save_res = client.put(
            "/desktop/tasks/settings",
            json={
                "maxParallel": 4,
                "schedulerSettings": {
                    "recurringMisfirePolicy": "run_once_if_within",
                    "misfireGraceMinutes": 120,
                    "detectSleepWakeMisfire": True,
                    "startupCatchupDelaySec": 15,
                },
            },
        )
        assert save_res.status_code == 200
        assert save_res.json()["maxParallel"] == 4
        assert save_res.json()["schedulerSettings"] == {
            "recurringMisfirePolicy": "run_once_if_within",
            "misfireGraceMinutes": 120,
            "detectSleepWakeMisfire": True,
            "startupCatchupDelaySec": 15,
        }
        assert client.get("/desktop/bootstrap").json()["schedulerSettings"] == save_res.json()["schedulerSettings"]

        # compute_missed_window fast coverage across modes
        ref_now = datetime(2026, 12, 10, 9, 40, 0, tzinfo=timezone.utc)
        latest_iv, count_iv = compute_missed_window(
            "interval",
            {"every": 30, "unit": "minutes", "jitterSec": 0},
            first_due=datetime(2026, 12, 10, 7, 30, 0, tzinfo=timezone.utc),
            now=ref_now,
            timezone_name="UTC",
        )
        assert latest_iv == datetime(2026, 12, 10, 9, 30, 0, tzinfo=timezone.utc)
        assert count_iv == 5

        latest_cron, count_cron = compute_missed_window(
            "cron",
            {"expression": "* * * * *", "jitterSec": 0},
            first_due=ref_now - timedelta(days=5),
            now=ref_now,
            timezone_name="UTC",
        )
        assert latest_cron == datetime(2026, 12, 10, 9, 40, 0, tzinfo=timezone.utc)
        assert count_cron == 100

        latest_win, count_win = compute_missed_window(
            "window_interval",
            {"every": 60, "unit": "minutes", "weekdays": [1, 2, 3, 4, 5, 6, 7], "timeWindows": [{"start": "09:00", "end": "12:00"}]},
            first_due=datetime(2026, 12, 9, 9, 0, 0, tzinfo=timezone.utc),
            now=ref_now,
            timezone_name="UTC",
        )
        assert latest_win == datetime(2026, 12, 10, 9, 0, 0, tzinfo=timezone.utc)
        assert count_win == 5

        wf = {
            "version": "1.0",
            "id": "rule_sched_misfire",
            "name": "离线补跑测试流程",
            "description": "离线补跑单元测试",
            "inputs": [],
            "stateSchema": [],
            "nodes": [
                {"id": "st", "slug": "start", "type": "flow.start", "label": "入口", "config": {"browserMode": "none"}},
                {
                    "id": "em",
                    "slug": "emit",
                    "type": "output.emit",
                    "label": "输出",
                    "config": {"datasetName": "items", "source": [{"ok": True}], "exportFormat": "none"},
                },
            ],
            "edges": [{"id": "e1", "source": "st", "target": "em", "sourceHandle": "out", "targetHandle": "in"}],
        }
        assert client.post("/desktop/rules", json={"workflow": wf}).status_code == 200

        # Periodic coalesce <= 1 within grace + startupCatchupDelaySec gating
        client.put(
            "/desktop/tasks/settings",
            json={"schedulerSettings": {"recurringMisfirePolicy": "run_once_if_within", "misfireGraceMinutes": 120, "startupCatchupDelaySec": 10}},
        )
        cron_within = store.create_schedule(
            name="宽限内定时",
            rule_id="rule_sched_misfire",
            enabled=True,
            status="active",
            mode="cron",
            config={"expression": "0 9 * * *", "jitterSec": 0},
            summary="每天 09:00",
            timezone_name="UTC",
            next_run_at=_to_utc_iso(datetime(2026, 12, 8, 9, 0, 0, tzinfo=timezone.utc)),
        )
        cron_stale = store.create_schedule(
            name="超限定时",
            rule_id="rule_sched_misfire",
            enabled=True,
            status="active",
            mode="cron",
            config={"expression": "0 4 * * *", "jitterSec": 0},
            summary="每天 04:00",
            timezone_name="UTC",
            next_run_at=_to_utc_iso(datetime(2026, 12, 9, 4, 0, 0, tzinfo=timezone.utc)),
        )
        scheduler.reconcile_on_startup(now=ref_now)
        # Buffered by startupCatchupDelaySec=10: zero dispatched immediately
        assert scheduler._dispatch_due_once(now=ref_now, kick=True) == 0
        assert len(scheduler._pending_catchups) == 1
        assert scheduler._pending_catchups[0][1] == cron_within["id"]
        # Advance ready timestamp cleanly to dispatch coalesced catch-up (exactly 1 run)
        scheduler._pending_catchups = [(py_time.monotonic() - 0.1, cron_within["id"], False)]
        assert scheduler._dispatch_due_once(now=ref_now, kick=True) == 1
        wait_until(lambda: store.get_schedule(cron_within["id"])["runCount"] == 1, timeout=15)
        wait_until(lambda: not store.has_active_run_for_schedule(cron_within["id"]), timeout=15)
        stale_after = store.get_schedule(cron_stale["id"])
        assert stale_after["runCount"] == 0
        assert stale_after["lastTriggerStatus"] == "missed"

        # Unlimited grace (misfireGraceMinutes=0) catches up 1 run even after 3 days offline
        client.put(
            "/desktop/tasks/settings",
            json={"schedulerSettings": {"misfireGraceMinutes": 0, "startupCatchupDelaySec": 0}},
        )
        old_cron = store.create_schedule(
            name="三天未开定时",
            rule_id="rule_sched_misfire",
            enabled=True,
            status="active",
            mode="cron",
            config={"expression": "0 4 * * *", "jitterSec": 0},
            summary="每天 04:00",
            timezone_name="UTC",
            next_run_at=_to_utc_iso(datetime(2026, 12, 7, 4, 0, 0, tzinfo=timezone.utc)),
        )
        scheduler.reconcile_on_startup(now=ref_now)
        assert scheduler._dispatch_due_once(now=ref_now, kick=True) == 1
        wait_until(lambda: store.get_schedule(old_cron["id"])["runCount"] == 1, timeout=15)
        wait_until(lambda: not store.has_active_run_for_schedule(old_cron["id"]), timeout=15)

        # Policy 'ask' creates persistent alerts, including sleep_wake lateness detection, and API run/dismiss works
        client.put(
            "/desktop/tasks/settings",
            json={"schedulerSettings": {"recurringMisfirePolicy": "ask", "detectSleepWakeMisfire": True}},
        )
        ask_cron = store.create_schedule(
            name="待确认补跑计划",
            rule_id="rule_sched_misfire",
            enabled=True,
            status="active",
            mode="cron",
            config={"expression": "0 8 * * *", "jitterSec": 0},
            summary="每天 08:00",
            timezone_name="UTC",
            next_run_at=_to_utc_iso(datetime(2026, 12, 10, 8, 0, 0, tzinfo=timezone.utc)),
        )
        ask_once = store.create_schedule(
            name="待确认单次",
            rule_id="rule_sched_misfire",
            enabled=True,
            status="active",
            mode="once",
            config={"runAt": _to_utc_iso(datetime(2026, 12, 10, 8, 30, 0, tzinfo=timezone.utc))},
            summary="单次",
            timezone_name="UTC",
            misfire_policy="ask",
            next_run_at=_to_utc_iso(datetime(2026, 12, 10, 8, 30, 0, tzinfo=timezone.utc)),
        )
        # Simulate waking from sleep >60s late: _dispatch_due_once intercepts via ask instead of firing blindly
        assert scheduler._dispatch_due_once(now=ref_now, kick=True) == 0
        alerts = client.get("/desktop/schedules").json()["missedSchedules"]
        alert_map = {a["scheduleId"]: a for a in alerts}
        assert ask_cron["id"] in alert_map and alert_map[ask_cron["id"]]["reason"] == "sleep_wake"
        assert ask_once["id"] in alert_map and store.get_schedule(ask_once["id"])["status"] == "missed"

        # Dismiss one alert, manually run the other
        dismiss_res = client.post("/desktop/schedules/missed/dismiss", json={"scheduleIds": [ask_cron["id"]]})
        assert dismiss_res.status_code == 200
        assert [a["scheduleId"] for a in dismiss_res.json()["missedSchedules"]] == [ask_once["id"]]

        run_missed_res = client.post("/desktop/schedules/missed/run", json={})
        assert run_missed_res.status_code == 202
        body = run_missed_res.json()
        assert len(body["dispatched"]) == 1 and body["dispatched"][0]["scheduleId"] == ask_once["id"]
        assert body["missedSchedules"] == []
        wait_until(lambda: not store.has_active_run_for_schedule(ask_once["id"]), timeout=15)
        ask_once_after = store.get_schedule(ask_once["id"])
        assert ask_once_after["status"] == "completed"
        assert ask_once_after["runCount"] == 1


def test_data_center_emit_records_query_export_delete_and_studio_guards(tmp_path: Path, monkeypatch) -> None:
    import io
    from openpyxl import load_workbook

    monkeypatch.setattr(DesktopChromiumProvider, "validate", lambda self: None)
    app = create_desktop_app(data_dir=tmp_path)
    wf = {
        "version": "1.0",
        "id": "rule_dc_test",
        "name": "数据中心采集测试",
        "description": "验证全量持久化与试跑拦截",
        "inputs": [],
        "stateSchema": [],
        "nodes": [
            {
                "id": "n_emit",
                "slug": "emit_items",
                "type": "output.emit",
                "label": "标准结果输出",
                "position": {"x": 160, "y": 120},
                "parentId": None,
                "disabled": False,
                "config": {
                    "source": {
                        "$kind": "literal",
                        "value": [
                            {"title": "文章A", "score": 95, "tags": ["ai", "web"]},
                            {"title": "文章B", "score": 82, "tags": ["data"]},
                        ],
                    },
                    "datasetName": "dc_articles",
                    "outputTargets": ["local_db"],
                },
                "policy": {"timeoutMs": 15000, "retryCount": 0, "retryBackoffMs": 500, "jitterDelayMs": [0, 0], "onError": "fail"},
            }
        ],
        "edges": [],
    }

    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        boot = client.get("/desktop/bootstrap").json()
        assert "storageStatus" in boot and "outputTargets" in boot and "dataStats" in boot
        assert boot["storageStatus"]["activeEngine"] == "sqlite"

        save_res = client.post("/desktop/rules", json={"workflow": wf})
        assert save_res.status_code == 200

        # 1. Studio 样本试跑 (sampleLimit=1) 不入库
        sample_res = client.post("/runs", json={"workflow": wf, "sampleLimit": 1, "captureStepFrames": False})
        assert sample_res.status_code == 200
        sample_body = sample_res.json()
        assert sample_body["status"] == "completed"
        assert len(sample_body["datasets"]["dc_articles"]) == 1
        assert sample_body["nodeOutputs"]["emit_items"]["deliverySkipped"] is True
        assert client.get("/desktop/data/records").json()["total"] == 0

        # 2. Studio 单步试跑不入库
        step_res = client.post(
            "/sessions/dc_step_sess/step",
            json={"workflow": wf, "nodeId": "n_emit", "captureStepScreenshots": False},
        )
        assert step_res.status_code == 200
        assert step_res.json()["trace"]["status"] == "success"
        assert step_res.json()["trace"]["output"]["deliverySkipped"] is True
        assert client.get("/desktop/data/records").json()["total"] == 0

        # 3. Studio 全量运行 (sampleLimit=None) 写入数据中心 (triggerSource=studio)
        full_res = client.post("/runs", json={"workflow": wf, "captureStepFrames": False})
        assert full_res.status_code == 200
        full_body = full_res.json()
        assert full_body["status"] == "completed"
        assert full_body["nodeOutputs"]["emit_items"]["persistedCount"] == 2
        studio_list = client.get("/desktop/data/records", params={"ruleId": "rule_dc_test", "datasetName": "dc_articles"}).json()
        assert studio_list["total"] == 2
        assert studio_list["columns"] == ["title", "score", "tags"]
        assert all(r["triggerSource"] == "studio" for r in studio_list["records"])

        # 4. 任务中心运行也写入数据中心 (triggerSource=manual)
        task_res = client.post("/desktop/tasks/run", json={"ruleId": "rule_dc_test", "headless": True})
        assert task_res.status_code == 202
        task_run_id = task_res.json()["runId"]
        wait_until(lambda: store.get_task(task_run_id)["status"] == "completed", timeout=10)

        all_data = client.get("/desktop/data/records").json()
        assert all_data["total"] == 4
        assert all_data["columns"] == []
        assert all_data["stats"]["totalRecords"] == 4
        assert all_data["stats"]["datasetCount"] == 1
        manual_rows = client.get("/desktop/data/records", params={"triggerSource": "manual", "query": "文章A"}).json()
        assert manual_rows["total"] == 1
        rec_id = manual_rows["records"][0]["id"]
        detail = client.get(f"/desktop/data/records/{rec_id}").json()["record"]
        assert detail["payload"]["title"] == "文章A"
        assert detail["payload"]["score"] == 95

        # 5. 多格式导出 (xlsx / csv BOM / json / jsonl)
        xlsx_res = client.post("/desktop/data/records/export", json={"format": "xlsx", "ruleId": "rule_dc_test"})
        assert xlsx_res.status_code == 200
        assert "spreadsheetml" in xlsx_res.headers["content-type"]
        wb = load_workbook(io.BytesIO(xlsx_res.content))
        ws = wb.active
        rows = list(ws.iter_rows(values_only=True))
        assert rows[0][:3] == ("title", "score", "tags")
        assert len(rows) == 5

        csv_res = client.post("/desktop/data/records/export", json={"format": "csv", "ids": [rec_id]})
        assert csv_res.status_code == 200
        assert csv_res.content.startswith(b"\xef\xbb\xbf")
        assert "文章A" in csv_res.content.decode("utf-8-sig")

        json_res = client.post("/desktop/data/records/export", json={"format": "json", "ids": [rec_id]})
        assert json_res.status_code == 200 and len(json.loads(json_res.content)) == 1

        jsonl_res = client.post("/desktop/data/records/export", json={"format": "jsonl", "ids": [rec_id]})
        assert jsonl_res.status_code == 200 and len(jsonl_res.content.decode("utf-8").splitlines()) == 1

        # 6. 删除数据中心记录不影响任务执行历史
        del_res = client.post("/desktop/data/records/delete", json={"ids": [r["id"] for r in studio_list["records"]]})
        assert del_res.status_code == 200 and del_res.json()["deleted"] == 2
        assert client.get("/desktop/data/records").json()["total"] == 2
        assert client.get(f"/desktop/tasks/{task_run_id}").json()["status"] == "completed"


def test_data_center_source_groups_filter_historical_records_and_bulk_actions(tmp_path: Path, monkeypatch) -> None:
    app = create_desktop_app(data_dir=tmp_path)
    store = app.state.desktop_store
    records = "/desktop/data/records"
    with TestClient(app) as client:
        for source in ("manual", "studio", "schedule", "agent"):
            store.insert_emitted_records(
                run_id=f"run_{source}", rule_id="rule", rule_name="Collect", trigger_source=source,
                node_id="emit", dataset_name="items", items=[{"source": source}],
            )
        for group, sources in (("manual", {"manual", "studio"}), ("schedule", {"schedule"}), ("agent", {"agent"})):
            page = client.get(records, params={"sourceGroup": group}).json()
            assert page["total"] == len(sources)
            assert {r["triggerSource"] for r in page["records"]} == sources
            assert {r["sourceGroup"] for r in page["records"]} == {group}
        manual_page = client.get(records, params={"sourceGroup": "manual", "limit": 1, "offset": 1}).json()
        assert manual_page["total"] == 2 and len(manual_page["records"]) == 1
        detail = client.get(f"{records}/{manual_page['records'][0]['id']}").json()["record"]
        assert detail["sourceGroup"] == "manual"
        assert client.get(records, params={"triggerSource": "studio"}).json()["total"] == 1

        filters = {"sourceGroup": "manual"}
        exported = client.post(f"{records}/export", json={**filters, "format": "json"}).json()
        assert {(row["triggerSource"], row["sourceGroup"]) for row in exported} == {("manual", "manual"), ("studio", "manual")}
        target = client.post("/desktop/output-targets", json={
            "name": "Test", "kind": "webhook", "config": {"url": "https://example.invalid/test"},
        }).json()["target"]
        deliver = AsyncMock(return_value={"status": "ok", "kind": "webhook"})
        monkeypatch.setattr("backend.server.deliver_to_profile", deliver)
        redelivered = client.post(f"{records}/redeliver", json={**filters, "targetId": target["id"]}).json()
        assert redelivered["succeeded"] == 2
        assert {call.kwargs["context"].trigger_source for call in deliver.await_args_list} == {"studio", "manual"}
        assert client.post(f"{records}/delete", json={"sourceGroup": "typo"}).status_code == 422
        assert client.post(f"{records}/delete", json=filters).json()["deleted"] == 2
        assert {r["sourceGroup"] for r in client.get(records).json()["records"]} == {"agent", "schedule"}


def test_agent_output_policy_respects_origin_targets_and_saved_preference(tmp_path: Path, monkeypatch) -> None:
    from geefox_actuator.engine import output_sinks

    webhook = AsyncMock(return_value="test receiver")
    monkeypatch.setattr(output_sinks, "deliver_webhook", webhook)
    monkeypatch.setattr(DesktopChromiumProvider, "validate", lambda self: None)
    app = create_desktop_app(data_dir=tmp_path)
    config = {"source": {"$kind": "literal", "value": [{"title": "sample"}]}, "datasetName": "preview",
              "outputTargets": ["local_db", "webhook"], "webhookUrl": "https://example.invalid/test"}
    workflow = {"id": "test_output_policy", "nodes": [
        {"id": "n_emit", "slug": "emit", "label": "Output", "type": "output.emit", "config": config},
    ]}

    with TestClient(app) as client:
        def run(**options):
            response = client.post("/runs", json={"workflow": workflow, "captureStepFrames": False, **options})
            assert response.status_code == 200
            result = response.json()
            assert result["status"] == "completed", result.get("error")
            assert result["datasets"]["preview"] == [{"title": "sample"}]
            return result["nodeOutputs"]["emit"]

        assert client.get("/desktop/bootstrap").json()["skipAgentRunData"] is True
        assert client.get("/desktop/tasks/settings").json()["skipAgentRunData"] is True
        assert run(source="agent_dry_run", maxIterationsCap=1)["deliverySkipped"]
        assert run(source="agent_full_run")["deliverySkipped"]
        assert run(requestId="agent_legacy")["deliverySkipped"]
        assert client.get("/desktop/data/records").json()["total"] == 0

        changed = client.put("/desktop/tasks/settings", json={"skipAgentRunData": False})
        assert changed.status_code == 200 and changed.json()["skipAgentRunData"] is False
        assert client.get("/desktop/tasks").json()["skipAgentRunData"] is False
        assert DesktopStore(tmp_path).skip_agent_run_data() is False
        assert run(source="studio", sampleLimit=1)["deliverySkipped"]
        assert run(source="agent_dry_run", sampleLimit=1)["deliverySkipped"]
        assert client.get("/desktop/data/records").json()["total"] == 0

        trial = run(source="agent_dry_run", maxIterationsCap=1)
        assert trial["persistedCount"] == 1
        assert [r["kind"] for r in trial["deliveries"]] == ["local_db"]
        assert client.get("/desktop/data/records", params={"triggerSource": "agent"}).json()["total"] == 1

        config["outputTargets"] = ["webhook"]
        assert run(source="agent_dry_run")["deliverySkipped"]
        assert client.get("/desktop/data/records").json()["total"] == 1
        webhook.assert_not_awaited()

        config["outputTargets"] = ["local_db", "webhook"]
        assert run(source="agent_full_run")["persistedCount"] == 1
        webhook.assert_awaited_once()
        assert client.get("/desktop/data/records", params={"triggerSource": "agent"}).json()["total"] == 2
        assert client.get("/desktop/data/records", params={"triggerSource": "studio"}).json()["total"] == 0
        assert client.put("/desktop/tasks/settings", json={"skipAgentRunData": True}).json()["skipAgentRunData"]
        assert run(source="agent_full_run")["deliverySkipped"]
        assert client.get("/desktop/data/records").json()["total"] == 2


def test_output_target_profiles_and_mq_sinks_dispatch(tmp_path: Path, monkeypatch) -> None:
    import geefox_actuator.engine.output_sinks as sinks_mod

    app = create_desktop_app(data_dir=tmp_path)
    sent_calls: list[tuple[str, dict, list]] = []

    async def fake_kafka(cfg, items, **kwargs):
        sent_calls.append(("kafka", dict(cfg), list(items)))
        return cfg.get("topic") or "default_topic"

    async def fake_rabbitmq(cfg, items, **kwargs):
        sent_calls.append(("rabbitmq", dict(cfg), list(items)))
        return cfg.get("queue") or cfg.get("routingKey") or "default_q"

    async def fake_redis(cfg, items, **kwargs):
        sent_calls.append(("redis_stream", dict(cfg), list(items)))
        return cfg.get("streamKey") or "default_stream"

    async def fake_webhook(cfg, items, **kwargs):
        sent_calls.append(("webhook", dict(cfg), list(items)))
        return cfg["url"]

    monkeypatch.setattr(sinks_mod, "deliver_kafka", fake_kafka)
    monkeypatch.setattr(sinks_mod, "deliver_rabbitmq", fake_rabbitmq)
    monkeypatch.setattr(sinks_mod, "deliver_redis_stream", fake_redis)
    monkeypatch.setattr(sinks_mod, "deliver_webhook", fake_webhook)

    with TestClient(app) as client:
        # 1. 创建与密钥脱敏/保留测试
        k1 = client.post(
            "/desktop/output-targets",
            json={
                "name": "主 Kafka 集群",
                "kind": "kafka",
                "config": {
                    "bootstrapServers": "10.0.0.10:9092",
                    "topic": "raw_items",
                    "securityProtocol": "SASL_PLAINTEXT",
                    "saslUsername": "producer",
                    "saslPassword": "secret_kafka_pw",
                },
            },
        )
        assert k1.status_code == 201
        k_id = k1.json()["target"]["id"]
        assert k1.json()["target"]["isDefault"] is True
        assert k1.json()["target"]["config"]["saslPassword"] == ""
        assert k1.json()["target"]["config"]["hasSaslPassword"] is True

        # 更新但不重传密码应保留原密码
        upd = client.put(
            f"/desktop/output-targets/{k_id}",
            json={
                "name": "主 Kafka",
                "config": {"bootstrapServers": "10.0.0.11:9092", "topic": "raw_items", "securityProtocol": "SASL_PLAINTEXT", "saslUsername": "producer"},
            },
        )
        assert upd.status_code == 200
        assert app.state.desktop_store.get_output_target(k_id, include_secrets=True)["config"]["saslPassword"] == "secret_kafka_pw"

        rb = client.post(
            "/desktop/output-targets",
            json={"name": "默认 RabbitMQ", "kind": "rabbitmq", "config": {"host": "10.0.0.12", "queue": "crawl_q", "password": "rb_pw"}},
        ).json()["target"]
        rd = client.post(
            "/desktop/output-targets",
            json={"name": "默认 Redis", "kind": "redis_stream", "config": {"host": "10.0.0.13", "streamKey": "crawl:stream"}},
        ).json()["target"]
        wh = client.post(
            "/desktop/output-targets",
            json={"name": "业务 Webhook", "kind": "webhook", "config": {"url": "https://example.invalid/hook", "authType": "bearer", "authToken": "tok_1"}},
        ).json()["target"]

        wf = {
            "version": "1.0",
            "id": "rule_multi_sink",
            "name": "多目标输出测试",
            "inputs": [],
            "stateSchema": [],
            "nodes": [
                {
                    "id": "n_emit",
                    "slug": "emit_multi",
                    "type": "output.emit",
                    "label": "标准结果输出",
                    "position": {"x": 120, "y": 100},
                    "config": {
                        "source": {"$kind": "literal", "value": [{"k": "v1"}, {"k": "v2"}]},
                        "datasetName": "multi_ds",
                        "outputTargets": ["local_db", "kafka", "rabbitmq", "redis_stream", "webhook", "local_file"],
                        "exportFormat": "xlsx",
                        "kafkaTargetId": k_id,
                        "kafkaTopic": "override_topic",
                        "rabbitmqTargetId": rb["id"],
                        "redisTargetId": rd["id"],
                        "webhookTargetId": wh["id"],
                    },
                }
            ],
            "edges": [],
        }

        res = client.post("/runs", json={"workflow": wf, "captureStepFrames": False})
        assert res.status_code == 200
        body = res.json()
        assert body["status"] == "completed"
        emit_out = body["nodeOutputs"]["emit_multi"]
        assert emit_out["persistedCount"] == 2
        assert emit_out["exportFile"].endswith(".xlsx")
        kinds_sent = [call[0] for call in sent_calls]
        assert kinds_sent == ["kafka", "rabbitmq", "redis_stream", "webhook"]
        assert sent_calls[0][1]["topic"] == "override_topic"
        assert sent_calls[0][1]["saslPassword"] == "secret_kafka_pw"

        # 2. Kafka 失败 + continue_and_log -> 入库但标记推送异常 -> 补推后清除异常
        async def broken_kafka(*args, **kwargs):
            raise RuntimeError("kafka broker unreachable")

        monkeypatch.setattr(sinks_mod, "deliver_kafka", broken_kafka)
        wf["nodes"][0]["config"]["outputTargets"] = ["local_db", "kafka"]
        wf["nodes"][0]["config"]["onTargetError"] = "continue_and_log"
        res_err = client.post("/runs", json={"workflow": wf, "captureStepFrames": False}).json()
        assert res_err["status"] == "completed"
        err_rows = client.get("/desktop/data/records", params={"hasDeliveryError": "true"}).json()
        assert err_rows["total"] == 2

        monkeypatch.setattr(sinks_mod, "deliver_kafka", fake_kafka)
        redeliver = client.post(
            "/desktop/data/records/redeliver",
            json={"ids": [r["id"] for r in err_rows["records"]], "targetId": k_id},
        )
        assert redeliver.status_code == 200
        assert redeliver.json()["succeeded"] == 2
        assert client.get("/desktop/data/records", params={"hasDeliveryError": "true"}).json()["total"] == 0

        # 3. fail_task 策略下外部推送失败会导致运行失败
        monkeypatch.setattr(sinks_mod, "deliver_kafka", broken_kafka)
        wf["nodes"][0]["config"]["onTargetError"] = "fail_task"
        res_fail = client.post("/runs", json={"workflow": wf, "captureStepFrames": False}).json()
        assert res_fail["status"] == "failed" and "broker unreachable" in (res_fail.get("error") or "")

        # 删除默认连接器会触发其余连接器自动继承默认标记或完整删除
        assert client.delete(f"/desktop/output-targets/{k_id}").json()["deleted"] is True


def test_storage_engine_adapter_dialects_config_and_fallback(tmp_path: Path) -> None:
    from backend.db_adapter import DBRow, DatabaseAdapter, translate_placeholders

    assert translate_placeholders("SELECT * FROM t WHERE a = 'what?' AND b = ? AND c = ?", "mysql") == (
        "SELECT * FROM t WHERE a = 'what?' AND b = %s AND c = %s"
    )
    row = DBRow(["totalRuns", "Rule_Name"], (9, "Demo"))
    assert row["totalRuns"] == 9 and row["totalruns"] == 9 and row["rule_name"] == "Demo"

    pg_adapter = DatabaseAdapter(
        tmp_path,
        {"engine": "postgresql", "host": "db.internal", "port": 5432, "database": "gx", "username": "u", "tablePrefix": "gf_"},
    )
    assert pg_adapter.t("emitted_records") == "gf_emitted_records"
    assert pg_adapter._ident("key") == '"key"'
    assert pg_adapter.escape_like("100%_!x") == "%100!%!_!!x%"

    mysql_adapter = DatabaseAdapter(
        tmp_path,
        {"engine": "mysql", "host": "db.internal", "port": 3306, "database": "gx", "username": "u", "tablePrefix": "m_"},
    )
    assert mysql_adapter._ident("key") == "`key`" and mysql_adapter.long_text == "LONGTEXT"

    # 坏的远程库配置写盘时，DesktopStore 自动回退 SQLite 且暴露 storage_warning
    bad_dir = tmp_path / "fallback_case"
    bad_dir.mkdir(parents=True, exist_ok=True)
    (bad_dir / "storage-config.json").write_text(
        json.dumps({"engine": "postgresql", "host": "127.0.0.1", "port": 1, "database": "none", "username": "bad"}),
        encoding="utf-8",
    )
    fallback_store = DesktopStore(bad_dir)
    assert fallback_store.engine == "sqlite"
    assert fallback_store.storage_warning and "SQLite" in fallback_store.storage_warning

    # 存储配置测试与表前缀迁移
    work_dir = tmp_path / "migrate_case"
    app = create_desktop_app(data_dir=work_dir)
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        store.create_output_target(name="Wh", kind="webhook", config={"url": "https://example.invalid/wh"})
        store.insert_emitted_records(
            run_id="run_mig_1",
            rule_id="rule_hn_hot",
            rule_name="HN",
            node_id="n_emit",
            dataset_name="hn_articles",
            items=[{"title": "Migrated Item"}],
        )
        ok_test = client.post("/desktop/storage/test", json={"engine": "sqlite"}).json()
        assert ok_test["ok"] is True

        bad_test = client.post(
            "/desktop/storage/test",
            json={"engine": "mysql", "host": "127.0.0.1", "port": 1, "database": "gx", "username": "u"},
        )
        assert bad_test.status_code == 400

        sw = client.put("/desktop/storage", json={"engine": "sqlite", "tablePrefix": "gf2_", "migrateData": True})
        assert sw.status_code == 200
        sw_body = sw.json()
        assert sw_body["config"]["tablePrefix"] == "gf2_"
        assert sw_body["migratedCounts"]["emitted_records"] == 1
        assert client.get("/desktop/data/records").json()["total"] == 1


def test_export_xlsx_splits_sheets_by_dataset(tmp_path: Path) -> None:
    import io
    from openpyxl import load_workbook

    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        store.insert_emitted_records(
            run_id="run_art_1",
            rule_id="rule_a",
            rule_name="文章抓取",
            node_id="n1",
            dataset_name="articles",
            items=[
                {"title": "文章1", "score": 99},
                {"title": "文章2", "score": 88},
            ],
        )
        store.insert_emitted_records(
            run_id="run_prod_1",
            rule_id="rule_p",
            rule_name="商品抓取",
            node_id="n2",
            dataset_name="products",
            items=[{"sku": "SKU-100", "price": 49.5}],
        )
        long_bad_name = "orders:2026/Q4*very_long_dataset_name_exceeding_31_chars"
        store.insert_emitted_records(
            run_id="run_ord_1",
            rule_id="rule_o",
            rule_name="订单抓取",
            node_id="n3",
            dataset_name=long_bad_name,
            items=[{"orderId": "ORD-1"}],
        )

        resp = client.post("/desktop/data/records/export", json={"format": "xlsx"})
        assert resp.status_code == 200
        assert resp.headers["X-Export-Sheets"] == "3"

        wb = load_workbook(io.BytesIO(resp.content))
        assert len(wb.sheetnames) == 3
        assert "articles" in wb.sheetnames
        assert "products" in wb.sheetnames
        third_sheet = [name for name in wb.sheetnames if name not in ("articles", "products")][0]
        assert len(third_sheet) <= 31
        assert not any(ch in third_sheet for ch in "[]:*?/\\")

        art_rows = list(wb["articles"].iter_rows(values_only=True))
        assert art_rows[0][:2] == ("title", "score")
        assert "sku" not in art_rows[0]
        assert len(art_rows) == 3

        prod_rows = list(wb["products"].iter_rows(values_only=True))
        assert prod_rows[0][:2] == ("sku", "price")
        assert "title" not in prod_rows[0]
        assert len(prod_rows) == 2
        assert prod_rows[1][:2] == ("SKU-100", 49.5)

        ord_rows = list(wb[third_sheet].iter_rows(values_only=True))
        assert ord_rows[0][0] == "orderId"
        assert ord_rows[1][0] == "ORD-1"


def test_cloakbrowser_fingerprint_config_reset_seed_and_geoip_endpoints(tmp_path: Path, monkeypatch) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import threading
    from geefox_actuator.browser.geoip import close_cached_mmdb_readers
    import struct

    cloak_exe = tmp_path / "cloak.exe"
    cloak_exe.touch()
    paths = {"local-chrome": [], "local-edge": [], "cloakbrowser": [cloak_exe]}
    monkeypatch.setattr(runtime_providers, "_candidate_paths", paths.__getitem__)
    monkeypatch.setattr("geefox_actuator.browser.geoip.Path.home", lambda: tmp_path / "home")

    # Minimal valid MMDB payload for /desktop/geoip/download endpoint test
    def _enc_val(v):
        if isinstance(v, str):
            b = v.encode("utf-8")
            return bytes([(2 << 5) | len(b)]) + b
        if isinstance(v, int):
            b = b"" if v == 0 else v.to_bytes((v.bit_length() + 7) // 8, "big")
            return bytes([(5 << 5) | len(b)]) + b
        if isinstance(v, dict):
            return bytes([(7 << 5) | len(v)]) + b"".join(_enc_val(str(k)) + _enc_val(val) for k, val in v.items())
        raise TypeError(v)

    valid_mmdb = (b"\x00" * 16) + b"\xab\xcd\xefMaxMind.com" + _enc_val({
        "node_count": 0,
        "record_size": 24,
        "ip_version": 6,
        "binary_format_major_version": 2,
        "binary_format_minor_version": 0,
        "database_type": "GeoLite2-City",
        "build_epoch": 1700000000,
    })

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", str(len(valid_mmdb)))
            self.end_headers()
            self.wfile.write(valid_mmdb)

        def log_message(self, *args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("DSCRAWLER_GEOIP_DB_URL", f"http://127.0.0.1:{server.server_port}/GeoLite2-City.mmdb")

    try:
        app = create_desktop_app(data_dir=tmp_path / "data", dist_dir=tmp_path / "dist-web")
        store: DesktopStore = app.state.desktop_store
        with TestClient(app) as client:
            boot = client.get("/desktop/bootstrap").json()
            cloak = next(r for r in boot["runtimes"] if r["id"] == "rt_cloakbrowser")
            assert cloak["fingerprintConfig"]["seedMode"] == "random_per_run"
            assert cloak["fingerprintConfig"]["geoipMode"] == "proxy_only"
            assert cloak["fingerprintConfig"]["viewportMode"] == "native"
            assert cloak["persistentSeed"] is None

            # Reject reset-seed for non-Cloak runtime
            assert client.post("/desktop/runtimes/rt_local_chrome/reset-seed").status_code == 400

            # Reset persistent seed populates .cloakbrowser-seed
            reset1 = client.post("/desktop/runtimes/rt_cloakbrowser/reset-seed")
            assert reset1.status_code == 200
            seed1 = reset1.json()["seed"]
            assert 10000 <= seed1 <= 99999
            assert reset1.json()["runtime"]["persistentSeed"] == seed1

            reset2 = client.post("/desktop/runtimes/rt_cloakbrowser/reset-seed")
            assert reset2.status_code == 200
            assert reset2.json()["seed"] != seed1

            # Seed dummy probe, verify unchanged fingerprintConfig save preserves probe and modified resets it
            probe_payload = {"status": "online", "mode": "launch", "checkedAt": "2026-12-01T00:00:00Z", "webdriver": False}
            with sqlite3.connect(store.db_path) as conn:
                conn.execute(
                    "UPDATE runtime_profiles SET last_probe_json = ? WHERE id = 'rt_cloakbrowser'",
                    (json.dumps(probe_payload),),
                )
            same_fp = client.put("/desktop/runtimes/rt_cloakbrowser", json={"fingerprintConfig": cloak["fingerprintConfig"]})
            assert same_fp.status_code == 200
            assert same_fp.json()["probe"] == probe_payload

            changed_fp = client.put(
                "/desktop/runtimes/rt_cloakbrowser",
                json={"fingerprintConfig": {**cloak["fingerprintConfig"], "seedMode": "fixed", "seed": 23456, "geoipMode": "auto"}},
            )
            assert changed_fp.status_code == 200
            assert changed_fp.json()["probe"] == {}
            assert changed_fp.json()["fingerprintConfig"]["seed"] == 23456
            assert changed_fp.json()["fingerprintConfig"]["geoipMode"] == "auto"

            # GeoIP status -> download -> verify installed -> delete
            g0 = client.get("/desktop/geoip/status").json()
            assert g0["mode"] == "online" and g0["installed"] is False
            client.post("/desktop/geoip/download").raise_for_status()
            wait_until(lambda: client.get("/desktop/geoip/status").json()["state"] != "downloading", timeout=5)
            g1 = client.get("/desktop/geoip/status").json()
            assert g1["state"] == "completed" and g1["installed"] is True and g1["mode"] == "offline_mmdb"
            g2 = client.delete("/desktop/geoip/database").json()
            assert g2["installed"] is False and g2["mode"] == "online"
    finally:
        close_cached_mmdb_readers()
        server.shutdown()
        server.server_close()


def test_cloakbrowser_provider_isolated_pool_and_launch_flags(tmp_path: Path, monkeypatch) -> None:
    from unittest.mock import AsyncMock
    from geefox_actuator.browser.fingerprint import CLOAK_IGNORE_DEFAULT_ARGS
    from geefox_actuator.browser.geoip import GeoIpResult

    fake_exe = tmp_path / "cloak.exe"
    fake_exe.touch()
    data_dir = tmp_path / "data"
    stale_dir = data_dir / "ephemeral-profiles" / "stale-crash-dir"
    stale_dir.mkdir(parents=True)
    (stale_dir / "marker.txt").write_text("stale", encoding="utf-8")
    assert runtime_providers.cleanup_stale_ephemeral_profiles(data_dir) == 1
    assert not stale_dir.exists()

    launched_calls: list[dict] = []
    new_context_calls: list[dict] = []

    class FakeContext:
        def __init__(self, browser=None):
            self.browser = browser

        async def close(self):
            return None

        async def storage_state(self, indexed_db=True):
            return {"cookies": [], "origins": []}

        def on(self, _evt, _cb):
            return None

    class FakeBrowser:
        def __init__(self):
            self._connected = True

        def is_connected(self):
            return self._connected

        async def new_context(self, **kwargs):
            new_context_calls.append(kwargs)
            return FakeContext(self)

    class FakePersistentContext(FakeContext):
        def __init__(self, browser):
            super().__init__(browser)

    class FakeChromium:
        async def launch_persistent_context(self, user_data_dir, **kwargs):
            launched_calls.append({"dir": Path(user_data_dir), **kwargs})
            return FakePersistentContext(FakeBrowser())

    class FakePlaywright:
        chromium = FakeChromium()

        async def stop(self):
            return None

    class FakeAsyncPlaywright:
        async def start(self):
            return FakePlaywright()

    monkeypatch.setattr(runtime_providers, "async_playwright", lambda: FakeAsyncPlaywright())
    monkeypatch.setattr(
        runtime_providers,
        "resolve_geoip",
        AsyncMock(return_value=GeoIpResult(
            exit_ip="203.0.113.88", country_code="JP", timezone="Asia/Tokyo", locale="ja-JP", source="online",
        )),
    )

    pool = runtime_providers.DesktopBrowserPool()
    profile_dict = {
        "kind": "cloakbrowser",
        "connectionMode": "launch",
        "executablePath": str(fake_exe),
        "userDataDir": str(data_dir / "profiles" / "cloak-profile-01"),
        "headless": False,
        "fingerprintConfig": {"seedMode": "random_per_run", "geoipMode": "auto", "webrtcMode": "auto", "viewportMode": "native"},
    }

    async def _run():
        p1 = create_provider_from_profile(profile_dict, pool=pool, data_dir=data_dir)
        p2 = create_provider_from_profile(profile_dict, pool=pool, data_dir=data_dir)
        ctx1 = await p1.new_context(viewport={"width": 1440, "height": 900}, locale="en-US", timezone_id="America/New_York")
        ctx2 = await p2.new_context()
        assert len(launched_calls) == 2
        assert launched_calls[0]["dir"] != launched_calls[1]["dir"]
        assert launched_calls[0]["dir"].parent.name == "ephemeral-profiles"
        for call in launched_calls:
            assert call["ignore_default_args"] == list(CLOAK_IGNORE_DEFAULT_ARGS)
            assert any(a.startswith("--fingerprint=") for a in call["args"])
            assert "--fingerprint-webrtc-ip=203.0.113.88" in call["args"]
            assert "--ignore-gpu-blocklist" in call["args"]
        # First call respected explicit locale/timezone override, stripped from browser.new_context, native no_viewport=True
        assert "--fingerprint-timezone=America/New_York" in launched_calls[0]["args"]
        assert "--fingerprint-locale=en-US" in launched_calls[0]["args"]
        assert "timezone_id" not in new_context_calls[0]
        assert "locale" not in new_context_calls[0]
        assert new_context_calls[0]["no_viewport"] is True
        # Second call derived Tokyo / ja-JP from GeoIP
        assert "--fingerprint-timezone=Asia/Tokyo" in launched_calls[1]["args"]
        assert "--fingerprint-locale=ja-JP" in launched_calls[1]["args"]

        first_eph_dir = p1._directory
        assert first_eph_dir is not None and first_eph_dir.exists()
        # Process-level recreate_browser removes first ephemeral dir and launches a 3rd process
        await p1.recreate_browser(ctx1)
        assert not first_eph_dir.exists()
        assert len(launched_calls) == 3

        await p1.close()
        await p2.close()
        assert not any((data_dir / "ephemeral-profiles").iterdir())

    asyncio.run(_run())


def test_cloakbrowser_discovery_skips_pro_locked_binaries(tmp_path: Path, monkeypatch) -> None:
    cache_root = tmp_path / "cloak-cache"
    oss_bin = cache_root / "chromium-146.0.7680.177.5" / ("chrome.exe" if sys.platform == "win32" else "chrome")
    pro_bin = cache_root / "chromium-151.0.7922.108.3-pro" / ("chrome.exe" if sys.platform == "win32" else "chrome")
    oss_bin.parent.mkdir(parents=True)
    pro_bin.parent.mkdir(parents=True)
    oss_bin.touch()
    pro_bin.touch()

    monkeypatch.setenv("CLOAKBROWSER_CACHE_DIR", str(cache_root))
    monkeypatch.delenv("DSCRAWLER_CLOAKBROWSER_PATH", raising=False)
    monkeypatch.delenv("CLOAKBROWSER_BINARY_PATH", raising=False)

    detected = runtime_providers.detect_executable_path("cloakbrowser")
    assert detected is not None and Path(detected) == oss_bin


def test_desktop_cloak_extension_gate_vault_and_task_intercept(tmp_path: Path, monkeypatch) -> None:
    from geefox_actuator.engine.nodes.cloak_nodes import CLOAK_ENGINE_REQUIRED_CODE
    from geefox_actuator.protocol import get_node_spec_map

    monkeypatch.setattr(DesktopChromiumProvider, "validate", lambda self: None)
    monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_INSTALLED", "0")

    app = create_desktop_app(data_dir=tmp_path)
    with TestClient(app) as client:
        store: DesktopStore = app.state.desktop_store
        store.set_default_runtime("rt_local_chrome")

        # 1. With CloakBrowser absent, builtin.cloakbrowser reports engine_missing & toggle returns 409
        pkgs_missing = {p["id"]: p for p in client.get("/node-manager/packages").json()["packages"]}
        assert pkgs_missing["builtin.cloakbrowser"]["status"] == "engine_missing"
        assert pkgs_missing["builtin.cloakbrowser"]["enabled"] is False
        assert pkgs_missing["builtin.cloakbrowser"]["engineStatus"]["installed"] is False
        assert client.patch("/node-manager/packages/builtin.cloakbrowser/enabled", json={"enabled": True}).status_code == 409

        # 2. Once CloakBrowser is installed, enabling succeeds & engineStatus.active tracks active runtime
        monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_INSTALLED", "1")
        pkgs_installed = {p["id"]: p for p in client.get("/node-manager/packages").json()["packages"]}
        assert pkgs_installed["builtin.cloakbrowser"]["engineStatus"]["installed"] is True
        assert pkgs_installed["builtin.cloakbrowser"]["engineStatus"]["active"] is False

        assert client.patch("/node-manager/packages/builtin.cloakbrowser/enabled", json={"enabled": True}).status_code == 200
        store.set_default_runtime("rt_cloakbrowser")
        pkgs_active = {p["id"]: p for p in client.get("/node-manager/packages").json()["packages"]}
        assert pkgs_active["builtin.cloakbrowser"]["engineStatus"]["active"] is True

        # Restore default runtime to non-Cloak Chrome before saving rule
        store.set_default_runtime("rt_local_chrome")

        wf_cloak = {
            "version": "1.0",
            "id": "rule_cloak_gate",
            "name": "Cloak Gate Flow",
            "description": "",
            "inputs": [],
            "stateSchema": [],
            "nodes": [
                {
                    "id": "n_start",
                    "slug": "start",
                    "type": "flow.start",
                    "label": "Start",
                    "position": {"x": 80, "y": 80},
                    "parentId": None,
                    "disabled": False,
                    "config": {"browserMode": "lazy"},
                    "policy": {"timeoutMs": 15000, "retryCount": 0, "retryBackoffMs": 500, "onError": "fail"},
                },
                {
                    "id": "n_probe",
                    "slug": "probe",
                    "type": "cloak.fingerprint_probe",
                    "label": "Fingerprint Probe",
                    "position": {"x": 320, "y": 80},
                    "parentId": None,
                    "disabled": False,
                    "config": {"checkExitIp": False, "checkWebRtcLeak": False, "failOnMismatch": False},
                    "policy": {"timeoutMs": 15000, "retryCount": 0, "retryBackoffMs": 500, "onError": "fail"},
                },
            ],
            "edges": [{"id": "e1", "source": "n_start", "target": "n_probe"}],
        }
        assert client.post("/desktop/rules", json={"workflow": wf_cloak}).status_code == 200

        # 3. /desktop/tasks/run hard-intercepts non-Cloak runtime with HTTP 422 [CLOAK_ENGINE_REQUIRED]
        run_default_blocked = client.post("/desktop/tasks/run", json={"ruleId": "rule_cloak_gate", "headless": True})
        assert run_default_blocked.status_code == 422
        assert CLOAK_ENGINE_REQUIRED_CODE in run_default_blocked.json()["detail"]

        run_explicit_blocked = client.post(
            "/desktop/tasks/run",
            json={"ruleId": "rule_cloak_gate", "runtimeId": "rt_local_chrome", "headless": True},
        )
        assert run_explicit_blocked.status_code == 422
        assert CLOAK_ENGINE_REQUIRED_CODE in run_explicit_blocked.json()["detail"]

        # Verify 0 tasks were queued and default runtime / rule were NOT auto-mutated
        assert store.task_page(page=1, page_size=20)["total"] == 0
        assert store.get_runtime()["id"] == "rt_local_chrome"

    # 4. DesktopTaskRunner container detection recognizes cloak.profile_scope via protocol spec map
    spec_map = get_node_spec_map()
    assert bool(spec_map.get("cloak.profile_scope", {}).get("isContainer")) is True
    assert bool(spec_map.get("cloak.swarm_pool", {}).get("isContainer")) is True


def test_desktop_cloak_swarm_pause_resume_stop_and_zero_ephemeral_leaks(tmp_path: Path, monkeypatch) -> None:
    from geefox_actuator.browser.geoip import GeoIpResult
    from backend.server import DesktopTaskRunner
    from backend.task_queue import TaskExecution

    data_dir = tmp_path / "desktop_swarm"
    fake_exe = tmp_path / ("chrome.exe" if sys.platform == "win32" else "chrome")
    fake_exe.write_text("stub", encoding="utf-8")

    class FakePage:
        def __init__(self, context):
            self.context = context
            self.url = "about:blank"
            self._closed = False

        def is_closed(self):
            return self._closed

        async def close(self):
            self._closed = True

        def on(self, *_args, **_kwargs):
            return None

        def once(self, *_args, **_kwargs):
            return None

        def remove_listener(self, *_args, **_kwargs):
            return None

        async def screenshot(self, **_kwargs):
            return b""

    class FakeContext:
        def __init__(self, browser=None):
            self.browser = browser
            self.pages = []

        async def new_page(self):
            p = FakePage(self)
            self.pages.append(p)
            return p

        async def close(self):
            for p in self.pages:
                p._closed = True

        async def storage_state(self, indexed_db=True):
            return {"cookies": [], "origins": []}

        def on(self, _evt, _cb):
            return None

    class FakeBrowser:
        def is_connected(self):
            return True

        async def new_context(self, **_kwargs):
            return FakeContext(self)

    class FakePersistentContext(FakeContext):
        pass

    class FakeChromium:
        async def launch_persistent_context(self, user_data_dir, **kwargs):
            Path(user_data_dir).mkdir(parents=True, exist_ok=True)
            (Path(user_data_dir) / "swarm.lock").write_text("ok", encoding="utf-8")
            return FakePersistentContext(FakeBrowser())

    class FakePlaywright:
        chromium = FakeChromium()

        async def stop(self):
            return None

    class FakeAsyncPlaywright:
        async def start(self):
            return FakePlaywright()

    monkeypatch.setattr(runtime_providers, "async_playwright", lambda: FakeAsyncPlaywright())
    monkeypatch.setattr(
        runtime_providers,
        "resolve_geoip",
        AsyncMock(return_value=GeoIpResult(exit_ip="", country_code="", timezone="", locale="", source="none")),
    )

    pool = runtime_providers.DesktopBrowserPool()
    provider = create_provider_from_profile(
        {
            "kind": "cloakbrowser",
            "connectionMode": "launch",
            "executablePath": str(fake_exe),
            "userDataDir": str(data_dir / "profiles" / "cloak-profile-01"),
            "headless": True,
            "fingerprintConfig": {"seedMode": "random_per_run", "geoipMode": "off", "webrtcMode": "off"},
        },
        pool=pool,
        data_dir=data_dir,
    )

    from geefox_actuator.node_manager import NodeManagerStore

    nm = NodeManagerStore(data_dir / "nm")
    nm.set_runtime_status_provider(lambda: {"cloakbrowserInstalled": True, "cloakbrowserActive": True})
    nm.set_package_enabled("builtin.cloakbrowser", True)

    async def _scenario() -> None:
        # 1) Pause & Resume inside DesktopTaskRunner running cloak.swarm_pool
        wf_pause = {
            "id": "wf_desk_pause",
            "name": "Desktop Pause",
            "nodes": [
                {"id": "start", "slug": "start", "type": "flow.start", "label": "Start", "config": {"browserMode": "lazy"}},
                {
                    "id": "swarm1",
                    "slug": "swarm1",
                    "type": "cloak.swarm_pool",
                    "label": "Swarm",
                    "config": {"dispatchMode": "worker_pool", "items": [1, 2, 3, 4], "concurrency": 2},
                },
                {
                    "id": "py1",
                    "slug": "py1",
                    "type": "code.script",
                    "label": "Step",
                    "parentId": "swarm1",
                    "config": {
                        "runtime": "purePython",
                        "code": "import asyncio\nasync def run(ctx):\n    await asyncio.sleep(0.05)\n    return {'v': ctx.vars['$swarm']['item']}\n",
                    },
                },
            ],
            "edges": [{"id": "e1", "source": "start", "target": "swarm1"}],
        }
        exec_p = TaskExecution(record={"runId": "r_pause"}, request={})
        exec_p.can_run.set()
        pause_ack = asyncio.Event()
        exec_p.on_pause_reached = pause_ack.set
        runner_p = DesktopTaskRunner(exec_p, node_manager=nm, capture_step_frames=False)
        sess_p = BrowserSession(provider=provider, artifact_dir=data_dir / "art_p")
        task_p = asyncio.create_task(runner_p.run(wf_pause, session=sess_p))

        await asyncio.sleep(0.03)
        exec_p.can_run.clear()
        exec_p.acknowledge_pause()
        await asyncio.wait_for(pause_ack.wait(), timeout=3.0)
        assert exec_p.active_steps == 0
        exec_p.can_run.set()

        res_p = await asyncio.wait_for(task_p, timeout=5.0)
        assert res_p.status == "completed", res_p.error
        await sess_p.close()
        assert len(pool._isolated) == 0
        eph_root = data_dir / "ephemeral-profiles"
        assert not (eph_root.exists() and any(eph_root.iterdir()))

        # 2) Stop / Cancel mid-run leaves zero _isolated and zero ephemeral-profiles dirs
        wf_stop = {
            "id": "wf_desk_stop",
            "name": "Desktop Stop",
            "nodes": [
                {"id": "start", "slug": "start", "type": "flow.start", "label": "Start", "config": {"browserMode": "lazy"}},
                {
                    "id": "swarm1",
                    "slug": "swarm1",
                    "type": "cloak.swarm_pool",
                    "label": "Swarm",
                    "config": {"dispatchMode": "multi_identity", "instanceCount": 3, "concurrency": 3},
                },
                {
                    "id": "py1",
                    "slug": "py1",
                    "type": "code.script",
                    "label": "Hang",
                    "parentId": "swarm1",
                    "config": {
                        "runtime": "purePython",
                        "code": "import asyncio\nasync def run(ctx):\n    await asyncio.sleep(10)\n    return {'ok': True}\n",
                    },
                },
            ],
            "edges": [{"id": "e1", "source": "start", "target": "swarm1"}],
        }
        exec_s = TaskExecution(record={"runId": "r_stop"}, request={})
        exec_s.can_run.set()
        runner_s = DesktopTaskRunner(exec_s, node_manager=nm, capture_step_frames=False)
        sess_s = BrowserSession(provider=provider, artifact_dir=data_dir / "art_s")
        task_s = asyncio.create_task(runner_s.run(wf_stop, session=sess_s))
        while len(pool._isolated) < 3:
            await asyncio.sleep(0.01)
        runner_s.request_stop()
        task_s.cancel()
        res_s = await asyncio.wait_for(task_s, timeout=5.0)
        assert res_s.status == "stopped"
        await sess_s.close()
        assert len(pool._isolated) == 0
        assert not (eph_root.exists() and any(eph_root.iterdir()))

    asyncio.run(_scenario())


def test_db_connection_exit_propagates_commit_error_and_preserves_original_error_on_rollback_fail() -> None:
    from backend.db_adapter import DBConnection

    class _FakeRawConn:
        def __init__(self, *, commit_exc=None, rollback_exc=None) -> None:
            self.commit_exc = commit_exc
            self.rollback_exc = rollback_exc
            self.rolled_back = False

        def commit(self) -> None:
            if self.commit_exc is not None:
                raise self.commit_exc

        def rollback(self) -> None:
            self.rolled_back = True
            if self.rollback_exc is not None:
                raise self.rollback_exc

    with pytest.raises(RuntimeError, match="disk I/O error"):
        with DBConnection(_FakeRawConn(commit_exc=RuntimeError("disk I/O error")), engine="sqlite"):
            pass

    raw_rb = _FakeRawConn(rollback_exc=RuntimeError("rollback boom"))
    with pytest.raises(ValueError, match="original failure"):
        with DBConnection(raw_rb, engine="sqlite"):
            raise ValueError("original failure")
    assert raw_rb.rolled_back is True


def test_mysql_remote_connection_uses_verified_ssl_context(monkeypatch) -> None:
    import ssl
    import types
    from backend.db_adapter import _open_remote_connection

    captured_kwargs: dict[str, object] = {}

    def _fake_connect(**kwargs):
        captured_kwargs.update(kwargs)
        return SimpleNamespace(close=lambda: None)

    fake_pymysql = types.ModuleType("pymysql")
    fake_pymysql.connect = _fake_connect  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "pymysql", fake_pymysql)

    _open_remote_connection(
        {
            "engine": "mysql",
            "host": "db.example.com",
            "port": 3306,
            "database": "dscrawler",
            "username": "gf",
            "password": "pw",
            "ssl": True,
        }
    )
    ssl_ctx = captured_kwargs.get("ssl")
    assert isinstance(ssl_ctx, ssl.SSLContext)
    assert ssl_ctx.verify_mode == ssl.CERT_REQUIRED
    assert ssl_ctx.check_hostname is True


def test_desktop_scheduler_loop_survives_transient_error_and_isolates_failing_schedule(tmp_path: Path) -> None:
    from datetime import datetime, timezone
    from backend.scheduler import DesktopScheduler

    class _FakeQueue:
        def __init__(self) -> None:
            self.accepting = True
            self.kicked = 0

        def kick(self) -> None:
            self.kicked += 1

    store = DesktopStore(tmp_path / "sched_resilience")
    queue = _FakeQueue()
    sched = DesktopScheduler(store=store, queue=queue, browsers=SimpleNamespace(), max_sleep_sec=1.0)  # type: ignore[arg-type]

    # 1. _loop recovers from a transient exception in _dispatch_due_once instead of terminating permanently
    calls = 0
    recovered_event: asyncio.Event | None = None

    def _flaky_dispatch(*, now=None, kick: bool = True) -> int:
        nonlocal calls
        calls += 1
        if calls == 1:
            raise RuntimeError("transient db blip")
        if recovered_event is not None:
            recovered_event.set()
        sched._stopping = True
        return 0

    sched._dispatch_due_once = _flaky_dispatch  # type: ignore[method-assign]

    async def _run_loop_recovery() -> None:
        nonlocal recovered_event
        recovered_event = asyncio.Event()
        sched._stopping = False
        task = asyncio.create_task(sched._loop())
        await asyncio.sleep(0.05)
        assert not task.done()
        sched._wakeup.set()
        await asyncio.wait_for(recovered_event.wait(), timeout=3.0)
        await asyncio.wait_for(task, timeout=3.0)

    asyncio.run(_run_loop_recovery())
    assert calls >= 2

    # 2. _dispatch_due_once isolates an unexpected error on one schedule so others still dispatch
    class _StubStore:
        def __init__(self) -> None:
            self.enqueued: list[str] = []

        def scheduler_settings(self) -> dict:
            return {"detectSleepWakeMisfire": False}

        def list_due_schedules(self, _now_iso: str) -> list[dict]:
            return [
                {
                    "id": "sch_bad",
                    "name": "Bad",
                    "ruleId": "r_bad",
                    "mode": "interval",
                    "config": {"every": 5, "unit": "minutes"},
                    "overlapPolicy": "queue",
                },
                {
                    "id": "sch_good",
                    "name": "Good",
                    "ruleId": "r_good",
                    "mode": "interval",
                    "config": {"every": 5, "unit": "minutes"},
                    "overlapPolicy": "queue",
                },
            ]

        def has_active_run_for_schedule(self, _sid: str) -> bool:
            return False

        def get_earliest_next_run_at(self):
            return None

    stub_store = _StubStore()
    sched2 = DesktopScheduler(store=stub_store, queue=queue, browsers=SimpleNamespace(), max_sleep_sec=1.0)  # type: ignore[arg-type]

    def _enqueue_side_effect(sch: dict, *, advance_schedule: bool, now=None, kick: bool = False):
        if sch["id"] == "sch_bad":
            raise RuntimeError("corrupted rule payload")
        stub_store.enqueued.append(sch["id"])
        return {"runId": "run_ok"}

    sched2._enqueue_schedule_run = _enqueue_side_effect  # type: ignore[method-assign]
    dispatched = sched2._dispatch_due_once(now=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc), kick=False)
    assert dispatched == 1
    assert stub_store.enqueued == ["sch_good"]


def test_desktop_editor_runtime_forwards_fail_if_busy_kwargs(tmp_path: Path) -> None:
    app = create_desktop_app(data_dir=tmp_path)
    fast_wf = {
        "version": "1.0",
        "id": "wf_busy_check",
        "name": "Fast Busy Check",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
        ],
        "edges": [],
    }
    with TestClient(app) as client:
        active_res = client.get("/api/actuator/sessions/busy_check/active-run")
        assert active_res.status_code == 200
        assert active_res.json()["hasActiveRun"] is False

        inspect_res = client.post(
            "/api/actuator/sessions/busy_check/inspect-api",
            json={},
            headers={"X-Geefox-Fail-If-Busy": "1"},
        )
        assert inspect_res.status_code == 200, inspect_res.text

        run_res = client.post(
            "/api/actuator/runs",
            json={
                "workflow": fast_wf,
                "sessionId": "busy_check",
                "failIfBusy": True,
                "captureStepFrames": False,
            },
        )
        assert run_res.status_code == 200, run_res.text
        assert run_res.json()["status"] == "completed"
