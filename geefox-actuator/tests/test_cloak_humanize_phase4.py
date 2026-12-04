"""Tests for Phase 4 open-source humanize engine, interact.* integration, cloak.human_action, and node registration."""

from __future__ import annotations

import asyncio
import math
from pathlib import Path
import random
from typing import Any

import pytest

from geefox_actuator.browser import humanize as humanize_mod
from geefox_actuator.browser.humanize import (
    HUMANIZE_PROFILES,
    compute_fitts_duration,
    generate_bezier_path,
    plan_scroll_steps,
    resolve_session_humanize_preset,
    sample_key_delays,
    silent_sleep,
)
from geefox_actuator.browser.provider import BrowserProvider
from geefox_actuator.browser.session import BrowserSession
from geefox_actuator.engine.kernel import ActuatorRunner
from geefox_actuator.engine.nodes.cloak_nodes import CLOAK_ENGINE_REQUIRED_CODE
from geefox_actuator.engine.nodes.interact_nodes import (
    exec_interact_click,
    exec_interact_input,
    exec_interact_pointer,
    exec_interact_scroll_mouse,
)
from geefox_actuator.engine.scope import ExecutionScope
from geefox_actuator.models.ir import GFlowNode
from geefox_actuator.node_manager import NodeManagerStore
from geefox_actuator.protocol import load_node_specs


# ---------------------------------------------------------------------------
# Local fake Playwright & CloakBrowser test doubles
# ---------------------------------------------------------------------------


class _FakeMouse:
    def __init__(self) -> None:
        self.moves: list[tuple[float, float]] = []
        self.downs: list[str] = []
        self.ups: list[str] = []
        self.clicks: list[dict[str, Any]] = []
        self.wheels: list[tuple[float, float]] = []

    async def move(self, x: float, y: float) -> None:
        self.moves.append((float(x), float(y)))

    async def down(self, button: str = "left") -> None:
        self.downs.append(button)

    async def up(self, button: str = "left") -> None:
        self.ups.append(button)

    async def click(self, x: float, y: float, *, button: str = "left", click_count: int = 1) -> None:
        self.clicks.append({"x": float(x), "y": float(y), "button": button, "clickCount": click_count})

    async def wheel(self, dx: float, dy: float) -> None:
        self.wheels.append((float(dx), float(dy)))


class _FakeKeyboard:
    def __init__(self) -> None:
        self.events: list[tuple[str, str]] = []
        self.typed_buffer: list[str] = []

    async def down(self, key: str) -> None:
        self.events.append(("down", key))

    async def up(self, key: str) -> None:
        self.events.append(("up", key))

    async def press(self, key: str) -> None:
        self.events.append(("press", key))
        if key == "Backspace" and self.typed_buffer:
            self.typed_buffer.pop()
        elif key == "Enter":
            pass

    async def type(self, ch: str) -> None:
        self.events.append(("type", ch))
        self.typed_buffer.append(ch)

    async def insert_text(self, text: str) -> None:
        self.events.append(("insert_text", text))
        self.typed_buffer.append(text)


class _FakeLocator:
    def __init__(self, page: _FakeHumanPage, selector: str, box: dict[str, float]) -> None:
        self.page = page
        self.selector = selector
        self._box = dict(box)
        self.direct_clicks: list[dict[str, Any]] = []
        self.fills: list[str] = []
        self.clears: int = 0
        self.press_seqs: list[tuple[str, int]] = []
        self.presses: list[str] = []
        self.scrolls_into_view: int = 0
        self.hovers: int = 0
        self.drags: list[Any] = []

    @property
    def first(self) -> _FakeLocator:
        return self

    @property
    def last(self) -> _FakeLocator:
        return self

    def nth(self, _idx: int) -> _FakeLocator:
        return self

    async def count(self) -> int:
        return 1

    async def bounding_box(self, **_kwargs: Any) -> dict[str, float]:
        return dict(self._box)

    async def click(self, **kwargs: Any) -> None:
        self.direct_clicks.append(dict(kwargs))

    async def fill(self, text: str, **_kwargs: Any) -> None:
        self.fills.append(text)

    async def clear(self, **_kwargs: Any) -> None:
        self.clears += 1
        self.page.keyboard.typed_buffer.clear()

    async def press_sequentially(self, text: str, *, delay: int = 0, **_kwargs: Any) -> None:
        self.press_seqs.append((text, delay))

    async def press(self, key: str, **_kwargs: Any) -> None:
        self.presses.append(key)

    async def scroll_into_view_if_needed(self, **_kwargs: Any) -> None:
        self.scrolls_into_view += 1

    async def hover(self, **_kwargs: Any) -> None:
        self.hovers += 1

    async def drag_to(self, target: Any, **_kwargs: Any) -> None:
        self.drags.append(target)


