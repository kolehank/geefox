"""Tests for GeeFox Agent unlimited turns, exponential retry backoff, stream recovery, and context compaction."""

from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from openai import APIConnectionError, APIStatusError

REPO_ROOT = Path(__file__).resolve().parents[2]
for p in (REPO_ROOT / "geefox-agent" / "src", REPO_ROOT / "geefox-actuator" / "src"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

import geefox_agent.agent as agent_mod  # noqa: E402
from geefox_agent.agent import (  # noqa: E402
    DEFAULT_COMPACT_TRIGGER_TOKENS,
    DEFAULT_CONTEXT_BUDGET_CHARS,
    GeeFoxRuleAgent,
    _build_workflow_digest,
    _compact_tool_payload,
    _prepare_outbound_messages,
)
from geefox_agent.config import LLMSettings  # noqa: E402


async def _noop_aclose() -> None:
    return None


def _make_stub_toolkit_cls(handler=None):
    class _StubToolkit:
        def __init__(self, **_kwargs):
            self.calls: list[tuple[str, dict]] = []

        async def execute_tool(self, name: str, args: dict):
            self.calls.append((name, args))
            if handler is not None:
                return await handler(name, args, len(self.calls))
            return {"ok": True, "step": len(self.calls)}, [], None

        async def close(self) -> None:
            return None

    return _StubToolkit


@pytest.mark.asyncio
async def test_unlimited_turns_completes_beyond_40_and_explicit_cap_reports_error(monkeypatch):
    # 1) Default max_turns=None completes a 45-turn session cleanly without stopping at 40.
    turn_45 = 0

    async def create_45_turns(**_kwargs):
        nonlocal turn_45
        cur = turn_45
        turn_45 += 1

        async def stream():
            if cur < 45:
                call = SimpleNamespace(
                    index=0,
                    id=f"c_{cur}",
                    function=SimpleNamespace(name="actuator_inspect_dom", arguments='{"selector": ".item"}'),
                )
                yield SimpleNamespace(
                    choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")]
                )
            else:
                yield SimpleNamespace(
                    choices=[SimpleNamespace(delta=SimpleNamespace(content="45步任务已完成。", tool_calls=[]), finish_reason="stop")]
                )

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_45_turns)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls())

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "复杂45步任务"}])]
    assert turn_45 == 46
    assert events[-1]["type"] == "done"
    assert sum(1 for ev in events if ev["type"] == "tool_call") == 45

    # 2) Explicit max_turns=3 does NOT silently return done when tasks are still running.
    async def create_forever_tools(**_kwargs):
        async def stream():
            call = SimpleNamespace(
                index=0,
                id="c_loop",
                function=SimpleNamespace(name="actuator_inspect_dom", arguments='{"selector": ".card"}'),
            )
            yield SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")]
            )

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_forever_tools)), close=_noop_aclose),
    )
    capped_events = [ev async for ev in agent.stream_session([{"role": "user", "content": "一直侦察"}], max_turns=3)]
    assert capped_events[-1]["type"] == "error"
    assert "3 步" in capped_events[-1]["content"]


