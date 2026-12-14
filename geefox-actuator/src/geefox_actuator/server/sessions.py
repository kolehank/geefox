"""Browser lifetime for HTTP operations, Agent turns and the visible preview."""

from __future__ import annotations

import asyncio
import os
import time
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fastapi import WebSocket

from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.debug import CHECKPOINT_TTL_SECONDS, StepCheckpoint
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.engine.step_context import StepHistory
from geefox_actuator.models.events import utc_now_iso

LEASE_SECONDS = 45


def workflow_session_id(workspace_id: str, workflow_id: str) -> str:
    return f"{workspace_id}_{workflow_id.encode().hex()}"


class SessionBusyError(RuntimeError):
    """Raised when a session is actively executing another workflow run."""

    def __init__(self, active_run: dict[str, Any] | None = None) -> None:
        self.active_run = active_run
        run_info = active_run or {}
        req_id = str(run_info.get("requestId") or "").strip()
        node_desc = str(
            run_info.get("currentNodeLabel")
            or run_info.get("currentNodeSlug")
            or run_info.get("currentNodeId")
            or ""
        ).strip()
        elapsed_sec = round(float(run_info.get("elapsedMs") or 0) / 1000.0, 1)
        parts = [f"当前浏览器会话已有流程运行中（requestId={req_id or 'unknown'}"]
        if node_desc:
            parts.append(f"当前节点：{node_desc}")
        if run_info.get("awaitingHuman"):
            parts.append("正在等待人工介入")
        parts.append(f"已运行 {elapsed_sec}s")
        self.message = "，".join(parts) + "）。"
        super().__init__(self.message)


@dataclass
class ActiveRunRecord:
    """Tracks a live workflow execution bound to a request ID and optional browser session."""

    request_id: str
    session_id: str | None
    workflow_id: str
    workflow_name: str
    source: str
    started_at: str
    started_monotonic: float
    runner: ActuatorRunner
    task: asyncio.Task[Any]
    run_id: str | None = None
    current_node_id: str | None = None
    current_node_slug: str | None = None
    current_node_label: str | None = None
    awaiting_human: bool = False
    checkpoint_id: str | None = None
    checkpoint_title: str | None = None
    stopping: bool = False
    finished_event: asyncio.Event = field(default_factory=asyncio.Event)

    def to_summary(self) -> dict[str, Any]:
        return {
            "requestId": self.request_id,
            "runId": self.run_id,
            "sessionId": self.session_id,
            "workflowId": self.workflow_id,
            "workflowName": self.workflow_name,
            "source": self.source,
            "startedAt": self.started_at,
            "elapsedMs": round(max(0.0, time.monotonic() - self.started_monotonic) * 1000, 1),
            "currentNodeId": self.current_node_id,
            "currentNodeSlug": self.current_node_slug,
            "currentNodeLabel": self.current_node_label,
            "awaitingHuman": self.awaiting_human,
            "checkpointId": self.checkpoint_id,
            "checkpointTitle": self.checkpoint_title,
            "stopping": self.stopping,
        }


@dataclass
class SessionActivity:
    pending: int = 0
    idle_until: float = 0
    disconnected_until: float | None = None
    debug_until: float = 0
    leases: dict[str, float] = field(default_factory=dict)


