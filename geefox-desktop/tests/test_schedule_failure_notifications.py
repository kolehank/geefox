import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import smtplib
import sys
from threading import Thread
from time import monotonic, sleep
from unittest.mock import MagicMock, Mock

import httpx
import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
for path in (ROOT / "geefox-desktop", ROOT / "geefox-actuator/src", ROOT / "geefox-agent/src"):
    sys.path.insert(0, str(path))

from backend.server import create_desktop_app
from backend import scheduler
from backend.store import DesktopStore
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.models.events import WorkflowRunResult
from geefox_actuator.node_manager import NodeManagerStore


@pytest.fixture
def webhook():
    deliveries = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            deliveries.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(403 if self.path.startswith("/forbidden") else 200)
            self.end_headers()
            if self.path == "/reject":
                self.wfile.write(b'{"errcode":1,"errmsg":"sensitive response"}')
            elif self.path.startswith("/robot"):
                self.wfile.write(b'{"errcode":0,"code":0}')
            else:
                self.wfile.write(b'{"ok":true}')

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", deliveries
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def wait_for_notices(client, run_id, statuses):
    task = {}
    deadline = monotonic() + 10
    while monotonic() < deadline:
        task = client.get(f"/desktop/tasks/{run_id}").json()
        if [notice["status"] for notice in task["failureNotifications"]] == statuses:
            return task
        sleep(.03)
    pytest.fail(f"Unexpected notification states: {task.get('failureNotifications')}")


@pytest.fixture
def failed_workflow(monkeypatch):
    async def run(_runner, workflow, **_kw):
        return WorkflowRunResult(runId="internal", workflowId=workflow["id"], status="failed", durationMs=1,
                                 error="collector failed token=hidden")

    monkeypatch.setattr(ActuatorRunner, "run", run)


def test_schedule_notification_lifecycle(tmp_path, webhook, monkeypatch, failed_workflow):
    origin, deliveries = webhook
    app = create_desktop_app(data_dir=tmp_path)
    manager = app.state.node_manager
    for pid, provider, path in (("one", "wecom", "/reject"), ("two", "webhook", "/accept")):
        manager.save_profile("net.notify", pid, name=pid.upper(), values={"provider": provider, "webhookUrl": origin + path})

    with TestClient(app) as client:
        body = {"name": "每日收集", "enabled": False, "ruleId": "rule_hn_hot", "mode": "cron",
                "config": {"expression": "0 9 * * *"}, "runtimeId": "rt_local_chrome"}
        result = client.post("/desktop/schedules", json=body)
        assert result.status_code == 201, result.text
        assert result.json()["failureNotifyProfileIds"] == []
        schedule = "/desktop/schedules/" + result.json()["id"]
        assert client.put(schedule, json={**body, "failureNotifyProfileIds": ["missing"]}).status_code == 422
        configured = client.put(schedule, json={**body, "failureNotifyProfileIds": ["one", "two", "one"]})
        assert configured.json()["failureNotifyProfileIds"] == ["one", "two"]
        assert client.put(schedule, json=body).json()["failureNotifyProfileIds"] == ["one", "two"]
        task_id = client.post(schedule + "/run-now").json()["task"]["runId"]
        task = wait_for_notices(client, task_id, ["failed", "sent"])
        assert task["status"] == "failed"
        assert [n["profileName"] for n in task["failureNotifications"]] == ["ONE", "TWO"]
        assert len(deliveries) == 2
        content = deliveries[1]["content"]
        assert task_id in content and "每日收集" in content and "collector failed" in content and "hidden" not in content

        # A deleted channel never silently uses the next/default profile.
        manager.delete_profile("net.notify", "two")
        next_id = client.post(schedule + "/run-now").json()["task"]["runId"]
        task = wait_for_notices(client, next_id, ["failed", "failed"])
        assert "已被删除" in task["failureNotifications"][1]["error"]
        assert len(deliveries) == 3
        client.put(schedule, json={**body, "failureNotifyProfileIds": ["one"]}).raise_for_status()
        unavailable = Mock()
        unavailable.validate.side_effect = ValueError("浏览器环境不可用")
        monkeypatch.setattr(scheduler, "create_provider_from_profile", lambda *_args, **_kwargs: unavailable)
        failed_id = client.post(schedule + "/run-now").json()["task"]["runId"]
        task = wait_for_notices(client, failed_id, ["failed"])
        assert "计划任务校验失败" in task["errorMessage"] and len(deliveries) == 4
        assert client.put(schedule, json={**body, "failureNotifyProfileIds": []}).json()["failureNotifyProfileIds"] == []