@pytest.mark.asyncio
async def test_progress_aware_max_failed_verifications(monkeypatch):
    # Part A: 6 failures across distinct steps + 1 pass -> finishes cleanly with done.
    step_idx = 0

    async def create_progress_flow(**_kwargs):
        nonlocal step_idx
        cur = step_idx
        step_idx += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="edit_0", function=SimpleNamespace(name="canvas_upsert_node", arguments='{"id": "n1"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            elif 1 <= cur <= 7:
                call = SimpleNamespace(index=0, id=f"dry_{cur}", function=SimpleNamespace(name="actuator_dry_run_workflow", arguments="{}"))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            elif cur == 8:
                call = SimpleNamespace(
                    index=0,
                    id="rev_ok",
                    function=SimpleNamespace(name="actuator_review_output", arguments='{"decision": "accept", "reason": "ok"}'),
                )
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="验收完成。", tool_calls=[]))])

        return stream()

    dry_runs = 0

    async def progress_tool_handler(name: str, _args: dict, _count: int):
        nonlocal dry_runs
        if name == "canvas_upsert_node":
            return {"ok": True, "nodeId": "n1"}, [{"op": "add_node", "node": {"id": "n1"}}], None
        if name == "actuator_dry_run_workflow":
            dry_runs += 1
            if dry_runs <= 6:
                return {
                    "ok": False,
                    "status": "failed",
                    "error": f"step {dry_runs} failed",
                    "failedStep": {"nodeId": f"node_{dry_runs}", "slug": f"step_{dry_runs}"},
                }, [], {"type": "dry_run_report", "report": {"status": "failed"}}
            return {"ok": True, "status": "completed", "runId": "run_ok"}, [], {"type": "dry_run_report", "report": {"status": "completed"}}
        if name == "actuator_review_output":
            return {"ok": True, "status": "accepted"}, [], {"type": "output_review", "report": {"status": "accepted", "reason": "ok", "issues": [], "checkedSources": []}}
        return {"ok": True}, [], None

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_progress_flow)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls(progress_tool_handler))

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=True, autoSchedulePrompt=False))
    events_ok = [ev async for ev in agent.stream_session([{"role": "user", "content": "逐步调试"}])]
    assert dry_runs == 7
    assert events_ok[-1]["type"] == "done"

    # Part B: 5 identical repeated dry-run failures -> halts cleanly at MAX_FAILED_VERIFICATIONS.
    dup_turn = 0

    async def create_identical_fail(**_kwargs):
        nonlocal dup_turn
        cur = dup_turn
        dup_turn += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="edit_same", function=SimpleNamespace(name="canvas_upsert_node", arguments='{"id": "n1"}'))
            else:
                call = SimpleNamespace(index=0, id=f"dry_same_{cur}", function=SimpleNamespace(name="actuator_dry_run_workflow", arguments="{}"))
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]))])

        return stream()

    async def identical_fail_handler(name: str, _args: dict, _count: int):
        if name == "canvas_upsert_node":
            return {"ok": True, "nodeId": "n1"}, [{"op": "add_node", "node": {"id": "n1"}}], None
        return {
            "ok": False,
            "status": "failed",
            "error": "timeout waiting for selector",
            "failedStep": {"nodeId": "n1", "slug": "n1"},
        }, [], {"type": "dry_run_report", "report": {"status": "failed"}}

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_identical_fail)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls(identical_fail_handler))

    events_fail = [ev async for ev in agent.stream_session([{"role": "user", "content": "死循环试跑"}])]
    assert events_fail[-1]["type"] == "error"
    assert "流程未通过验证" in events_fail[-1]["content"]


@pytest.mark.asyncio
async def test_codex_style_5_retry_exponential_backoff_and_stream_recovery(monkeypatch):
    sleeps: list[float] = []

    async def fake_sleep(sec: float) -> None:
        sleeps.append(sec)

    monkeypatch.setattr(agent_mod.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls())

    # Part A: transient timeout -> mid-stream drop after partial text/thinking -> recovery on attempt 3
    attempts_a = 0

    async def create_recover(**_kwargs):
        nonlocal attempts_a
        cur = attempts_a
        attempts_a += 1
        if cur == 0:
            raise httpx.ReadTimeout("timed out reading stream")

        async def stream():
            if cur == 1:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="半截文本", reasoning_content="半截思考", tool_calls=[]))])
                raise httpx.RemoteProtocolError("peer closed connection without sending complete message body")
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="恢复成功完成。", tool_calls=[]), finish_reason="stop")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_recover)), close=_noop_aclose),
    )
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test"))
    events_a = [ev async for ev in agent.stream_session([{"role": "user", "content": "测试重试恢复"}])]

    retry_events_a = [ev for ev in events_a if ev["type"] == "retry"]
    assert [(e["attempt"], e["maxRetries"], e["delayMs"]) for e in retry_events_a] == [
        (1, 5, 2000),
        (2, 5, 4000),
    ]
    assert sleeps == [2.0, 4.0]
    discard_ev = next(ev for ev in events_a if ev["type"] == "text_discard")
    assert discard_ev.get("discardThinking") is True
    assert events_a[-1]["type"] == "done"

    # Part B: exhausting all 5 retries -> exponential waits 2/4/8/16/32s and clear terminal error
    sleeps.clear()
    req_stub = httpx.Request("POST", "https://example.com/v1/chat/completions")

    async def create_always_down(**_kwargs):
        raise APIConnectionError(request=req_stub)

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_always_down)), close=_noop_aclose),
    )
    events_b = [ev async for ev in agent.stream_session([{"role": "user", "content": "测试重试耗尽"}])]
    retry_events_b = [ev for ev in events_b if ev["type"] == "retry"]
    assert [(e["attempt"], e["maxRetries"], e["delayMs"]) for e in retry_events_b] == [
        (1, 5, 2000),
        (2, 5, 4000),
        (3, 5, 8000),
        (4, 5, 16000),
        (5, 5, 32000),
    ]
    assert sleeps == [2.0, 4.0, 8.0, 16.0, 32.0]
    assert events_b[-1]["type"] == "error"
    assert "重试 5 次" in events_b[-1]["content"]