class SessionHub:
    def __init__(self, artifact_dir: str = "artifacts") -> None:
        self.artifact_dir = Path(artifact_dir).resolve()
        self.artifact_dir.mkdir(parents=True, exist_ok=True)
        self.sessions: dict[str, BrowserSession] = {}
        self.runners: dict[str, tuple[ActuatorRunner, asyncio.Task]] = {}
        self.active_runs: dict[str, ActiveRunRecord] = {}
        self.checkpoints: dict[str, dict[str, StepCheckpoint]] = {}
        self.human_checkpoints: dict[str, tuple[asyncio.Event, dict[str, Any]]] = {}
        self.step_histories: dict[str, StepHistory] = {}
        self.ws_subscribers: dict[str, set[WebSocket]] = {}
        self.activity: dict[str, SessionActivity] = {}
        self.idle_seconds = float(os.getenv("DSCRAWLER_BROWSER_IDLE_SECONDS", "900"))
        self.disconnect_seconds = float(os.getenv("DSCRAWLER_BROWSER_DISCONNECT_SECONDS", "90"))
        self.lock = asyncio.Lock()
        self.closing: set[asyncio.Task] = set()

    def resolve_human_checkpoint(
        self,
        checkpoint_id: str,
        *,
        action: str = "resume",
        user_inputs: dict[str, Any] | None = None,
    ) -> bool:
        entry = self.human_checkpoints.get(checkpoint_id)
        if entry is None:
            return False
        event, payload = entry
        payload["action"] = action
        payload["userInputs"] = dict(user_inputs or {})
        event.set()
        return True

    def register_run(self, record: ActiveRunRecord) -> None:
        self.runners[record.request_id] = (record.runner, record.task)
        self.active_runs[record.request_id] = record

    def unregister_run(self, request_id: str) -> None:
        self.runners.pop(request_id, None)
        record = self.active_runs.pop(request_id, None)
        if record is not None:
            record.finished_event.set()

    def get_active_run_for_session(
        self,
        session_id: str,
        *,
        exclude_request_id: str | None = None,
    ) -> ActiveRunRecord | None:
        for rec in list(self.active_runs.values()):
            if (
                rec.session_id == session_id
                and rec.request_id != exclude_request_id
                and not rec.finished_event.is_set()
                and not rec.task.done()
            ):
                return rec
        return None

    def request_stop_run(self, request_id: str) -> bool:
        record = self.active_runs.get(request_id)
        entry = self.runners.get(request_id)
        if record is None and entry is None:
            return False
        if record is not None:
            record.stopping = True
            if record.checkpoint_id:
                self.resolve_human_checkpoint(record.checkpoint_id, action="cancel")
            runner, task = record.runner, record.task
        else:
            assert entry is not None
            runner, task = entry
        runner.request_stop()
        if not task.cancelling() and not task.done():
            task.cancel()
        return True

    async def stop_session_active_run(
        self,
        session_id: str,
        *,
        request_id: str | None = None,
        wait_timeout: float = 5.0,
    ) -> dict[str, Any]:
        sess = self.sessions.get(session_id)
        record: ActiveRunRecord | None
        if request_id:
            cand = self.active_runs.get(request_id)
            if (
                cand is not None
                and cand.session_id == session_id
                and not cand.finished_event.is_set()
                and not cand.task.done()
            ):
                record = cand
            else:
                record = None
        else:
            record = self.get_active_run_for_session(session_id)

        if record is None:
            return {
                "ok": True,
                "stopped": False,
                "hadActiveRun": False,
                "lockReleased": sess is None or not sess.execution_lock.locked(),
                "stoppedRun": None,
                "activeRun": None,
            }

        before = record.to_summary()
        self.request_stop_run(record.request_id)
        deadline = time.monotonic() + max(0.2, wait_timeout)
        remaining_timeout = max(0.0, deadline - time.monotonic())
        with suppress(TimeoutError):
            await asyncio.wait_for(record.finished_event.wait(), timeout=remaining_timeout)

        sess = self.sessions.get(session_id)
        while sess is not None and sess.execution_lock.locked() and time.monotonic() < deadline:
            await asyncio.sleep(0.02)

        remaining = self.get_active_run_for_session(session_id)
        lock_released = sess is None or not sess.execution_lock.locked()
        return {
            "ok": remaining is None and lock_released,
            "stopped": True,
            "hadActiveRun": True,
            "lockReleased": lock_released,
            "stoppedRun": before,
            "activeRun": remaining.to_summary() if remaining is not None else None,
        }

    @asynccontextmanager
    async def use(
        self,
        session_id: str | None,
        *,
        headless: bool = True,
        create: bool = True,
        fail_if_busy: bool = False,
        exclude_request_id: str | None = None,
    ):
        async with self.lock:
            if fail_if_busy and session_id:
                active = self.get_active_run_for_session(
                    session_id,
                    exclude_request_id=exclude_request_id,
                )
                if active is not None:
                    raise SessionBusyError(active.to_summary())
            session = self.sessions.get(session_id) if session_id else None
            if session is None and create:
                session = BrowserSession(session_id=session_id, headless=headless, artifact_dir=self.artifact_dir)
                self.sessions[session.session_id] = session
            if session is not None:
                activity = self.activity.setdefault(session.session_id, SessionActivity())
                activity.pending += 1

        if session is None:
            yield None
            return
        try:
            if fail_if_busy and session.execution_lock.locked():
                active = (
                    self.get_active_run_for_session(session_id, exclude_request_id=exclude_request_id)
                    if session_id
                    else None
                )
                if active is not None:
                    raise SessionBusyError(active.to_summary())
            async with session.execution_lock:
                yield session
        finally:
            # No suspension between the count and deadline updates.
            activity.pending -= 1
            activity.idle_until = time.monotonic() + self.idle_seconds

    @asynccontextmanager
    async def use_for_preview(self, session_id: str | None, *, headless: bool = True, create: bool = True):
        """Allow live preview interactions while the active workflow pauses at a human checkpoint."""
        awaiting = False
        session: BrowserSession | None = None
        activity: SessionActivity | None = None
        async with self.lock:
            session = self.sessions.get(session_id) if session_id else None
            if session is not None and session.awaiting_human:
                awaiting = True
                activity = self.activity.setdefault(session.session_id, SessionActivity())
                activity.pending += 1

        if awaiting and session is not None and activity is not None:
            try:
                async with session.preview_lock:
                    yield session
            finally:
                activity.pending -= 1
                activity.idle_until = time.monotonic() + self.idle_seconds
            return

        async with self.use(session_id, headless=headless, create=create) as regular_session:
            yield regular_session

    async def set_lease(self, session_id: str, lease: str, active: bool) -> None:
        async with self.lock:
            if active:
                activity = self.activity.setdefault(session_id, SessionActivity())
                activity.leases[lease] = time.monotonic() + LEASE_SECONDS
            else:
                activity = self.activity.get(session_id)
                if activity and activity.leases.pop(lease, None) is not None:
                    activity.idle_until = time.monotonic() + self.idle_seconds

    def retain_checkpoint(self, session_id: str) -> None:
        self.activity[session_id].debug_until = time.monotonic() + CHECKPOINT_TTL_SECONDS

    def subscribe(self, session_id: str, ws: WebSocket) -> None:
        self.ws_subscribers.setdefault(session_id, set()).add(ws)
        if activity := self.activity.get(session_id):
            activity.disconnected_until = None

    def unsubscribe(self, session_id: str, ws: WebSocket, *, switched_workflow: bool = False) -> None:
        if subscribers := self.ws_subscribers.get(session_id):
            subscribers.discard(ws)
            if not subscribers:
                self.ws_subscribers.pop(session_id)
                if not switched_workflow and (activity := self.activity.get(session_id)):
                    activity.disconnected_until = time.monotonic() + self.disconnect_seconds

    async def broadcast(self, session_id: str, payload: dict[str, Any]) -> None:
        for ws in list(self.ws_subscribers.get(session_id, ())):
            try:
                await ws.send_json(payload)
            except Exception:
                self.unsubscribe(session_id, ws)

    async def _close(self, session: BrowserSession) -> None:
        await session.close()
        await self.broadcast(session.session_id, {"event": "browser.reclaimed", "sessionId": session.session_id,
                                                  "generation": session.generation})

    def _retire(self, session_id: str) -> asyncio.Task | None:
        self.checkpoints.pop(session_id, None)
        self.step_histories.pop(session_id, None)
        self.activity.pop(session_id, None)
        if session := self.sessions.pop(session_id, None):
            task = asyncio.create_task(self._close(session))
            self.closing.add(task)
            task.add_done_callback(self.closing.discard)
            return task
        return None

    async def delete(self, session_id: str) -> bool:
        async with self.lock:
            activity = self.activity.get(session_id)
            if activity and (activity.pending or any(t > time.monotonic() for t in activity.leases.values())):
                return False
            task = self._retire(session_id)
        if task:
            await asyncio.shield(task)
        return True

    async def reclaim_idle(self) -> None:
        now = time.monotonic()
        async with self.lock:
            for sid, activity in list(self.activity.items()):
                activity.leases = {lease: until for lease, until in activity.leases.items() if until > now}
                if activity.pending or activity.leases:
                    continue
                idle_until = min(activity.idle_until, activity.disconnected_until) if activity.disconnected_until is not None else activity.idle_until
                if sid not in self.sessions or now >= max(idle_until, activity.debug_until):
                    self._retire(sid)

    async def sweep(self) -> None:
        while True:
            await asyncio.sleep(5)
            await self.reclaim_idle()

    async def close_all(self) -> None:
        async with self.lock:
            for sid in list(self.activity):
                self._retire(sid)
        await asyncio.gather(*self.closing, return_exceptions=True)