def test_recover_does_not_repeat_ambiguous_delivery(tmp_path):
    store = DesktopStore(tmp_path)
    rule = store.get_rule("rule_hn_hot")

    def create(run_id, source):
        store.create_task_run(run_id=run_id, rule_id=rule["id"], rule_name=rule["name"], runtime_id=rule["runtimeId"],
                              runtime_name=rule["runtimeName"], workflow_snapshot=rule["workflow"],
                              trigger_source=source, queued_request={"failureNotifyProfileIds": ["one", "two"]})
        store.claim_next_task(1)

    create("old", "schedule")
    store.recover_interrupted_tasks()
    assert store.claim_failure_notification()["profile_id"] == "one"
    store.recover_interrupted_tasks()
    assert [n["status"] for n in store.get_task("old")["failureNotifications"]] == ["unknown", "pending"]
    assert store.claim_failure_notification()["profile_id"] == "two"
    store.finish_failure_notification("old", "two", "sent")
    assert store.claim_failure_notification() is None

    for status, source in (("completed", "schedule"), ("stopped", "schedule"), ("failed", "manual")):
        create(status, source)
        store.finalize_task_run(status, rule_id=rule["id"], status=status, traces=[], datasets={}, duration_ms=1)
        assert store.claim_failure_notification() is None


def test_existing_webhook_address_is_preserved_as_secret(tmp_path):
    url = "https://example.invalid/robot/old-token"
    old = {"id": "old", "name": "Old", "isDefault": True, "values": {"provider": "webhook", "webhookUrl": url}}
    (tmp_path / "state.json").write_text(json.dumps({"profiles": {"net.notify": [old]}}), encoding="utf-8")
    manager = NodeManagerStore(tmp_path)
    assert url not in (tmp_path / "state.json").read_text(encoding="utf-8")
    masked = manager.list_masked_profiles("net.notify")[0]
    assert masked["valid"] and "webhookUrl" not in masked["values"]
    manager.save_profile("net.notify", "old", name="Renamed", values={**masked["values"], "webhookUrl": ""})
    assert manager.resolve_profile("net.notify", "old")["values"]["webhookUrl"] == url