@pytest.mark.asyncio
async def test_stream_anomalies_empty_error_length_thinking_and_content_filter(monkeypatch):
    sleeps: list[float] = []

    async def fake_sleep(sec: float) -> None:
        sleeps.append(sec)

    monkeypatch.setattr(agent_mod.asyncio, "sleep", fake_sleep)
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls())
    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))

    # 1) Empty stream -> finish_reason=="error" -> thinking-only -> length truncation -> final done
    script_step = 0

    async def create_scripted(**_kwargs):
        nonlocal script_step
        cur = script_step
        script_step += 1

        async def stream():
            if cur == 0:
                if False:
                    yield None
                return
            if cur == 1:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[]), finish_reason="error")])
                return
            if cur == 2:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", reasoning_content="只思考没调用", tool_calls=[]), finish_reason="stop")])
                return
            if cur == 3:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="输出第一段", tool_calls=[]), finish_reason="length")])
                return
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="输出续写完成。", tool_calls=[]), finish_reason="stop")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_scripted)), close=_noop_aclose),
    )
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "测试异常流恢复"}])]
    assert [ev["attempt"] for ev in events if ev["type"] == "retry"] == [1, 2]
    assert events[-1]["type"] == "done"

    # 2) Repeated length truncations (> MAX_LENGTH_CONTINUATIONS) fail explicitly instead of looping or silent done
    async def create_always_length(**_kwargs):
        async def stream():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="又截断了", tool_calls=[]), finish_reason="length")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_always_length)), close=_noop_aclose),
    )
    len_events = [ev async for ev in agent.stream_session([{"role": "user", "content": "一直超长"}])]
    assert len_events[-1]["type"] == "error"
    assert "max_tokens" in len_events[-1]["content"]

    # 3) content_filter fails explicitly
    async def create_filtered(**_kwargs):
        async def stream():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[]), finish_reason="content_filter")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_filtered)), close=_noop_aclose),
    )
    cf_events = [ev async for ev in agent.stream_session([{"role": "user", "content": "安全拦截"}])]
    assert cf_events[-1]["type"] == "error"
    assert "内容安全策略" in cf_events[-1]["content"]


