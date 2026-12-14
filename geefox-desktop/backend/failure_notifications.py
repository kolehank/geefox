"""Deliver failure notifications after the scheduled run reaches its final state."""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from backend.store import DesktopStore
from geefox_actuator.engine.nodes.network_nodes import send_profile_notification

log = logging.getLogger(__name__)


def _notification_error(value: str) -> str:
    lines = str(value or "").splitlines()
    line = lines[0][:2000] if lines else ""
    line = re.sub(r"https?://\S+|data:\S+", "[地址]", line, flags=re.I)
    line = re.sub(r"(?:bearer|basic)\s+[\w./+=-]+", "[凭据]", line, flags=re.I)
    line = re.sub(r"""(?:authorization|set-cookie|cookie|password|api[_-]?key|secret|token)["']?\s*[:=].*""",
                  "[配置已隐藏]", line, flags=re.I)
    return line[:280]


class ScheduleFailureNotifier:
    def __init__(self, store: DesktopStore, node_manager: Any) -> None:
        self.store = store
        self.node_manager = node_manager
        self._wake = asyncio.Event()
        self._task: asyncio.Task[None] | None = None

    def wake(self) -> None:
        self._wake.set()
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._run())

    async def close(self) -> None:
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
            self._wake = asyncio.Event()

    async def _run(self) -> None:
        while True:
            await self._wake.wait()
            self._wake.clear()
            try:
                while notice := self.store.claim_failure_notification():
                    await self._deliver(notice)
            except Exception:
                log.exception("Could not process scheduled task notification records")
                await asyncio.sleep(5)
                self._wake.set()

    async def _deliver(self, notice: dict[str, Any]) -> None:
        run_id, profile_id = notice["run_id"], notice["profile_id"]
        name = None
        error = None
        try:
            profile = self.node_manager.resolve_profile("net.notify", profile_id)
            if profile["id"] != profile_id:
                raise ValueError("所选通知配置已删除。")
            name = profile["name"]
            reason = _notification_error(notice["error_message"]) or "执行失败"
            await send_profile_notification(
                profile["values"], "DsCrawler 计划任务失败",
                f"计划：{notice['schedule_name'] or notice['rule_name']}\n任务：{run_id}\n原因：{reason}",
                verify_receipt=True,
            )
            status = "sent"
        except asyncio.CancelledError:
            self.store.finish_failure_notification(run_id, profile_id, "unknown", name=name,
                                                   error="发送期间服务中断，送达状态未知。")
            raise
        except Exception as exc:
            status = "failed"
            error = _notification_error(str(exc)) or "通知投递失败。"
        self.store.finish_failure_notification(run_id, profile_id, status, name=name, error=error)