def test_notification_test_send_webhook_channels_and_unsaved_changes(tmp_path, webhook):
    origin, deliveries = webhook
    app = create_desktop_app(data_dir=tmp_path)
    manager = app.state.node_manager
    manager.save_profile("net.notify", "office", name="Office", values={
        "provider": "feishu", "webhookUrl": origin + "/robot", "webhookSecret": "signing-secret",
    })
    endpoint = "/desktop/notification-profiles/test-send"
    with TestClient(app) as client:
        def send(body):
            response = client.post(endpoint, json=body)
            assert response.status_code == 200, response.text
            assert response.json() == {"ok": True}
            return deliveries[-1]

        title = "DsCrawler 任务失败测试"
        saved = send({"profileId": "office"})
        assert saved["msg_type"] == "text" and title in saved["content"]["text"] and saved["sign"]
        edited = send({"profileId": "office", "values": {"webhookUrl": ""}, "clearSecrets": ["webhookSecret"]})
        assert title in edited["content"]["text"] and "sign" not in edited
        for provider in ("dingtalk", "wecom", "webhook"):
            received = send({"values": {"provider": provider, "webhookUrl": origin + "/robot"}})
            if provider == "webhook":
                assert received["title"] == title and "测试通知" in received["content"]
            else:
                assert received["msgtype"] == "text" and title in received["text"]["content"]
        assert len(deliveries) == 5
        for bad, status in [
            ({"profileId": "gone", "values": {"webhookUrl": origin + "/robot"}}, 404),
            ({"profileId": "office", "clearSecrets": ["webhookUrl"]}, 422),
            ({"values": {"provider": "webhook", "webhookUrl": "ftp://localhost/drop"}}, 422),
            ({"values": {"provider": "typo", "webhookUrl": origin + "/robot"}}, 422),
        ]:
            assert client.post(endpoint, json=bad).status_code == status
        assert len(deliveries) == 5
        for path in ("/reject", "/forbidden/private-token"):
            result = client.post(endpoint, json={"profileId": "office", "values": {"webhookUrl": origin + path}})
            assert result.status_code == 502
            assert all(s not in result.text for s in ("private-token", "sensitive response", origin, "signing-secret"))
        assert len(deliveries) == 7
        saved_values = manager.resolve_profile("net.notify", "office")["values"]
        assert saved_values["webhookUrl"] == origin + "/robot" and saved_values["webhookSecret"] == "signing-secret"
        assert len(manager.list_masked_profiles("net.notify")) == 1
        assert app.state.desktop_store.list_tasks() == []


def test_notification_test_send_smtp_saved_and_draft(tmp_path, monkeypatch):
    app = create_desktop_app(data_dir=tmp_path)
    app.state.node_manager.save_profile("net.notify", "mail", name="Mail", values={
        "provider": "smtp", "smtpHost": "smtp.example.test", "smtpPort": 465,
        "smtpUser": "bot@example.test", "smtpPassword": "private-password", "smtpTo": "old@example.test",
    })
    smtp_ssl = MagicMock()
    monkeypatch.setattr(smtplib, "SMTP_SSL", smtp_ssl)
    session = smtp_ssl.return_value.__enter__.return_value
    session.send_message.return_value = {}
    with TestClient(app) as client:
        endpoint = "/desktop/notification-profiles/test-send"
        assert client.post(endpoint, json={"profileId": "mail", "values": {"smtpPort": -1}}).status_code == 422
        assert client.post(endpoint, json={"profileId": "mail", "clearSecrets": ["smtpPassword"]}).status_code == 422
        smtp_ssl.assert_not_called()
        result = client.post(endpoint, json={
            "profileId": "mail", "values": {"smtpPassword": "", "smtpTo": "new@example.test"},
        })
        assert result.json() == {"ok": True}
        session.login.assert_called_once_with("bot@example.test", "private-password")
        message = session.send_message.call_args.args[0]
        assert message["Subject"] == "DsCrawler 任务失败测试" and "测试通知" in message.get_content()
        assert message["To"] == "new@example.test"
        session.send_message.return_value = {"refused@example.test": (550, b"private mail server reply")}
        partial = client.post(endpoint, json={"profileId": "mail", "values": {"smtpTo": "ok@example.test,refused@example.test"}})
        assert partial.status_code == 502 and "部分收件人" in partial.json()["detail"]
        assert "refused@example.test" not in partial.text and "private mail server reply" not in partial.text
        session.login.side_effect = smtplib.SMTPAuthenticationError(535, b"private-password")
        failure = client.post(endpoint, json={"profileId": "mail"})
        assert failure.status_code == 502 and "535" in failure.text and "private-password" not in failure.text


@pytest.fixture
def tuitui_bot(monkeypatch):
    values = {"provider": "tuitui", "tuituiAppId": "123456", "tuituiSecret": "test-only-bot-secret",
              "tuituiGroupId": "90071992547409931"}
    messages, replies = [], []

    async def receive(_transport, request):
        assert request.method == "POST"
        assert str(request.url) == "https://im.live.360.cn:8282/robot/message/custom/send"
        assert request.headers["Authorization"] == f"Bearer {values['tuituiAppId']}-{values['tuituiSecret']}"
        assert request.headers["Content-Type"].startswith("application/json")
        message = json.loads(await request.aread())
        assert message["msgtype"] == "text"
        assert values["tuituiSecret"] not in json.dumps(message)
        messages.append(message)
        return replies.pop(0) if replies else httpx.Response(200, json={"errcode": 0})

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", receive)
    return values, messages, replies