@pytest.mark.asyncio
async def test_multi_tier_and_reactive_emergency_compaction(monkeypatch):
    # 1) Tier 1 compacts large historical tool_calls JSON arguments without mutating conv
    big_nodes_args = json.dumps({
        "nodes": [{"id": f"node_{i}", "type": "data.transform", "config": {"script": "x" * 100}} for i in range(10)]
    })
    conv = [
        {"role": "system", "content": "system prompt"},
        {"role": "user", "content": "goal"},
    ]
    for i in range(10):
        conv.append({
            "role": "assistant",
            "content": f"analysis {i}",
            "tool_calls": [{
                "id": f"call_{i}",
                "type": "function",
                "function": {"name": "canvas_upsert_nodes", "arguments": big_nodes_args},
            }],
        })
        conv.append({
            "role": "tool",
            "tool_call_id": f"call_{i}",
            "content": json.dumps({"ok": True, "url": f"https://example.com/p/{i}", "nodes": [{"id": f"node_{i}"}], "pad": "y" * 1600}),
        })

    out_t1, _ = _prepare_outbound_messages(conv, current_turn=10, keep_recent_tools=6)
    # Original conv must remain untouched
    assert conv[2]["tool_calls"][0]["function"]["arguments"] == big_nodes_args
    compacted_args = json.loads(out_t1[2]["tool_calls"][0]["function"]["arguments"])
    assert compacted_args["_compactedArgs"] is True
    assert compacted_args["nodeCount"] == 10

    # 2) Tier 2 folds middle turns under tight budget while preserving system, goal, workflow digest, and tool pairing
    wf_digest = _build_workflow_digest({
        "id": "wf_demo",
        "name": "Demo Flow",
        "nodes": [{"id": "n1", "type": "page.navigate"}],
        "edges": [{"source": "n1", "target": "n2"}],
    })
    out_t2, _ = _prepare_outbound_messages(
        conv,
        current_turn=10,
        keep_recent_tools=6,
        max_context_chars=5000,
        current_workflow_summary=wf_digest,
    )
    assert out_t2[0]["role"] == "system"
    assert out_t2[1] == {"role": "user", "content": "goal"}
    assert "历史执行上下文压缩摘要" in out_t2[2]["content"]
    assert "wf_demo" in out_t2[2]["content"]
    # Every tool message in tail must immediately follow an assistant(tool_calls) whose id matches
    for idx, msg in enumerate(out_t2):
        if msg.get("role") == "tool":
            prev = next(m for m in reversed(out_t2[:idx]) if m.get("role") != "tool")
            assert prev.get("role") == "assistant"
            tc_ids = {tc["id"] for tc in prev.get("tool_calls") or []}
            assert msg["tool_call_id"] in tc_ids

    # 3) Tier 3 reactive emergency compaction when provider returns HTTP 400 context_length_exceeded
    seen_char_lengths: list[int] = []
    attempt = 0

    async def create_ctx_recover(**kwargs):
        nonlocal attempt
        total_chars = sum(len(json.dumps(m, ensure_ascii=False)) for m in kwargs["messages"])
        seen_char_lengths.append(total_chars)
        attempt += 1
        if attempt == 1:
            req = httpx.Request("POST", "https://example.com/v1/chat/completions")
            resp = httpx.Response(400, request=req)
            raise APIStatusError(
                "Error code: 400 - maximum context length exceeded",
                response=resp,
                body={"error": {"code": "context_length_exceeded"}},
            )

        async def stream():
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="压缩上下文后成功。", tool_calls=[]), finish_reason="stop")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_ctx_recover)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls())

    assert DEFAULT_COMPACT_TRIGGER_TOKENS == 120_000
    assert DEFAULT_CONTEXT_BUDGET_CHARS == 360_000
    huge_history = []
    for i in range(6):
        huge_history.append({"role": "user", "content": f"步骤{i}: " + ("详情" * 3500)})
        huge_history.append({"role": "assistant", "content": f"分析{i}: " + ("结果" * 3500)})
    huge_history.append({"role": "user", "content": "请总结并完成"})

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))
    events_ctx = [ev async for ev in agent.stream_session(huge_history)]
    assert len(seen_char_lengths) == 2
    assert seen_char_lengths[1] < seen_char_lengths[0]
    em_compact = next(ev for ev in events_ctx if ev["type"] == "compaction")
    assert em_compact["mode"] == "emergency"
    assert em_compact["afterTokens"] < em_compact["beforeTokens"]
    assert events_ctx[-1]["type"] == "done"


@pytest.mark.asyncio
async def test_append_only_prefix_stability_below_high_water_mark(monkeypatch):
    observed_batches: list[list[dict]] = []
    turn = 0

    async def create_12_turns(**kwargs):
        nonlocal turn
        observed_batches.append(kwargs["messages"])
        cur = turn
        turn += 1

        async def stream():
            if cur < 10:
                call = SimpleNamespace(
                    index=0,
                    id=f"c_{cur}",
                    function=SimpleNamespace(name="canvas_describe_node", arguments=json.dumps({"type": f"node.t{cur}"})),
                )
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="完成。", tool_calls=[]), finish_reason="stop")])

        return stream()

    async def handler(name: str, args: dict, _idx: int):
        nt = args.get("type", "node.t")
        return {
            "ok": True,
            "spec": {
                "type": nt,
                "description": "长说明文本" * 80,
                "params": [{"key": "mode", "kind": "select", "options": [{"value": "fast"}, {"value": "deep"}]}],
                "outputHandles": [{"id": "out"}],
            },
        }, [], None

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_12_turns)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls(handler))

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "查10次参数"}])]
    assert events[-1]["type"] == "done"
    assert not any(ev["type"] == "compaction" for ev in events)

    # Tool message #0 recorded after turn 1 must remain byte-for-byte identical at turn 10 (Prompt Cache intact!)
    first_tool_at_t1 = next(m["content"] for m in observed_batches[1] if m.get("role") == "tool")
    first_tool_at_t10 = next(m["content"] for m in observed_batches[-1] if m.get("role") == "tool")
    assert first_tool_at_t1 == first_tool_at_t10
    assert "_compacted" not in first_tool_at_t10