class _FakeHumanPage:
    def __init__(self, context: Any = None) -> None:
        self.context = context
        self.url = "https://example.com/demo"
        self._closed = False
        self.viewport_size = {"width": 1280, "height": 720}
        self.mouse = _FakeMouse()
        self.keyboard = _FakeKeyboard()
        self.locators: dict[str, _FakeLocator] = {}
        self.eval_calls: list[str] = []
        self.wait_for_timeout_calls: int = 0
        self._scroll_heights = [2000, 2000]
        self._scroll_idx = 0

    def is_closed(self) -> bool:
        return self._closed

    async def close(self) -> None:
        self._closed = True

    def on(self, *_args: Any, **_kwargs: Any) -> None:
        return None

    def once(self, *_args: Any, **_kwargs: Any) -> None:
        return None

    def remove_listener(self, *_args: Any, **_kwargs: Any) -> None:
        return None

    def locator(self, selector: str) -> _FakeLocator:
        if selector not in self.locators:
            offset = len(self.locators) * 80
            self.locators[selector] = _FakeLocator(
                self,
                selector,
                {"x": 420.0 + offset, "y": 260.0 + offset, "width": 120.0, "height": 42.0},
            )
        return self.locators[selector]

    async def wait_for_timeout(self, ms: float) -> None:
        self.wait_for_timeout_calls += 1
        raise AssertionError("humanize / cloak.human_action must never call page.wait_for_timeout!")

    async def wait_for_load_state(self, *_args: Any, **_kwargs: Any) -> None:
        return None

    async def evaluate(self, script: str, arg: Any = None) -> Any:
        self.eval_calls.append(script)
        if "scrollHeight" in script:
            val = self._scroll_heights[min(self._scroll_idx, len(self._scroll_heights) - 1)]
            self._scroll_idx += 1
            return val
        return None

    async def set_viewport_size(self, viewport: dict[str, int]) -> None:
        self.viewport_size = dict(viewport)

    async def screenshot(self, **_kwargs: Any) -> bytes:
        return b""


class _FakeHumanContext:
    def __init__(self) -> None:
        self.pages: list[_FakeHumanPage] = []
        self.closed = False

    async def new_page(self) -> _FakeHumanPage:
        page = _FakeHumanPage(self)
        self.pages.append(page)
        return page

    async def close(self) -> None:
        self.closed = True


class _FakeCloakProvider(BrowserProvider):
    def __init__(self, *, kind: str = "cloakbrowser", fingerprint_config: dict[str, Any] | None = None) -> None:
        self.kind = kind
        self.fingerprint_config = dict(fingerprint_config or {})
        self.active_fingerprint: dict[str, Any] | None = {
            "seed": 54321,
            "platform": "windows",
            **(self.fingerprint_config),
        }
        self.ensure_started_calls = 0

    async def start(self) -> None:
        return None

    async def new_context(self, **_context_opts: Any) -> _FakeHumanContext:
        self.ensure_started_calls += 1
        return _FakeHumanContext()

    async def close_context(self, context: Any) -> None:
        await context.close()

    async def close(self) -> None:
        return None

    def spawn_isolated(
        self,
        *,
        fingerprint_config: dict[str, Any] | None = None,
        user_data_dir: str | None = None,
        force_ephemeral: bool = True,
        profile_name: str | None = None,
    ) -> _FakeCloakProvider:
        return _FakeCloakProvider(kind=self.kind, fingerprint_config=fingerprint_config or self.fingerprint_config)


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


