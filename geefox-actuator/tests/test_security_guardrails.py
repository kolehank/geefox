"""Security guardrail tests: local file confinement and untrusted-template execution gate."""

from __future__ import annotations

from pathlib import Path

import pytest

from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.engine.nodes.data_nodes import _load_artifact_or_file
from geefox_actuator.browser.session import ArtifactStore
from geefox_actuator.models.ir import GFlowWorkflow


def _node(node_id: str, node_type: str, slug: str, config: dict) -> dict:
    return {
        "id": node_id,
        "slug": slug,
        "type": node_type,
        "label": slug,
        "position": {"x": 0, "y": 0},
        "config": config,
        "policy": {"timeoutMs": 5000, "retryCount": 0, "retryBackoffMs": 100, "onError": "fail"},
    }


def _workflow(nodes: list[dict], *, template: bool = False) -> GFlowWorkflow:
    data = {
        "version": "1.0",
        "id": "guardrail_probe",
        "name": "probe",
        "description": "",
        "inputs": [],
        "stateSchema": [],
        "nodes": nodes,
        "edges": [
            {"id": "e1", "source": "s", "target": nodes[-1]["id"], "sourceHandle": "out", "targetHandle": "in"}
        ],
    }
    if template:
        data["templateSetup"] = True
    return GFlowWorkflow.model_validate(data)


def test_local_file_read_outside_authorized_roots_is_rejected(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    artifacts = ArtifactStore(tmp_path / "artifacts")
    outside = tmp_path / "outside" / "secret.txt"
    outside.parent.mkdir(parents=True)
    outside.write_text("secret", encoding="utf-8")
    monkeypatch.delenv("DSCRAWLER_LOCAL_FILE_ROOTS", raising=False)
    with pytest.raises(ValueError, match="授权目录"):
        _load_artifact_or_file(str(outside), artifacts)

    # Files inside the artifact root remain readable.
    inside = artifacts.root_dir / "allowed.txt"
    inside.write_text("ok", encoding="utf-8")
    name, data, _ = _load_artifact_or_file(str(inside), artifacts)
    assert name == "allowed.txt" and data == b"ok"

    # An explicit root allowlist re-enables reading from that directory.
    monkeypatch.setenv("DSCRAWLER_LOCAL_FILE_ROOTS", str(outside.parent))
    name, data, _ = _load_artifact_or_file(str(outside), artifacts)
    assert name == "secret.txt" and data == b"secret"


def test_imported_template_cannot_run_unsafe_nodes_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DSCRAWLER_ALLOW_TEMPLATE_UNSAFE_NODES", raising=False)
    runner = ActuatorRunner(node_manager=None)
    workflow = _workflow(
        [
            _node("s", "flow.start", "start", {}),
            _node("c", "code.script", "code", {"runtime": "purePython", "code": "def run(ctx):\n    return {}\n"}),
        ],
        template=True,
    )
    with pytest.raises(ValueError, match="模板工作流默认禁止运行高风险节点"):
        runner._check_nodes_availability(runner._compile(workflow))

    # Explicit opt-in restores execution for trusted local operators.
    monkeypatch.setenv("DSCRAWLER_ALLOW_TEMPLATE_UNSAFE_NODES", "1")
    runner._check_nodes_availability(runner._compile(workflow))


def test_imported_template_cannot_read_local_files_via_doc_parse(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DSCRAWLER_ALLOW_TEMPLATE_UNSAFE_NODES", raising=False)
    runner = ActuatorRunner(node_manager=None)
    workflow = _workflow(
        [
            _node("s", "flow.start", "start", {}),
            _node("d", "doc.parse", "parse", {"sourceType": "file", "filePath": "/etc/hosts"}),
        ],
        template=True,
    )
    with pytest.raises(ValueError, match="doc.parse"):
        runner._check_nodes_availability(runner._compile(workflow))

    # Non-template workflows generated locally are not affected by this gate.
    local_workflow = _workflow(
        [
            _node("s", "flow.start", "start", {}),
            _node("c", "code.script", "code", {"runtime": "purePython", "code": "def run(ctx):\n    return {}\n"}),
        ]
    )
    runner._check_nodes_availability(runner._compile(local_workflow))


def test_runs_stream_cancels_background_work_when_client_disconnects(tmp_path: Path) -> None:
    import time

    from fastapi.testclient import TestClient

    from geefox_actuator.server.app import create_actuator_app

    workflow = {
        "version": "1.0",
        "id": "stream_cancel_probe",
        "name": "probe",
        "description": "",
        "inputs": [],
        "stateSchema": [],
        "nodes": [
            _node("s", "flow.start", "start", {}),
            _node("c", "code.script", "code", {"runtime": "purePython", "code": "import time\ndef run(ctx):\n    time.sleep(3)\n    return {'ok': True}\n"}),
        ],
        "edges": [{"id": "e1", "source": "s", "target": "c", "sourceHandle": "out", "targetHandle": "in"}],
    }
    app = create_actuator_app(str(tmp_path / "app"))
    with TestClient(app) as client:
        with client.stream("POST", "/runs/stream", json={"workflow": workflow}) as resp:
            assert resp.status_code == 200
            for line in resp.iter_lines():
                if line.strip():
                    break
        # Disconnecting must cancel the workflow long before the 3s script ends.
        deadline = time.monotonic() + 1.5
        while time.monotonic() < deadline and app.state.hub.active_runs:
            time.sleep(0.05)
        assert app.state.hub.active_runs == {}


def test_captured_api_bodies_are_redacted_and_bounded() -> None:
    from geefox_actuator.browser.session import (
        _MAX_CAPTURED_RESPONSE_BYTES,
        _MAX_CAPTURED_TEXT_CHARS,
        _redact_captured_text,
        _redact_json_obj,
    )

    text = _redact_captured_text("callback?token=abc123&api_key=leakme Bearer eyJhbGciOi.payload")
    assert "abc123" not in text and "leakme" not in text and "eyJhbGciOi" not in text
    assert "token=[redacted]" in text
    assert "[redacted]" in text

    redacted = _redact_json_obj({"access_token": "secret", "nested": {"password": "pw", "ok": 1}})
    assert redacted["access_token"] == "[redacted]"
    assert redacted["nested"]["password"] == "[redacted]"
    assert redacted["nested"]["ok"] == 1

    long_text = "x" * (_MAX_CAPTURED_TEXT_CHARS + 500)
    assert len(_redact_captured_text(long_text)) == _MAX_CAPTURED_TEXT_CHARS
    assert _MAX_CAPTURED_RESPONSE_BYTES == 512 * 1024