def test_lossless_tool_compaction_for_specs_dom_workflow_and_recipe():
    # 1) canvas_describe_node preserves contract keys and options while dropping verbose prose
    big_spec_payload = json.dumps({
        "ok": True,
        "specs": {
            "control.loop": {
                "type": "control.loop",
                "label": "循环容器",
                "description": "很长很长的容器说明文档 " * 120,
                "isContainer": True,
                "outputHandles": [{"id": "body", "label": "循环体"}, {"id": "out", "label": "完成"}],
                "params": [
                    {
                        "key": "loopMode",
                        "kind": "select",
                        "required": True,
                        "default": "elements",
                        "options": [{"label": "元素遍历", "value": "elements"}, {"label": "固定次数", "value": "count"}],
                    },
                    {"key": "maxIterations", "kind": "number", "default": 50, "placeholder": "很大一段占位提示" * 20},
                ],
                "outputSchema": {"properties": [{"name": "items", "type": "array"}]},
            },
        },
    }, ensure_ascii=False)
    compacted_spec = json.loads(_compact_tool_payload(big_spec_payload, max_chars=1200))
    assert compacted_spec["specs"]["control.loop"]["isContainer"] is True
    assert "elements|count" in compacted_spec["specs"]["control.loop"]["params"]["loopMode"]
    assert "body" in compacted_spec["specs"]["control.loop"]["handles"]
    assert "items" in compacted_spec["specs"]["control.loop"]["outputs"]

    # 2) actuator_inspect_dom preserves selector, frameChain, and compact domOutline
    big_dom_payload = json.dumps({
        "ok": True,
        "url": "https://example.com/captcha",
        "selector": "table.rc-imageselect-table-33",
        "frameChain": ["iframe[src*='bframe']"],
        "matchedCount": 1,
        "nodeCount": 12,
        "tree": {
            "tag": "table",
            "classes": ["rc-imageselect-table-33"],
            "children": [
                {
                    "tag": "td",
                    "id": str(i),
                    "classes": ["rc-imageselect-tile"],
                    "attrs": {"role": "button", "extraPadding": "z" * 200},
                    "text": f"图块{i}",
                }
                for i in range(9)
            ],
        },
    }, ensure_ascii=False)
    compacted_dom = json.loads(_compact_tool_payload(big_dom_payload, max_chars=1200))
    assert compacted_dom["selector"] == "table.rc-imageselect-table-33"
    assert compacted_dom["frameChain"] == ["iframe[src*='bframe']"]
    assert "td#0.rc-imageselect-tile" in compacted_dom["domOutline"]

    # 3) canvas_get_workflow preserves nodes and edges summary
    big_wf_payload = json.dumps({
        "ok": True,
        "workflow": {
            "id": "wf_x",
            "name": "Captcha Flow",
            "nodes": [{"id": f"n_{i}", "type": "interact.click", "padding": "p" * 150} for i in range(12)],
            "edges": [[f"n_{i}", "out", f"n_{i+1}"] for i in range(11)],
        },
    }, ensure_ascii=False)
    compacted_wf = json.loads(_compact_tool_payload(big_wf_payload, max_chars=1200))
    assert "wf_x" in compacted_wf["workflowSummary"]
    assert "n_0->n_1" in compacted_wf["workflowSummary"]

    # 4) canvas_get_recipe preserves blueprint essentials
    big_recipe_payload = json.dumps({
        "ok": True,
        "recipe": {
            "pattern": "login_checkpoint",
            "title": "人工登录验证采集",
            "whenToUse": "w" * 1000,
            "stateSchema": [{"name": "items", "type": "array"}],
            "nodes": [{"id": "login", "type": "control.human_checkpoint", "config": {"huge": "x" * 1200}}],
            "pitfalls": "注意登录确认按钮",
        },
    }, ensure_ascii=False)
    compacted_recipe = json.loads(_compact_tool_payload(big_recipe_payload, max_chars=1200))
    assert compacted_recipe["recipe"]["pattern"] == "login_checkpoint"
    assert compacted_recipe["recipe"]["nodes"][0]["type"] == "control.human_checkpoint"