def test_tuitui_test_notification(tmp_path, tuitui_bot):
    values, messages, replies = tuitui_bot
    app = create_desktop_app(data_dir=tmp_path)
    manager = app.state.node_manager
    endpoint = "/desktop/notification-profiles/test-send"
    with TestClient(app) as client:
        for key in ("tuituiAppId", "tuituiSecret", "tuituiGroupId"):
            assert client.post(endpoint, json={"values": {**values, key: ""}}).status_code == 422
        assert messages == []
        assert client.post(endpoint, json={"values": values}).json() == {"ok": True}
        assert manager.list_masked_profiles("net.notify") == []

        manager.save_profile("net.notify", "bot", name="推推告警", values=values)
        masked, = manager.list_masked_profiles("net.notify")
        assert masked["valid"] and "tuituiSecret" not in masked["values"]
        assert values["tuituiSecret"] not in manager.state_file.read_text(encoding="utf-8")
        assert client.post(endpoint, json={"profileId": "bot"}).json() == {"ok": True}
        edited = {"profileId": "bot", "values": {"tuituiSecret": "", "tuituiGroupId": "999"}}
        assert client.post(endpoint, json=edited).json() == {"ok": True}
        assert [m["togroups"] for m in messages] == [[values["tuituiGroupId"]], [values["tuituiGroupId"]], ["999"]]
        assert all("DsCrawler 任务失败测试" in m["text"]["content"] for m in messages)
        assert manager.resolve_profile("net.notify", "bot")["values"]["tuituiGroupId"] == values["tuituiGroupId"]

        for response in (
            httpx.Response(200, json={"errcode": 1, "errmsg": "private platform error"}),
            httpx.Response(200, json={"errcode": 0, "fails": [values["tuituiGroupId"]]}),
            httpx.Response(200, json={}),
            httpx.Response(403, text="private platform error"),
        ):
            replies.append(response)
            failure = client.post(endpoint, json={"profileId": "bot"})
            assert failure.status_code == 502
            assert all(s not in failure.text for s in (values["tuituiSecret"], values["tuituiGroupId"], "private platform error"))


def test_tuitui_scheduled_failure(tmp_path, tuitui_bot, failed_workflow):
    values, messages, replies = tuitui_bot
    app = create_desktop_app(data_dir=tmp_path)
    app.state.node_manager.save_profile("net.notify", "bot", name="推推告警", values=values)
    with TestClient(app) as client:
        body = {"name": "每日收集", "enabled": False, "ruleId": "rule_hn_hot", "mode": "cron",
                "config": {"expression": "0 9 * * *"}, "runtimeId": "rt_local_chrome", "failureNotifyProfileIds": ["bot"]}
        created = client.post("/desktop/schedules", json=body)
        assert created.status_code == 201, created.text
        run_now = f"/desktop/schedules/{created.json()['id']}/run-now"
        run_id = client.post(run_now).json()["task"]["runId"]
        task = wait_for_notices(client, run_id, ["sent"])
        assert task["status"] == "failed" and task["failureNotifications"][0]["profileName"] == "推推告警"
        message, = messages
        assert message["togroups"] == [values["tuituiGroupId"]]
        content = message["text"]["content"]
        assert all(s in content for s in ("DsCrawler 计划任务失败", run_id, "每日收集", "collector failed"))
        assert "hidden" not in content

        replies.append(httpx.Response(200, json={"errcode": 0, "fails": [values["tuituiGroupId"]]}))
        rejected_id = client.post(run_now).json()["task"]["runId"]
        task = wait_for_notices(client, rejected_id, ["failed"])
        error = task["failureNotifications"][0]["error"]
        assert error and values["tuituiSecret"] not in error and values["tuituiGroupId"] not in error