def test_humanize_pure_math_fitts_bezier_key_delays_and_scroll() -> None:
    rng = random.Random(42)
    prof_def = HUMANIZE_PROFILES["default"]
    prof_care = HUMANIZE_PROFILES["careful"]

    d_short = compute_fitts_duration(40.0, 60.0, prof_def, rng=random.Random(1))
    d_long = compute_fitts_duration(900.0, 20.0, prof_def, rng=random.Random(1))
    d_care = compute_fitts_duration(900.0, 20.0, prof_care, rng=random.Random(1))
    assert prof_def.min_move_ms / 1000.0 <= d_short < d_long <= prof_def.max_move_ms / 1000.0
    assert d_care >= d_long

    start = (120.0, 140.0)
    end = (780.0, 520.0)
    path = generate_bezier_path(start, end, steps=24, jitter_px=1.5, overshoot=True, overshoot_px=14.0, rng=rng)
    assert len(path) >= 24
    assert path[-1] == end
    # Interior points deviate nonlinearly off straight line
    mid_x, mid_y = path[len(path) // 2]
    straight_y = start[1] + (end[1] - start[1]) * ((mid_x - start[0]) / (end[0] - start[0]))
    assert abs(mid_y - straight_y) > 0.5

    # Typo + self-correction reconstructs exact original text
    sample_text = "CloakBrowser stealth typing test 123, 测试中文输入!"
    events_with_typos = sample_key_delays(
        sample_text,
        HUMANIZE_PROFILES["careful"],
        allow_typos=True,
        rng=random.Random(7),
    )
    buf: list[str] = []
    for ev in events_with_typos:
        assert ev["delayMs"] > 0
        if ev["op"] == "backspace":
            buf.pop()
        else:
            buf.append(ev["char"])
    assert "".join(buf) == sample_text

    # Platform scroll planning preserves exact totals & macOS uses smaller step increments than Windows
    steps_win = plan_scroll_steps(20.0, 600.0, "windows", prof_def, rng=random.Random(3))
    steps_mac = plan_scroll_steps(20.0, 600.0, "macos", prof_def, rng=random.Random(3))
    assert len(steps_mac) > len(steps_win)
    assert math.isclose(sum(s["dx"] for s in steps_win), 20.0, abs_tol=1e-3)
    assert math.isclose(sum(s["dy"] for s in steps_win), 600.0, abs_tol=1e-3)
    assert math.isclose(sum(s["dy"] for s in steps_mac), 600.0, abs_tol=1e-3)


def test_humanize_preset_resolution_precedence() -> None:
    prov = _FakeCloakProvider(kind="cloakbrowser", fingerprint_config={"humanizePreset": "default"})
    sess = BrowserSession(provider=prov)
    sess.active_fingerprint = {"platform": "windows", "humanizePreset": "default"}

    # 1. Node override > session > fingerprint > extension default
    assert resolve_session_humanize_preset(sess, "careful") == "careful"
    assert resolve_session_humanize_preset(sess, "off") == "off"

    # 2. Session explicit preset beats fingerprint & extension default
    sess.humanize_preset = "careful"
    assert resolve_session_humanize_preset(sess, "inherit") == "careful"

    # 3. Fingerprint preset takes effect when session preset unset
    sess.humanize_preset = None
    assert resolve_session_humanize_preset(sess, "inherit") == "default"

    # 4. Extension defaultHumanizePreset applies when fingerprint preset is off/absent
    sess.active_fingerprint = {"platform": "windows", "humanizePreset": "off"}
    prov.fingerprint_config = {}
    sess.default_cloak_humanize_preset = "careful"
    assert resolve_session_humanize_preset(sess, "inherit") == "careful"

    # 5. Otherwise off unless fallback_if_off specified (cloak.human_action)
    sess.default_cloak_humanize_preset = "off"
    assert resolve_session_humanize_preset(sess, "inherit") == "off"
    assert resolve_session_humanize_preset(sess, "inherit", fallback_if_off="default") == "default"


def test_interact_nodes_off_fast_path_vs_humanized_path(monkeypatch: pytest.MonkeyPatch) -> None:
    recorded_sleeps: list[float] = []
    real_sleep = asyncio.sleep

    async def _fast_sleep(sec: float) -> None:
        recorded_sleeps.append(sec)
        await real_sleep(0)

    monkeypatch.setattr(humanize_mod.asyncio, "sleep", _fast_sleep)

    async def _run() -> None:
        # 1) Fast path when humanize == "off" (default)
        prov_off = _FakeCloakProvider(kind="playwright")
        sess_off = BrowserSession(provider=prov_off)
        page_off = await sess_off.ensure_started()
        scope = ExecutionScope()

        await exec_interact_click(
            GFlowNode(id="c1", slug="c1", type="interact.click", label="click", config={"locator": {"strategy": "css", "selector": "#btn"}}),
            sess_off,
            scope,
        )
        assert len(page_off.locators["#btn"].direct_clicks) == 1
        assert len(page_off.mouse.moves) == 0

        await exec_interact_input(
            GFlowNode(id="i1", slug="i1", type="interact.input", label="input", config={"locator": {"strategy": "css", "selector": "#inp"}, "mode": "fill", "text": "hello"}),
            sess_off,
            scope,
        )
        assert page_off.locators["#inp"].fills == ["hello"]
        assert len(page_off.keyboard.events) == 0

        await exec_interact_scroll_mouse(
            GFlowNode(id="s1", slug="s1", type="interact.scroll_mouse", label="scroll", config={"action": "scrollWindow", "deltaX": 0, "deltaY": 300}),
            sess_off,
            scope,
        )
        assert any("window.scrollBy" in sc for sc in page_off.eval_calls)
        assert len(page_off.mouse.wheels) == 0

        await exec_interact_pointer(
            GFlowNode(id="p1", slug="p1", type="interact.pointer", label="ptr", config={"operation": "click", "x": 200, "y": 150}),
            sess_off,
            scope,
        )
        assert len(page_off.mouse.clicks) == 1
        assert len(page_off.mouse.moves) == 0

        # 2) Humanized path when preset == "default"
        recorded_sleeps.clear()
        prov_on = _FakeCloakProvider(kind="cloakbrowser")
        sess_on = BrowserSession(provider=prov_on)
        sess_on.humanize_preset = "default"
        sess_on.active_fingerprint = {"seed": 22222, "platform": "macos", "humanizePreset": "default"}
        page_on = await sess_on.ensure_started()

        await exec_interact_click(
            GFlowNode(id="c2", slug="c2", type="interact.click", label="click", config={"locator": {"strategy": "css", "selector": "#btn"}}),
            sess_on,
            scope,
        )
        assert len(page_on.locators["#btn"].direct_clicks) == 0
        assert len(page_on.mouse.moves) >= 12
        assert page_on.mouse.downs == ["left"]
        assert page_on.mouse.ups == ["left"]
        box = await page_on.locators["#btn"].bounding_box()
        last_x, last_y = page_on.mouse.moves[-1]
        assert box["x"] <= last_x <= box["x"] + box["width"]
        assert box["y"] <= last_y <= box["y"] + box["height"]

        await exec_interact_input(
            GFlowNode(
                id="i2",
                slug="i2",
                type="interact.input",
                label="input",
                config={
                    "locator": {"strategy": "css", "selector": "#search"},
                    "mode": "fill",
                    "text": "Hi中文",
                    "pressEnterAfter": True,
                },
            ),
            sess_on,
            scope,
        )
        assert page_on.locators["#search"].fills == []
        assert ("type", "H") in page_on.keyboard.events
        assert ("insert_text", "中") in page_on.keyboard.events
        assert ("press", "Enter") in page_on.keyboard.events

        await exec_interact_scroll_mouse(
            GFlowNode(
                id="s2",
                slug="s2",
                type="interact.scroll_mouse",
                label="scroll",
                config={"action": "scrollWindow", "deltaX": 0, "deltaY": 320},
            ),
            sess_on,
            scope,
        )
        assert len(page_on.mouse.wheels) >= 3
        assert math.isclose(sum(dy for _, dy in page_on.mouse.wheels), 320.0, abs_tol=1e-2)

        await exec_interact_scroll_mouse(
            GFlowNode(
                id="h2",
                slug="h2",
                type="interact.scroll_mouse",
                label="hover",
                config={"action": "hover", "locator": {"strategy": "css", "selector": "#menu"}},
            ),
            sess_on,
            scope,
        )
        assert page_on.locators["#menu"].hovers == 0
        assert len(page_on.mouse.moves) > 20

        moves_before_drag = len(page_on.mouse.moves)
        await exec_interact_scroll_mouse(
            GFlowNode(
                id="d2",
                slug="d2",
                type="interact.scroll_mouse",
                label="drag",
                config={
                    "action": "dragAndDrop",
                    "locator": {"strategy": "css", "selector": "#src"},
                    "targetLocator": {"strategy": "css", "selector": "#tgt"},
                },
            ),
            sess_on,
            scope,
        )
        assert page_on.locators["#src"].drags == []
        assert len(page_on.mouse.moves) > moves_before_drag

        moves_before_ptr = len(page_on.mouse.moves)
        await exec_interact_pointer(
            GFlowNode(id="p2", slug="p2", type="interact.pointer", label="ptr", config={"operation": "move", "x": 640, "y": 400}),
            sess_on,
            scope,
        )
        assert len(page_on.mouse.moves) > moves_before_ptr
        assert page_on.mouse.moves[-1] == (640.0, 400.0)
        assert len(recorded_sleeps) > 10
        assert page_off.wait_for_timeout_calls == 0
        assert page_on.wait_for_timeout_calls == 0

    asyncio.run(_run())


def test_cloak_human_action_gate2_silent_wait_and_all_actions(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = NodeManagerStore(tmp_path / "nm")
    monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_INSTALLED", "1")
    mgr.set_package_enabled("builtin.cloakbrowser", True)

    async def _run() -> None:
        # 1) Gate 2 blocks cloak.human_action on non-CloakBrowser provider
        pw_sess = BrowserSession(provider=_FakeCloakProvider(kind="playwright"))
        wf_silent = {
            "version": "1.0",
            "id": "wf_human_gate",
            "name": "Gate Check",
            "nodes": [
                {"id": "start", "slug": "start", "type": "flow.start", "label": "入口", "config": {"browserMode": "lazy"}},
                {"id": "wait1", "slug": "wait1", "type": "cloak.human_action", "label": "静默等待", "config": {"action": "silent_wait", "minMs": 15, "maxMs": 25}},
            ],
            "edges": [{"id": "e1", "source": "start", "target": "wait1", "sourceHandle": "out", "targetHandle": "in"}],
        }
        runner = ActuatorRunner(node_manager=mgr)
        res_gate = await runner.run(wf_silent, session=pw_sess)
        assert res_gate.status == "failed"
        assert CLOAK_ENGINE_REQUIRED_CODE in (res_gate.error or "")

        # 2) silent_wait runs with ZERO browser launch and ZERO CDP wait_for_timeout
        cloak_prov = _FakeCloakProvider(kind="cloakbrowser")
        cloak_sess = BrowserSession(provider=cloak_prov)
        res_silent = await runner.run(wf_silent, session=cloak_sess)
        assert res_silent.status == "completed"
        assert cloak_prov.ensure_started_calls == 0
        out_silent = res_silent.nodeOutputs["wait1"]
        assert out_silent["action"] == "silent_wait"
        assert out_silent["cdpSilent"] is True
        assert out_silent["elapsedMs"] >= 10.0

        # Real silent_sleep sanity check
        elapsed_real = await silent_sleep(15, 25)
        assert elapsed_real >= 10.0

        # 3) Fast-sleep all interactive cloak.human_action modes
        real_sleep = asyncio.sleep

        async def _fast_sleep(_sec: float) -> None:
            await real_sleep(0)

        monkeypatch.setattr(humanize_mod.asyncio, "sleep", _fast_sleep)

        wf_all = {
            "version": "1.0",
            "id": "wf_human_all",
            "name": "All Human Actions",
            "nodes": [
                {"id": "start", "slug": "start", "type": "flow.start", "label": "入口", "config": {"browserMode": "eager", "humanizePreset": "careful"}},
                {"id": "warm", "slug": "warm", "type": "cloak.human_action", "label": "预热", "config": {"action": "browse_warmup", "minMs": 400, "maxMs": 500, "scrollRounds": 2, "mouseWander": True}},
                {"id": "hover1", "slug": "hover1", "type": "cloak.human_action", "label": "悬停", "config": {"action": "human_hover", "locator": {"strategy": "css", "selector": "#nav"}}},
                {"id": "click1", "slug": "click1", "type": "cloak.human_action", "label": "点击", "config": {"action": "human_click", "locator": {"strategy": "css", "selector": "#open"}}},
                {"id": "type1", "slug": "type1", "type": "cloak.human_action", "label": "输入", "config": {"action": "human_type", "locator": {"strategy": "css", "selector": "#kw"}, "text": "cloak test", "allowTypos": True, "pressEnterAfter": True}},
                {"id": "scroll1", "slug": "scroll1", "type": "cloak.human_action", "label": "滚动", "config": {"action": "human_scroll", "deltaX": 0, "deltaY": 420}},
            ],
            "edges": [
                {"id": "e1", "source": "start", "target": "warm", "sourceHandle": "out", "targetHandle": "in"},
                {"id": "e2", "source": "warm", "target": "hover1", "sourceHandle": "out", "targetHandle": "in"},
                {"id": "e3", "source": "hover1", "target": "click1", "sourceHandle": "out", "targetHandle": "in"},
                {"id": "e4", "source": "click1", "target": "type1", "sourceHandle": "out", "targetHandle": "in"},
                {"id": "e5", "source": "type1", "target": "scroll1", "sourceHandle": "out", "targetHandle": "in"},
            ],
        }
        res_all = await runner.run(wf_all, session=cloak_sess)
        assert res_all.status == "completed", res_all.error
        assert res_all.nodeOutputs["warm"]["action"] == "browse_warmup"
        assert res_all.nodeOutputs["warm"]["details"]["wanders"] >= 1
        assert res_all.nodeOutputs["warm"]["details"]["scrollRounds"] == 2
        assert res_all.nodeOutputs["hover1"]["action"] == "human_hover"
        assert res_all.nodeOutputs["click1"]["action"] == "human_click"
        assert res_all.nodeOutputs["type1"]["action"] == "human_type"
        assert "".join(cloak_sess.current_page.keyboard.typed_buffer) == "cloak test"
        assert res_all.nodeOutputs["scroll1"]["details"]["steps"] >= 3
        assert cloak_sess.current_page.wait_for_timeout_calls == 0

    asyncio.run(_run())


def test_node_manager_registers_cloak_human_action_and_propagates_default_preset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mgr = NodeManagerStore(tmp_path / "nm")
    catalog = mgr.enrich_catalog(load_node_specs())
    cloak_pkg = next(p for p in catalog["packages"] if p["id"] == "builtin.cloakbrowser")
    assert cloak_pkg["defaultEnabled"] is False
    human_spec = next(n for n in catalog["nodes"] if n["type"] == "cloak.human_action")
    assert human_spec["managerPackageId"] == "builtin.cloakbrowser"
    assert human_spec["availability"]["usable"] is False

    # Schema field updated cleanly without Phase 4 caveat
    field = next(f for f in mgr.get_config_schema("builtin.cloakbrowser")["fields"] if f["key"] == "defaultHumanizePreset")
    assert field["label"] == "默认拟人交互强度"

    monkeypatch.setenv("DSCRAWLER_CLOAKBROWSER_INSTALLED", "1")
    mgr.save_profile(
        "builtin.cloakbrowser",
        None,
        name="default",
        values={"defaultHumanizePreset": "careful"},
        is_default=True,
    )
    mgr.set_package_enabled("builtin.cloakbrowser", True)
    assert mgr.node_availability("cloak.human_action")["usable"] is True

    async def _run() -> None:
        prov = _FakeCloakProvider(kind="cloakbrowser")
        sess = BrowserSession(provider=prov)
        runner = ActuatorRunner(node_manager=mgr)
        wf = {
            "version": "1.0",
            "id": "wf_prop",
            "name": "Propagate Default Humanize",
            "nodes": [
                {"id": "start", "slug": "start", "type": "flow.start", "label": "入口", "config": {"browserMode": "none"}},
                {"id": "scope1", "slug": "scope1", "type": "cloak.profile_scope", "label": "档案", "config": {"identityMode": "ephemeral_random"}},
                {"id": "check", "slug": "check", "type": "code.script", "label": "检查", "parentId": "scope1", "config": {"runtime": "purePython", "code": "def run(ctx):\n    return {'preset': ctx.session.effective_humanize_preset()}\n"}},
            ],
            "edges": [
                {"id": "e1", "source": "start", "target": "scope1", "sourceHandle": "out", "targetHandle": "in"},
            ],
        }
        res = await runner.run(wf, session=sess)
        assert res.status == "completed", res.error
        assert sess.default_cloak_humanize_preset == "careful"
        assert res.nodeOutputs["check"]["preset"] == "careful"

    asyncio.run(_run())