@pytest.mark.asyncio
async def test_codex_checkpoint_compaction_pins_memory_and_handoff_summary(monkeypatch):
    seen_prompts: list[list[dict]] = []
    handoff_called = 0
    step = 0

    async def create_checkpoint_flow(**kwargs):
        nonlocal handoff_called, step
        msgs = kwargs["messages"]
        if msgs and msgs[0]["role"] == "system" and "上下文交接摘要器" in msgs[0]["content"]:
            handoff_called += 1

            async def handoff_stream():
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="已完成页面DOM与Loop契约确认，下一步直接写入节点。", tool_calls=[]), finish_reason="stop")])

            return handoff_stream()

        seen_prompts.append(msgs)
        cur = step
        step += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="call_spec", function=SimpleNamespace(name="canvas_describe_node", arguments='{"type": "control.loop"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])
            elif 1 <= cur <= 9:
                call = SimpleNamespace(index=0, id=f"call_dom_{cur}", function=SimpleNamespace(name="actuator_inspect_dom", arguments=json.dumps({"selector": f"div.sec_{cur}"})))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])
                if cur == 9:
                    # Report real prompt tokens crossing test compact_trigger_tokens=22_000
                    yield SimpleNamespace(choices=[], usage=SimpleNamespace(prompt_tokens=22_500))
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="断点恢复完成。", tool_calls=[]), finish_reason="stop")])

        return stream()

    async def big_tool_handler(name: str, args: dict, _idx: int):
        if name == "canvas_describe_node":
            return {
                "ok": True,
                "spec": {
                    "type": "control.loop",
                    "description": "d" * 1800,
                    "params": [{"key": "loopMode", "kind": "select", "options": [{"value": "elements"}, {"value": "count"}]}],
                },
            }, [], None
        return {
            "ok": True,
            "selector": args.get("selector"),
            "tree": {"tag": "div", "classes": ["rc-target"], "text": "目标区域 " + ("x" * 2000)},
        }, [], None

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_checkpoint_flow)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls(big_tool_handler))

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))
    events = [
        ev
        async for ev in agent.stream_session(
            [{"role": "user", "content": "复杂编排目标"}],
            compact_trigger_tokens=22_000,
            compact_target_tokens=12_000,
        )
    ]

    assert handoff_called == 1
    compact_evs = [ev for ev in events if ev["type"] == "compaction"]
    assert len(compact_evs) == 1
    compact_ev = compact_evs[0]
    assert compact_ev["mode"] == "checkpoint"
    assert compact_ev["preservedSpecs"] >= 1
    assert compact_ev["afterTokens"] < compact_ev["beforeTokens"]
    assert events[-1]["type"] == "done"

    final_msgs = seen_prompts[-1]
    assert any(
        m.get("role") == "user"
        and "Codex 上下文检查点压缩" in str(m.get("content"))
        and "control.loop" in str(m.get("content"))
        and "已完成页面DOM与Loop契约确认" in str(m.get("content"))
        for m in final_msgs
    )
    # Valid tool pairing in post-compaction tail
    for idx, msg in enumerate(final_msgs):
        if msg.get("role") == "tool":
            prev = next(m for m in reversed(final_msgs[:idx]) if m.get("role") != "tool")
            assert prev.get("role") == "assistant"
            assert msg["tool_call_id"] in {tc["id"] for tc in (prev.get("tool_calls") or [])}


@pytest.mark.asyncio
async def test_screenshot_lifecycle_preserves_reasoning_observation_and_caps_active_images(monkeypatch):
    observed_prompts: list[list[dict]] = []
    step = 0

    async def create_vision_loop(**kwargs):
        nonlocal step
        observed_prompts.append(kwargs["messages"])
        cur = step
        step += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="vis_1", function=SimpleNamespace(name="actuator_view_screenshot", arguments='{"reason": "看第1张图"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])
            elif cur == 1:
                # Reasoning-only observation (content is empty!)
                call = SimpleNamespace(index=0, id="vis_2", function=SimpleNamespace(name="actuator_view_screenshot", arguments='{"reason": "看第2张图"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", reasoning_content="第1张图结论：题目要求选自行车九宫格", tool_calls=[call]), finish_reason="tool_calls")])
            elif cur == 2:
                call = SimpleNamespace(index=0, id="vis_3", function=SimpleNamespace(name="actuator_view_screenshot", arguments='{"reason": "看第3张图"}'))
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="看到第2张图", tool_calls=[call]), finish_reason="tool_calls")])
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="3张图处理完毕。", tool_calls=[]), finish_reason="stop")])

        return stream()

    shot_count = 0

    async def vision_handler(name: str, args: dict, _idx: int):
        nonlocal shot_count
        shot_count += 1
        return (
            {"ok": True, "url": f"https://example.com/{shot_count}", "hasScreenshot": True},
            [],
            {
                "type": "_vision_attachment",
                "imageBase64": f"SU1HXw=={shot_count}",
                "url": f"https://example.com/{shot_count}",
                "reason": args.get("reason", "view"),
            },
        )

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_vision_loop)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls(vision_handler))

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", supportsVision=True, autoQualityTest=False))
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "连续看3次截图"}])]
    assert events[-1]["type"] == "done"

    final_msgs = observed_prompts[-1]
    active_image_urls = [
        b["image_url"]
        for m in final_msgs
        if isinstance(m.get("content"), list)
        for b in m["content"]
        if isinstance(b, dict) and b.get("type") == "image_url"
    ]
    # Capped at MAX_ACTIVE_IMAGES = 2 and omits forced detail="low"
    assert len(active_image_urls) == 2
    assert all("detail" not in img for img in active_image_urls)

    # Evicted screenshot #1 retains the observation captured from reasoning_content!
    assert any(
        isinstance(m.get("content"), str)
        and "历史浏览器截图已压缩省略" in m["content"]
        and "题目要求选自行车九宫格" in m["content"]
        for m in final_msgs
    )


@pytest.mark.asyncio
async def test_duplicate_readonly_tool_loop_guard(monkeypatch):
    step = 0

    async def create_dup_calls(**_kwargs):
        nonlocal step
        cur = step
        step += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="d1", function=SimpleNamespace(name="canvas_describe_node", arguments='{"type": "page.navigate"}'))
            elif cur == 1:
                call = SimpleNamespace(index=0, id="d2", function=SimpleNamespace(name="canvas_describe_node", arguments='{"type": "page.navigate"}'))
            elif cur in (2, 3, 4):
                call = SimpleNamespace(index=0, id=f"dom_{cur}", function=SimpleNamespace(name="actuator_inspect_dom", arguments='{"selector": "body"}'))
            elif cur == 5:
                call = SimpleNamespace(index=0, id="act_1", function=SimpleNamespace(name="actuator_interact_and_recon", arguments='{"actionType": "click", "selector": "#btn"}'))
            elif cur == 6:
                call = SimpleNamespace(index=0, id="dom_after", function=SimpleNamespace(name="actuator_inspect_dom", arguments='{"selector": "body"}'))
            else:
                yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="结束。", tool_calls=[]), finish_reason="stop")])
                return
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])

        return stream()

    seen_tool_contents: list[list[dict]] = []

    async def capture_tool_calls(**kwargs):
        seen_tool_contents.append(kwargs["messages"])
        return await create_dup_calls(**kwargs)

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=capture_tool_calls)), close=_noop_aclose),
    )
    monkeypatch.setattr("geefox_agent.agent.ActuatorToolkit", _make_stub_toolkit_cls())

    agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", autoQualityTest=False))
    events = [ev async for ev in agent.stream_session([{"role": "user", "content": "测试重复查询检测"}])]
    assert events[-1]["type"] == "done"

    tool_msgs = [m for m in seen_tool_contents[-1] if m.get("role") == "tool"]
    # 0: describe #1 (no warn), 1: describe #2 (warn), 2: dom #1 (no), 3: dom #2 (no), 4: dom #3 (warn), 5: interact (no), 6: dom after interact (reset -> no warn!)
    parsed = [json.loads(m["content"]) for m in tool_msgs]
    assert "_loopWarning" not in parsed[0]
    assert "_loopWarning" in parsed[1]
    assert "_loopWarning" not in parsed[2]
    assert "_loopWarning" not in parsed[3]
    assert "_loopWarning" in parsed[4]
    assert "_loopWarning" not in parsed[5]
    assert "_loopWarning" not in parsed[6]


@pytest.mark.asyncio
async def test_agent_detects_busy_lingering_run_stops_and_reruns_end_to_end(monkeypatch, tmp_path: Path):
    import socket
    import threading
    import time
    import uvicorn
    from geefox_actuator.server.app import create_actuator_app

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        port = int(s.getsockname()[1])

    app = create_actuator_app(str(tmp_path))
    srv = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    th = threading.Thread(target=srv.run, daemon=True)
    th.start()

    deadline = time.monotonic() + 10.0
    while time.monotonic() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                break
        time.sleep(0.05)

    base_url = f"http://127.0.0.1:{port}"
    session_id = "agent_busy_e2e"
    slow_wf = {
        "version": "1.0",
        "id": "wf_busy",
        "name": "Lingering Workflow",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
            {
                "id": "wait",
                "slug": "wait",
                "label": "慢等待步骤",
                "type": "wait.until",
                "config": {"waitMode": "delay", "delayMs": 60000, "jitterMs": 0},
            },
        ],
        "edges": [{"id": "e1", "source": "start", "target": "wait"}],
    }
    fast_wf = {
        "version": "1.0",
        "id": "wf_busy",
        "name": "Fast Rerun Workflow",
        "nodes": [
            {"id": "start", "slug": "start", "label": "Start", "type": "flow.start", "config": {"browserMode": "lazy"}},
        ],
        "edges": [],
    }

    lingering_task: asyncio.Task | None = None
    seen_messages: list[list[dict]] = []
    turn_idx = 0

    async def create_busy_recovery(**kwargs):
        nonlocal turn_idx
        seen_messages.append(kwargs["messages"])
        cur = turn_idx
        turn_idx += 1

        async def stream():
            if cur == 0:
                call = SimpleNamespace(index=0, id="dry_1", function=SimpleNamespace(name="actuator_dry_run_workflow", arguments="{}"))
            elif cur == 1:
                call = SimpleNamespace(
                    index=0,
                    id="stop_1",
                    function=SimpleNamespace(
                        name="actuator_stop_active_run",
                        arguments='{"reason": "中止上一轮未完成试跑以重新验证"}',
                    ),
                )
            elif cur == 2:
                call = SimpleNamespace(index=0, id="dry_2", function=SimpleNamespace(name="actuator_dry_run_workflow", arguments="{}"))
            elif cur == 3:
                last_tool = next(m for m in reversed(kwargs["messages"]) if m.get("role") == "tool")
                run_id = json.loads(last_tool["content"])["runId"]
                call = SimpleNamespace(
                    index=0,
                    id="rev_1",
                    function=SimpleNamespace(
                        name="actuator_review_output",
                        arguments=json.dumps({"runId": run_id, "decision": "accept", "reason": "流程试跑通过"}, ensure_ascii=False),
                    ),
                )
            else:
                yield SimpleNamespace(
                    choices=[SimpleNamespace(delta=SimpleNamespace(content="已中止残留试跑并重新完成试跑验证。", tool_calls=[]), finish_reason="stop")]
                )
                return
            yield SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="", tool_calls=[call]), finish_reason="tool_calls")])

        return stream()

    monkeypatch.setattr(
        "geefox_agent.agent.AsyncOpenAI",
        lambda **_kwargs: SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_busy_recovery)), close=_noop_aclose),
    )

    try:
        async with httpx.AsyncClient(timeout=20.0, trust_env=False) as http_client:
            lingering_task = asyncio.create_task(
                http_client.post(
                    f"{base_url}/runs",
                    json={
                        "workflow": slow_wf,
                        "sessionId": session_id,
                        "requestId": "lingering_dry_1",
                        "source": "agent_dry_run",
                        "captureStepFrames": False,
                    },
                )
            )
            async with asyncio.timeout(10):
                while True:
                    ar = (await http_client.get(f"{base_url}/sessions/{session_id}/active-run")).json()
                    if ar["hasActiveRun"] and (ar["activeRun"] or {}).get("currentNodeId") == "wait":
                        break
                    await asyncio.sleep(0.02)

            agent = GeeFoxRuleAgent(LLMSettings(apiKey="test", actuatorUrl=base_url, autoQualityTest=False))
            events = [
                ev
                async for ev in agent.stream_session(
                    [{"role": "user", "content": "停掉之前的试跑并马上重跑当前流程"}],
                    current_workflow=fast_wf,
                    session_id=session_id,
                )
            ]

            assert events[-1]["type"] == "done"
            sys_prompt = str(seen_messages[0][0]["content"])
            assert "当前浏览器会话运行状态" in sys_prompt
            assert "lingering_dry_1" in sys_prompt

            tool_results = [json.loads(m["content"]) for m in seen_messages[-1] if m.get("role") == "tool"]
            assert tool_results[0]["ok"] is False
            assert tool_results[0]["errorCode"] == "SESSION_RUN_BUSY"
            assert tool_results[0]["activeRun"]["requestId"] == "lingering_dry_1"

            assert tool_results[1]["ok"] is True
            assert tool_results[1]["stopped"] is True
            assert tool_results[1]["lockReleased"] is True

            assert tool_results[2]["ok"] is True
            assert tool_results[2]["status"] == "completed"

            lingering_resp = await lingering_task
            assert lingering_resp.json()["status"] == "stopped"
            after = (await http_client.get(f"{base_url}/sessions/{session_id}/active-run")).json()
            assert after["hasActiveRun"] is False
            assert after["executionLocked"] is False
    finally:
        if lingering_task is not None and not lingering_task.done():
            lingering_task.cancel()
            await asyncio.gather(lingering_task, return_exceptions=True)
        srv.should_exit = True
        th.join(timeout=5)
