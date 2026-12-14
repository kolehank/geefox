"""Codex-style High-Water Checkpoint Context Manager for GeeFox Agent.

Design principles tailored for 128K–1M+ context models:
1. Append-only prefix below high-water mark (default 120K tokens) so Prompt Cache stays warm
   and historical tool outputs are never prematurely wiped during active reasoning.
2. Lossless-enough distillation (`canvas_describe_node`, `actuator_inspect_dom`,
   `canvas_get_workflow`, `canvas_get_recipe`, step inspect/replay) + persistent Working Memory
   so queried contracts and DOM findings survive any compaction without goldfish loops.
3. One-shot Codex Checkpoint Compaction (with optional fast handoff summary + deterministic
   Working Memory pin + atomic assistant/tool tail) shrinking back toward ~36K tokens, plus
   deterministic emergency compaction on HTTP 400/413 context-length rejections.
4. Screenshot lifecycle keeping at most 2 active `image_url` frames and capturing visual
   observations from the model's reply or `reasoning_content` (zero extra VLM round-trips).
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
from dataclasses import dataclass, field
from typing import Any, Literal

DRY_RUN_TOOL = "actuator_dry_run_workflow"
OUTPUT_REVIEW_TOOL = "actuator_review_output"

DEFAULT_COMPACT_TRIGGER_TOKENS = 120_000
DEFAULT_COMPACT_TARGET_TOKENS = 36_000
DEFAULT_CONTEXT_BUDGET_CHARS = DEFAULT_COMPACT_TRIGGER_TOKENS * 3
MIN_COMPACT_TRIGGER_TOKENS = 12_000
MIN_COMPACT_TARGET_TOKENS = 6_000
MIN_CONTEXT_BUDGET_CHARS = 18_000

MAX_ACTIVE_IMAGES = 2
CHECKPOINT_MAX_TAIL_GROUPS = 16
CHECKPOINT_MIN_TAIL_GROUPS = 2
LLM_COMPACTION_TIMEOUT_SEC = 20.0

READONLY_DEDUP_TOOLS = frozenset({
    "canvas_describe_node",
    "actuator_inspect_dom",
    "canvas_get_workflow",
    "canvas_get_recipe",
    "actuator_inspect_api",
    "actuator_test_locator",
})
STATIC_SPEC_TOOLS = frozenset({"canvas_describe_node", "canvas_get_recipe"})
PAGE_MUTATING_TOOLS = frozenset({
    "actuator_recon_page",
    "actuator_interact_and_recon",
    "actuator_dry_run_workflow",
    "actuator_stop_active_run",
    "actuator_replay_step",
    "actuator_set_session_proxy",
})
GRAPH_MUTATING_TOOLS = frozenset({
    "canvas_upsert_node",
    "canvas_upsert_nodes",
    "canvas_remove_node",
    "canvas_set_workflow_meta",
})

_COMPACT_PRESERVE_TOP_KEYS = (
    "ok",
    "error",
    "errorCode",
    "runId",
    "status",
    "executionStatus",
    "nodeId",
    "count",
    "totalNodes",
    "matchedCount",
    "url",
    "finalUrl",
    "title",
    "name",
    "removed",
    "recommendedRecipes",
    "selector",
    "frameChain",
    "nodeCount",
    "truncated",
    "pageRecovery",
    "replayMode",
    "missing",
    "hasActiveRun",
    "stopped",
    "hadActiveRun",
    "lockReleased",
    "activeRun",
    "stoppedRun",
)


def _estimate_text_tokens(text: str) -> int:
    """Fast UTF-8 bilingual token estimate (~0.75/CJK char, ~0.30/ASCII char)."""
    if not text:
        return 0
    c_len = len(text)
    b_len = len(text.encode("utf-8", errors="ignore"))
    non_ascii_est = max(0, (b_len - c_len) // 2)
    ascii_est = max(0, c_len - non_ascii_est)
    return max(1, int(non_ascii_est * 0.75 + ascii_est * 0.30))


def _estimate_message_chars(msg: dict[str, Any]) -> int:
    """Estimate outbound character footprint of a chat message including tool calls."""
    total = 0
    content = msg.get("content")
    if isinstance(content, str):
        total += len(content)
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, dict):
                if block.get("type") == "image_url":
                    total += 3000
                elif isinstance(block.get("text"), str):
                    total += len(block["text"])
    tool_calls = msg.get("tool_calls")
    if isinstance(tool_calls, list):
        for tc in tool_calls:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function")
            if isinstance(fn, dict):
                total += len(str(fn.get("name") or "")) + len(str(fn.get("arguments") or "")) + 24
    return total


def _estimate_message_tokens(msg: dict[str, Any]) -> int:
    """Estimate token count for one chat message including active screenshots and tool calls."""
    tokens = 8
    content = msg.get("content")
    if isinstance(content, str):
        tokens += _estimate_text_tokens(content)
    elif isinstance(content, list):
        for block in content:
            if isinstance(block, dict):
                if block.get("type") == "image_url":
                    tokens += 1000
                elif isinstance(block.get("text"), str):
                    tokens += _estimate_text_tokens(block["text"])
    tool_calls = msg.get("tool_calls")
    if isinstance(tool_calls, list):
        for tc in tool_calls:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function")
            if isinstance(fn, dict):
                tokens += _estimate_text_tokens(str(fn.get("name") or ""))
                tokens += _estimate_text_tokens(str(fn.get("arguments") or "")) + 10
    return tokens


def _estimate_messages_tokens(messages: list[dict[str, Any]], *, tools_tokens: int = 0) -> int:
    """Estimate total prompt tokens across conversation messages plus static tool schemas."""
    return tools_tokens + sum(_estimate_message_tokens(m) for m in messages)


def distill_node_spec(spec: dict[str, Any]) -> dict[str, Any]:
    """Strip UI prose from a node spec while preserving exact schema/param/output contracts."""
    if not isinstance(spec, dict):
        return {}
    out: dict[str, Any] = {}
    if spec.get("type"):
        out["type"] = spec["type"]
    if spec.get("isContainer"):
        out["isContainer"] = True
    handles = [
        h["id"]
        for h in (spec.get("outputHandles") or [])
        if isinstance(h, dict) and h.get("id")
    ]
    if handles:
        out["handles"] = handles

    params_out: dict[str, str] = {}
    for p in spec.get("params") or []:
        if not isinstance(p, dict) or not p.get("key"):
            continue
        key = str(p["key"])
        kind = str(p.get("kind") or "any")
        opts = [
            str(o.get("value"))
            for o in (p.get("options") or [])
            if isinstance(o, dict) and o.get("value") is not None
        ]
        sig = f"{kind}[{'|'.join(opts)}]" if opts else kind
        if p.get("default") not in (None, "", []):
            dflt = json.dumps(p["default"], ensure_ascii=False, default=str)
            if len(dflt) <= 28:
                sig += f"={dflt}"
        if p.get("required"):
            sig += " (req)"
        if isinstance(p.get("showWhen"), dict) and p["showWhen"]:
            cond = json.dumps(p["showWhen"], ensure_ascii=False, separators=(",", ":"))
            if len(cond) <= 48:
                sig += f" when={cond}"
        params_out[key] = sig
    if params_out:
        out["params"] = params_out

    outputs = [
        prop["name"]
        for prop in ((spec.get("outputSchema") or {}).get("properties") or [])
        if isinstance(prop, dict) and prop.get("name")
    ]
    if outputs:
        out["outputs"] = outputs
    return out


def distill_dom_tree(tree: Any, *, max_chars: int = 900) -> str:
    """Render a compact single-line-per-node outline from inspect_dom's pruned DOM tree."""
    if not isinstance(tree, dict):
        return str(tree or "")[:max_chars]

    lines: list[str] = []
    attr_keys = ("role", "type", "name", "data-testid", "aria-label", "placeholder", "href", "src")

    def _walk(node: Any, depth: int) -> None:
        if not isinstance(node, dict) or depth > 6:
            return
        tag = str(node.get("tag") or "?")
        ident = ""
        if node.get("id"):
            ident += f"#{node['id']}"
        classes = [str(c) for c in (node.get("classes") or [])[:3] if c]
        if classes:
            ident += "." + ".".join(classes)

        attrs_raw = node.get("attrs") if isinstance(node.get("attrs"), dict) else {}
        attr_parts: list[str] = []
        for ak in attr_keys:
            if ak in attrs_raw and attrs_raw[ak]:
                val = str(attrs_raw[ak]).replace("\n", " ")[:40]
                attr_parts.append(f"{ak}={val}")
        attr_str = f"[{','.join(attr_parts[:3])}]" if attr_parts else ""

        text = " ".join(str(node.get("text") or "").split())[:42]
        text_str = f' "{text}"' if text else ""
        trunc_cnt = node.get("truncatedChildren")
        trunc_str = f" (+{trunc_cnt})" if trunc_cnt else ""
        lines.append(f"{'  ' * depth}{tag}{ident}{attr_str}{text_str}{trunc_str}")

        for child in (node.get("children") or [])[:12]:
            if sum(len(x) + 1 for x in lines) >= max_chars:
                break
            _walk(child, depth + 1)

    _walk(tree, 0)
    outline = "\n".join(lines)
    if len(outline) > max_chars:
        return outline[: max(40, max_chars - 16)] + "\n…(DOM已裁剪)"
    return outline


def distill_recipe(recipe: dict[str, Any]) -> dict[str, Any]:
    """Keep pattern, stateSchema, compact nodes/edges, and pitfalls from a recipe blueprint."""
    if not isinstance(recipe, dict):
        return {}
    nodes = [
        {
            k: n[k]
            for k in ("id", "slug", "type", "label", "parentId")
            if k in n and n[k] not in (None, "")
        }
        for n in (recipe.get("nodes") or [])[:20]
        if isinstance(n, dict)
    ]
    return {
        "pattern": recipe.get("pattern"),
        "title": recipe.get("title"),
        "stateSchema": recipe.get("stateSchema"),
        "nodes": nodes,
        "pitfalls": str(recipe.get("pitfalls") or "")[:360] if recipe.get("pitfalls") else None,
    }


def distill_workflow_summary(workflow: dict[str, Any] | None, *, max_chars: int = 2500) -> str:
    """Build a compact snapshot summary supporting both snapshot dicts and topology_summary dicts."""
    if not isinstance(workflow, dict):
        return ""
    wf_id = str(workflow.get("id") or "")
    wf_name = str(workflow.get("name") or "")
    nodes = workflow.get("nodes") if isinstance(workflow.get("nodes"), list) else []
    edges = workflow.get("edges") if isinstance(workflow.get("edges"), list) else []
    node_parts: list[str] = []
    for n in nodes[:45]:
        if not isinstance(n, dict):
            continue
        nid = str(n.get("id") or "")
        ntype = str(n.get("type") or "")
        pid = n.get("parentId")
        node_parts.append(f"{nid}:{ntype}(parent={pid})" if pid else f"{nid}:{ntype}")
    if len(nodes) > 45:
        node_parts.append(f"...+{len(nodes) - 45}")

    edge_parts: list[str] = []
    for e in edges[:50]:
        if isinstance(e, (list, tuple)) and len(e) >= 3:
            src, port, dst = e[0], e[1] or "out", e[2]
            edge_parts.append(f"{src}[{port}]->{dst}" if port != "out" else f"{src}->{dst}")
        elif isinstance(e, dict):
            src = e.get("source") or e.get("sourceNodeID") or ""
            dst = e.get("target") or e.get("targetNodeID") or ""
            port = e.get("sourceHandle") or e.get("sourcePortID") or "out"
            edge_parts.append(f"{src}[{port}]->{dst}" if port and port != "out" else f"{src}->{dst}")
    if len(edges) > 50:
        edge_parts.append(f"...+{len(edges) - 50}")

    text = (
        f"当前画布（id={wf_id}, name={wf_name}, 共{len(nodes)}个节点）：\n"
        f"- 节点：{', '.join(node_parts) or '无'}\n"
        f"- 连线：{', '.join(edge_parts) or '无'}"
    )
    return text[:max_chars] if len(text) > max_chars else text


_build_workflow_digest = distill_workflow_summary


def _compact_tool_payload(content: str, *, max_chars: int = 1200) -> str:
    """Lossless-enough tool output distillation preserving specs, DOM outlines, workflows, and recon."""
    if len(content) <= max_chars:
        return content
    try:
        data = json.loads(content)
    except Exception:
        return content[: max_chars - 24] + "…(truncated)"
    if not isinstance(data, dict):
        return content[: max_chars - 24] + "…(truncated)"

    digest: dict[str, Any] = {"_compacted": True}
    for key in _COMPACT_PRESERVE_TOP_KEYS:
        if key in data and data[key] is not None:
            digest[key] = data[key]

    if isinstance(data.get("specs"), dict):
        digest["specs"] = {
            str(k): distill_node_spec(v)
            for k, v in data["specs"].items()
            if isinstance(v, dict)
        }
    elif isinstance(data.get("spec"), dict):
        digest["spec"] = distill_node_spec(data["spec"])

    if isinstance(data.get("tree"), dict):
        digest["domOutline"] = distill_dom_tree(
            data["tree"],
            max_chars=max(260, min(800, max_chars - 260)),
        )

    if isinstance(data.get("workflow"), dict):
        digest["workflowSummary"] = distill_workflow_summary(
            data["workflow"],
            max_chars=max(260, min(850, max_chars - 220)),
        )

    if isinstance(data.get("recipe"), dict):
        digest["recipe"] = distill_recipe(data["recipe"])

    if data.get("stepError"):
        digest["stepError"] = str(data["stepError"])[:240]
    if "inputPreview" in data and data["inputPreview"] is not None:
        raw_in = json.dumps(data["inputPreview"], ensure_ascii=False, default=str)
        digest["inputPreview"] = raw_in[:220] + ("…" if len(raw_in) > 220 else "")
    if "outputSample" in data and data["outputSample"] is not None:
        raw_out = json.dumps(data["outputSample"], ensure_ascii=False, default=str)
        digest["outputSample"] = raw_out[:240] + ("…" if len(raw_out) > 240 else "")

    dom = data.get("dom")
    if isinstance(dom, dict):
        cols = [
            {
                "containerSelector": c.get("containerSelector"),
                "itemCount": c.get("itemCount"),
                "fields": [f.get("suggestedName") for f in (c.get("candidateFields") or []) if isinstance(f, dict)],
            }
            for c in (dom.get("repeatingCollections") or [])[:2]
            if isinstance(c, dict)
        ]
        digest["dom"] = {
            "url": dom.get("url"),
            "title": dom.get("title"),
            "repeatingCollections": cols,
            "paginationCount": len(dom.get("paginationControls") or []),
            "overlayCount": len(dom.get("overlays") or []),
        }

    diag = data.get("diagnostics")
    if isinstance(diag, dict) and diag.get("warnings"):
        digest["diagnosticWarnings"] = list(diag["warnings"])[:4]

    if isinstance(data.get("capturedJsonApis"), list):
        digest["capturedJsonApis"] = [
            {
                "url": str(a.get("url") or "")[:140],
                "method": a.get("method"),
                "detectedListPaths": a.get("detectedListPaths"),
            }
            for a in data["capturedJsonApis"][:5]
            if isinstance(a, dict)
        ]
    if isinstance(data.get("apis"), list):
        digest["apis"] = [
            {
                "url": str(a.get("url") or "")[:140],
                "method": a.get("method"),
                "detectedListPaths": a.get("detectedListPaths"),
            }
            for a in data["apis"][:4]
            if isinstance(a, dict)
        ]
    if isinstance(data.get("datasets"), dict):
        digest["datasets"] = {
            k: (v.get("totalCount") if isinstance(v, dict) else None)
            for k, v in data["datasets"].items()
        }
    if isinstance(data.get("nodes"), list):
        digest["nodeIds"] = [
            n.get("nodeId") or n.get("id")
            for n in data["nodes"][:20]
            if isinstance(n, dict)
        ]
    if isinstance(data.get("failedStep"), dict):
        fs = data["failedStep"]
        digest["failedStep"] = {
            "nodeId": fs.get("nodeId"),
            "slug": fs.get("slug"),
            "error": str(fs.get("error") or fs.get("stepError") or "")[:240],
        }

    compacted = json.dumps(digest, ensure_ascii=False, default=str)
    if len(compacted) <= max_chars:
        return compacted

    for drop_key in (
        "inputPreview",
        "outputSample",
        "capturedJsonApis",
        "apis",
        "dom",
        "nodeIds",
        "recommendedRecipes",
        "missing",
    ):
        if drop_key in digest:
            digest.pop(drop_key, None)
            compacted = json.dumps(digest, ensure_ascii=False, default=str)
            if len(compacted) <= max_chars:
                return compacted

    # Keep distilled specs/DOM/workflow by slimming them if batch specs overflowed max_chars
    if isinstance(digest.get("specs"), dict) and len(compacted) > max_chars:
        slim_specs: dict[str, Any] = {}
        for k, v in digest["specs"].items():
            if isinstance(v, dict):
                slim_specs[k] = {
                    "type": v.get("type"),
                    "paramKeys": list((v.get("params") or {}).keys()),
                    "handles": v.get("handles"),
                    "outputs": v.get("outputs"),
                }
        digest["specs"] = slim_specs
        compacted = json.dumps(digest, ensure_ascii=False, default=str)
        if len(compacted) <= max_chars:
            return compacted

    if isinstance(digest.get("domOutline"), str) and len(compacted) > max_chars:
        excess = len(compacted) - max_chars + 40
        keep_len = max(120, len(digest["domOutline"]) - excess)
        digest["domOutline"] = digest["domOutline"][:keep_len] + "…"
        compacted = json.dumps(digest, ensure_ascii=False, default=str)
        if len(compacted) <= max_chars:
            return compacted

    if isinstance(digest.get("workflowSummary"), str) and len(compacted) > max_chars:
        excess = len(compacted) - max_chars + 40
        keep_len = max(120, len(digest["workflowSummary"]) - excess)
        digest["workflowSummary"] = digest["workflowSummary"][:keep_len] + "…"
        compacted = json.dumps(digest, ensure_ascii=False, default=str)
        if len(compacted) <= max_chars:
            return compacted

    for drop_key in ("recipe", "specs", "spec", "domOutline", "workflowSummary"):
        if drop_key in digest:
            digest.pop(drop_key, None)
            compacted = json.dumps(digest, ensure_ascii=False, default=str)
            if len(compacted) <= max_chars:
                return compacted

    if "error" in digest and isinstance(digest["error"], str):
        digest["error"] = digest["error"][:240]
        compacted = json.dumps(digest, ensure_ascii=False, default=str)
        if len(compacted) <= max_chars:
            return compacted

    minimal = {
        "_compacted": True,
        "ok": digest.get("ok"),
        "status": digest.get("status"),
        "error": str(digest.get("error") or "")[: max(60, max_chars - 120)] if digest.get("error") else None,
    }
    minimal = {k: v for k, v in minimal.items() if v is not None}
    return json.dumps(minimal, ensure_ascii=False, default=str)


def _compact_tool_call_arguments(fn_name: str, raw_args: str, *, max_chars: int = 500) -> str:
    """Compact oversized historical assistant tool_calls JSON arguments while keeping valid JSON."""
    if len(raw_args) <= max_chars:
        return raw_args
    try:
        data = json.loads(raw_args)
    except Exception:
        data = None
    if not isinstance(data, dict):
        return json.dumps(
            {
                "_compactedArgs": True,
                "tool": fn_name,
                "preview": raw_args[: max(40, max_chars - 80)],
            },
            ensure_ascii=False,
        )
    if fn_name == "canvas_upsert_nodes":
        nodes = data.get("nodes") if isinstance(data.get("nodes"), list) else []
        compact: dict[str, Any] = {
            "_compactedArgs": True,
            "nodeCount": len(nodes),
            "nodeIds": [n.get("id") for n in nodes[:25] if isinstance(n, dict)],
        }
        return json.dumps(compact, ensure_ascii=False, default=str)
    if fn_name == "canvas_upsert_node":
        compact = {
            "_compactedArgs": True,
            "id": data.get("id"),
            "type": data.get("type"),
            "parentId": data.get("parentId"),
            "label": data.get("label"),
            "reason": str(data.get("reason") or "")[:120],
        }
        compact = {k: v for k, v in compact.items() if v is not None and v != ""}
        return json.dumps(compact, ensure_ascii=False, default=str)
    compact = {"_compactedArgs": True}
    for key in ("url", "selector", "nodeId", "id", "pattern", "action", "actionType", "runId", "decision", "reason", "name", "types"):
        if key in data and data[key] is not None:
            val = data[key]
            if isinstance(val, str):
                compact[key] = val[:120]
            elif isinstance(val, list):
                compact[key] = val[:10]
            else:
                compact[key] = val
    if len(compact) == 1:
        compact["keys"] = [str(k) for k in list(data.keys())[:12]]
    dumped = json.dumps(compact, ensure_ascii=False, default=str)
    if len(dumped) > max_chars:
        return json.dumps({"_compactedArgs": True, "tool": fn_name}, ensure_ascii=False)
    return dumped


def _partition_into_atomic_groups(messages: list[dict[str, Any]]) -> list[list[dict[str, Any]]]:
    """Group each assistant(tool_calls) message with all trailing tool replies so pairs are never split."""
    groups: list[list[dict[str, Any]]] = []
    i = 0
    n = len(messages)
    while i < n:
        msg = messages[i]
        if msg.get("role") == "assistant" and msg.get("tool_calls"):
            group = [msg]
            j = i + 1
            while j < n and messages[j].get("role") == "tool":
                group.append(messages[j])
                j += 1
            groups.append(group)
            i = j
        else:
            groups.append([msg])
            i += 1
    return groups


def _append_unique(items: list[str], value: str, *, limit: int) -> None:
    val = value.strip()
    if val and val not in items and len(items) < limit:
        items.append(val)


def _summarize_folded_groups(
    groups: list[list[dict[str, Any]]],
    *,
    current_workflow_summary: str | None = None,
    max_chars: int = 5000,
) -> str:
    """Summarize folded early execution turns without losing URLs, APIs, edits, or latest checks."""
    tool_count = 0
    pages: list[str] = []
    apis: list[str] = []
    selectors: list[str] = []
    edited_nodes: list[str] = []
    removed_nodes: list[str] = []
    scope_issues: list[str] = []
    user_notes: list[str] = []
    last_dry_run: str | None = None
    last_review_str: str | None = None

    for group in groups:
        call_names: dict[str, str] = {}
        first = group[0]
        if first.get("role") == "assistant" and isinstance(first.get("tool_calls"), list):
            for tc in first["tool_calls"]:
                if isinstance(tc, dict):
                    tc_id = str(tc.get("id") or "")
                    fn_obj = tc.get("function") if isinstance(tc.get("function"), dict) else {}
                    fn_name = str(fn_obj.get("name") or "")
                    if tc_id:
                        call_names[tc_id] = fn_name
        elif first.get("role") == "user":
            raw_content = first.get("content")
            if isinstance(raw_content, str):
                text = " ".join(raw_content.split())
                if text and not text.startswith(("当前画布自动试跑的工具结果", "[历史执行上下文压缩摘要")):
                    _append_unique(user_notes, text[:140], limit=6)
            elif isinstance(raw_content, list):
                text_bits = " ".join(
                    str(b.get("text") or "")
                    for b in raw_content
                    if isinstance(b, dict) and b.get("type") == "text"
                ).strip()
                if text_bits:
                    _append_unique(user_notes, text_bits[:140], limit=6)

        for msg in group:
            if msg.get("role") != "tool":
                continue
            tool_count += 1
            fn = call_names.get(str(msg.get("tool_call_id") or ""), "")
            raw = msg.get("content")
            if not isinstance(raw, str):
                continue
            try:
                data = json.loads(raw)
            except Exception:
                continue
            if not isinstance(data, dict):
                continue

            dom = data.get("dom") if isinstance(data.get("dom"), dict) else {}
            url = str(data.get("finalUrl") or data.get("url") or dom.get("url") or "")[:140]
            title = str(data.get("title") or dom.get("title") or "")[:60]
            if url:
                _append_unique(pages, f"{title} ({url})".strip() if title else url, limit=8)

            for api_key in ("capturedJsonApis", "apis"):
                api_list = data.get(api_key)
                if isinstance(api_list, list):
                    for item in api_list[:4]:
                        if isinstance(item, dict) and item.get("url"):
                            method = str(item.get("method") or "GET").upper()
                            _append_unique(apis, f"{method} {str(item['url'])[:120]}", limit=8)

            if data.get("selector"):
                sel_info = f"{str(data['selector'])[:80]}"
                if data.get("matchedCount") is not None:
                    sel_info += f"(命中={data['matchedCount']})"
                _append_unique(selectors, sel_info, limit=8)

            if data.get("nodeId"):
                _append_unique(edited_nodes, str(data["nodeId"]), limit=25)
            for key in ("nodeIds", "nodes"):
                items = data.get(key)
                if isinstance(items, list):
                    for item in items:
                        if isinstance(item, str):
                            _append_unique(edited_nodes, item, limit=25)
                        elif isinstance(item, dict) and (item.get("nodeId") or item.get("id")):
                            _append_unique(edited_nodes, str(item.get("nodeId") or item.get("id")), limit=25)
            if data.get("removed"):
                _append_unique(removed_nodes, str(data["removed"]), limit=15)

            if isinstance(data.get("scopeIssues"), list):
                for issue in data["scopeIssues"]:
                    if isinstance(issue, dict) and issue.get("message"):
                        _append_unique(scope_issues, str(issue["message"])[:120], limit=4)

            if fn == DRY_RUN_TOOL or "runId" in data or "executionStatus" in data:
                fs = data.get("failedStep") if isinstance(data.get("failedStep"), dict) else {}
                fail_label = str(fs.get("slug") or fs.get("nodeId") or "")
                ds = data.get("datasets") if isinstance(data.get("datasets"), dict) else {}
                ds_text = ", ".join(
                    f"{k}:{(v.get('totalCount') if isinstance(v, dict) else v)}"
                    for k, v in list(ds.items())[:4]
                )
                parts = [
                    f"runId={data.get('runId')}" if data.get("runId") else None,
                    f"status={data.get('status') or data.get('executionStatus')}",
                    f"failedStep={fail_label}" if fail_label else None,
                    f"datasets=[{ds_text}]" if ds_text else None,
                    f"error={str(data.get('error'))[:140]}" if data.get("error") else None,
                ]
                last_dry_run = " · ".join(p for p in parts if p)

            if fn == OUTPUT_REVIEW_TOOL or (data.get("status") in ("accepted", "needs_repair") and "checkedSources" in data):
                last_review_str = f"status={data.get('status')} · {str(data.get('reason') or '')[:140]}"

    lines = [
        f"[历史执行上下文压缩摘要：已折叠早期 {len(groups)} 个对话/工具执行组（含 {tool_count} 次工具调用）]",
    ]
    if pages:
        lines.append("- 已勘探页面：" + "；".join(pages))
    if apis:
        lines.append("- 捕获/检查接口：" + "；".join(apis))
    if selectors:
        lines.append("- 已测试选择器：" + "；".join(selectors))
    if edited_nodes:
        lines.append("- 已写入/修改节点：" + ", ".join(edited_nodes))
    if removed_nodes:
        lines.append("- 已移除节点：" + ", ".join(removed_nodes))
    if scope_issues:
        lines.append("- 曾出现作用域告警：" + "；".join(scope_issues))
    if last_dry_run:
        lines.append(f"- 折叠期间最近试跑：{last_dry_run}")
    if last_review_str:
        lines.append(f"- 折叠期间最近验收：{last_review_str}")
    if user_notes:
        lines.append("- 期间用户补充：" + " | ".join(user_notes))
    if current_workflow_summary:
        lines.append(current_workflow_summary)
    lines.append("（如需查看任意节点的完整参数配置，请调用 `canvas_get_workflow`；请基于最新状态继续完成任务。）")

    summary = "\n".join(lines)
    return summary[: max_chars - 24] + "\n…(摘要已裁剪)" if len(summary) > max_chars else summary


def _tighten_tail_messages(messages: list[dict[str, Any]], *, max_budget_chars: int) -> None:
    """Further compact oversized payloads in-place on an outbound/emergency copy to fit budget."""
    if sum(_estimate_message_chars(m) for m in messages) <= max_budget_chars:
        return
    tool_indices = [i for i, m in enumerate(messages) if m.get("role") == "tool"]
    last_tool_idx = tool_indices[-1] if tool_indices else -1
    for i in tool_indices:
        if i == last_tool_idx:
            continue
        content = messages[i].get("content")
        if isinstance(content, str) and len(content) > 700:
            messages[i]["content"] = _compact_tool_payload(content, max_chars=700)

    assistant_tool_indices = [
        i for i, m in enumerate(messages) if m.get("role") == "assistant" and m.get("tool_calls")
    ]
    last_assistant_idx = assistant_tool_indices[-1] if assistant_tool_indices else -1
    for i in assistant_tool_indices:
        if i == last_assistant_idx:
            continue
        for tc in messages[i].get("tool_calls") or []:
            if isinstance(tc, dict) and isinstance(tc.get("function"), dict):
                fn = tc["function"]
                fn["arguments"] = _compact_tool_call_arguments(
                    str(fn.get("name") or ""),
                    str(fn.get("arguments") or "{}"),
                    max_chars=360,
                )

    total = sum(_estimate_message_chars(m) for m in messages)
    if total <= max_budget_chars:
        return

    if tool_indices:
        non_tool_chars = total - sum(
            len(str(messages[i].get("content") or "")) for i in tool_indices
        )
        per_tool_cap = max(800, (max_budget_chars - non_tool_chars) // len(tool_indices))
        for i in tool_indices:
            content = messages[i].get("content")
            if isinstance(content, str) and len(content) > per_tool_cap:
                messages[i]["content"] = _compact_tool_payload(content, max_chars=per_tool_cap)

    total = sum(_estimate_message_chars(m) for m in messages)
    if total <= max_budget_chars:
        return

    for idx, msg in enumerate(messages):
        if idx == 0 and msg.get("role") == "system":
            continue
        content = msg.get("content")
        if isinstance(content, str) and len(content) > 1400:
            msg["content"] = content[:900] + "\n…(长文本已压缩)…\n" + content[-250:]
            if sum(_estimate_message_chars(m) for m in messages) <= max_budget_chars:
                break


def _prepare_outbound_messages(
    conv: list[dict[str, Any]],
    *,
    current_turn: int = 0,
    keep_recent_tools: int = 6,
    allow_vision: bool = True,
    max_context_chars: int = DEFAULT_CONTEXT_BUDGET_CHARS,
    current_workflow_summary: str | None = None,
    aggressive: bool = False,
) -> tuple[list[dict[str, Any]], bool]:
    """Compact stale tool payloads, expire stale screenshots, and fold long histories within budget."""
    effective_keep = min(keep_recent_tools, 2) if aggressive else keep_recent_tools
    tool_indices = [idx for idx, msg in enumerate(conv) if msg.get("role") == "tool"]
    keep_from_idx = tool_indices[-effective_keep] if len(tool_indices) > effective_keep else 0
    stale_tool_max = 600 if aggressive else 1200

    outbound: list[dict[str, Any]] = []
    for idx, msg in enumerate(conv):
        v_turn = msg.get("_geefox_vision_turn")
        if v_turn is not None:
            if not allow_vision or (current_turn - int(v_turn) > 2):
                continue
        clean: dict[str, Any] = {
            k: copy.deepcopy(v) if k in ("tool_calls", "content") else v
            for k, v in msg.items()
            if not str(k).startswith("_geefox_")
        }
        if clean.get("role") == "tool" and idx < keep_from_idx and isinstance(clean.get("content"), str):
            clean["content"] = _compact_tool_payload(clean["content"], max_chars=stale_tool_max)
        elif clean.get("role") == "assistant" and idx < keep_from_idx:
            if isinstance(clean.get("tool_calls"), list):
                for tc in clean["tool_calls"]:
                    if isinstance(tc, dict) and isinstance(tc.get("function"), dict):
                        fn = tc["function"]
                        fn["arguments"] = _compact_tool_call_arguments(
                            str(fn.get("name") or ""),
                            str(fn.get("arguments") or "{}"),
                            max_chars=360 if aggressive else 500,
                        )
            if isinstance(clean.get("content"), str) and len(clean["content"]) > 1000:
                clean["content"] = clean["content"][:600] + "\n…(早期分析已压缩)…\n" + clean["content"][-200:]
        outbound.append(clean)

    total_chars = sum(_estimate_message_chars(m) for m in outbound)
    if total_chars > max_context_chars or aggressive:
        head = [outbound[0]] if outbound and outbound[0].get("role") == "system" else []
        rest = outbound[len(head):]
        groups = _partition_into_atomic_groups(rest)
        anchor_count = 0
        for g in groups:
            if g[0].get("role") in ("assistant", "tool"):
                break
            anchor_count += 1
        anchors = groups[:anchor_count]
        remaining_groups = groups[anchor_count:]

        if len(remaining_groups) > 2:
            base_chars = sum(_estimate_message_chars(m) for m in head) + sum(
                _estimate_message_chars(m) for g in anchors for m in g
            )
            summary_reserve = 3200
            tail_budget = max(4000, max_context_chars - base_chars - summary_reserve)
            tail_groups_rev: list[list[dict[str, Any]]] = []
            tail_chars = 0
            min_keep = 2
            for g in reversed(remaining_groups):
                g_chars = sum(_estimate_message_chars(m) for m in g)
                if len(tail_groups_rev) < min_keep or tail_chars + g_chars <= tail_budget:
                    tail_groups_rev.append(g)
                    tail_chars += g_chars
                else:
                    break
            tail_groups = list(reversed(tail_groups_rev))
            split_idx = len(remaining_groups) - len(tail_groups)
            if split_idx > 0:
                summary_text = _summarize_folded_groups(
                    remaining_groups[:split_idx],
                    current_workflow_summary=current_workflow_summary,
                )
                outbound = (
                    head
                    + [m for g in anchors for m in g]
                    + [{"role": "user", "content": summary_text}]
                    + [m for g in tail_groups for m in g]
                )

        if sum(_estimate_message_chars(m) for m in outbound) > max_context_chars:
            _tighten_tail_messages(outbound, max_budget_chars=max_context_chars)

    has_vision = any(
        isinstance(m.get("content"), list)
        and any(isinstance(block, dict) and block.get("type") == "image_url" for block in m["content"])
        for m in outbound
    )
    return outbound, has_vision


def _format_expired_vision_placeholder(meta: dict[str, Any]) -> str:
    """Format a compact text placeholder replacing an evicted screenshot."""
    url = str(meta.get("url") or "").strip()
    reason = str(meta.get("reason") or "").strip()
    obs = str(meta.get("observation") or "").strip()
    header_parts = ["历史浏览器截图已压缩省略"]
    if url:
        header_parts.append(f"url={url}")
    if reason:
        header_parts.append(f"reason={reason}")
    if obs:
        return f"[{' '.join(header_parts)}；此前视觉观察结论：{obs}]"
    return f"[{' '.join(header_parts)}]"


def _message_has_image(msg: dict[str, Any]) -> bool:
    content = msg.get("content")
    return isinstance(content, list) and any(
        isinstance(block, dict) and block.get("type") == "image_url" for block in content
    )


def _evict_message_image_inplace(msg: dict[str, Any]) -> None:
    """Convert an active screenshot message in-place into its preserved observation text placeholder."""
    meta = msg.get("_geefox_vision_meta")
    if isinstance(meta, dict):
        msg["content"] = _format_expired_vision_placeholder(meta)
    elif isinstance(msg.get("content"), list):
        texts = [
            str(b.get("text") or "")
            for b in msg["content"]
            if isinstance(b, dict) and b.get("type") == "text"
        ]
        msg["content"] = " ".join(texts).strip() or "[历史浏览器截图已压缩省略]"
    msg.pop("_geefox_vision_turn", None)
    msg.pop("_geefox_vision_meta", None)


def _distill_reasoning_observation(reasoning_text: str, *, max_chars: int = 480) -> str:
    clean = " ".join((reasoning_text or "").split()).strip()
    if not clean:
        return ""
    if len(clean) <= max_chars:
        return clean
    head_len = max(120, int(max_chars * 0.65))
    tail_len = max(80, max_chars - head_len - 5)
    return f"{clean[:head_len]} ... {clean[-tail_len:]}"


@dataclass
class AgentWorkingMemory:
    """Session-scoped pinned facts that remain intact across Codex checkpoint compactions."""

    node_specs: dict[str, dict[str, Any]] = field(default_factory=dict)
    dom_findings: dict[str, str] = field(default_factory=dict)
    reconned_pages: list[str] = field(default_factory=list)
    captured_apis: list[str] = field(default_factory=list)
    tested_locators: dict[str, str] = field(default_factory=dict)
    recipes: dict[str, dict[str, Any]] = field(default_factory=dict)
    visual_notes: list[str] = field(default_factory=list)
    last_dry_run: str | None = None
    last_review: str | None = None

    def reset_workflow_scoped(self) -> None:
        """Clear workflow/page-specific findings when switching workflows; keep static node specs."""
        self.dom_findings.clear()
        self.reconned_pages.clear()
        self.captured_apis.clear()
        self.tested_locators.clear()
        self.visual_notes.clear()
        self.last_dry_run = None
        self.last_review = None

    def record_visual_observation(self, url: str, reason: str, observation: str) -> None:
        obs = " ".join((observation or "").split()).strip()[:360]
        if not obs:
            return
        prefix = f"{url[:90]} ({reason[:40]})" if url else (reason[:60] or "页面截图")
        entry = f"{prefix}: {obs}"
        if entry in self.visual_notes:
            self.visual_notes.remove(entry)
        self.visual_notes.append(entry)
        if len(self.visual_notes) > 12:
            del self.visual_notes[:-12]

    def record_tool_result(self, fn_name: str, args: dict[str, Any], result: dict[str, Any]) -> None:
        if not isinstance(result, dict):
            return
        if result.get("ok") is False and fn_name != DRY_RUN_TOOL:
            return

        if fn_name == "canvas_describe_node":
            if isinstance(result.get("specs"), dict):
                for nt, spec in result["specs"].items():
                    if isinstance(spec, dict):
                        self.node_specs[str(nt)] = distill_node_spec(spec)
            elif isinstance(result.get("spec"), dict):
                nt = str(result["spec"].get("type") or args.get("type") or "").strip()
                if nt:
                    self.node_specs[nt] = distill_node_spec(result["spec"])
            return

        if fn_name == "canvas_get_recipe" and isinstance(result.get("recipe"), dict):
            pat = str(result["recipe"].get("pattern") or args.get("pattern") or "").strip()
            if pat:
                self.recipes[pat] = distill_recipe(result["recipe"])
            return

        if fn_name == "actuator_inspect_dom" and isinstance(result.get("tree"), dict):
            sel = str(result.get("selector") or args.get("selector") or "body")
            fc = tuple(str(x) for x in (result.get("frameChain") or args.get("frameChain") or []))
            key = f"{list(fc)}::{sel}" if fc else sel
            outline = distill_dom_tree(result["tree"], max_chars=750)
            self.dom_findings[key] = outline
            while len(self.dom_findings) > 16:
                self.dom_findings.pop(next(iter(self.dom_findings)))
            return

        if fn_name in ("actuator_recon_page", "actuator_interact_and_recon"):
            dom = result.get("dom") if isinstance(result.get("dom"), dict) else {}
            url = str(result.get("finalUrl") or result.get("url") or dom.get("url") or "")[:140]
            title = str(result.get("title") or dom.get("title") or "")[:60]
            if url:
                label = f"{title} ({url})" if title else url
                _append_unique(self.reconned_pages, label, limit=10)
            for col in (dom.get("repeatingCollections") or [])[:2]:
                if isinstance(col, dict) and col.get("containerSelector"):
                    fields = ",".join(
                        str(f.get("suggestedName"))
                        for f in (col.get("candidateFields") or [])[:5]
                        if isinstance(f, dict) and f.get("suggestedName")
                    )
                    self.dom_findings[f"collection:{col['containerSelector']}"] = (
                        f"itemCount={col.get('itemCount')} fields=[{fields}]"
                    )
            for api in (result.get("capturedJsonApis") or [])[:5]:
                if isinstance(api, dict) and api.get("url"):
                    method = str(api.get("method") or "GET").upper()
                    paths = api.get("detectedListPaths") or []
                    path_text = f" lists={paths[:2]}" if paths else ""
                    _append_unique(self.captured_apis, f"{method} {str(api['url'])[:110]}{path_text}", limit=10)
            return

        if fn_name == "actuator_inspect_api":
            for api in (result.get("apis") or [])[:5]:
                if isinstance(api, dict) and api.get("url"):
                    method = str(api.get("method") or "GET").upper()
                    paths = api.get("detectedListPaths") or []
                    path_text = f" lists={paths[:2]}" if paths else ""
                    _append_unique(self.captured_apis, f"{method} {str(api['url'])[:110]}{path_text}", limit=10)
            return

        if fn_name == "actuator_test_locator":
            sel = str(result.get("selector") or args.get("selector") or "").strip()
            if sel:
                fc = result.get("frameChain") or args.get("frameChain") or []
                key = f"{fc}::{sel}" if fc else sel
                self.tested_locators[key] = f"matched={result.get('matchedCount')}"
                while len(self.tested_locators) > 16:
                    self.tested_locators.pop(next(iter(self.tested_locators)))
            return

        if fn_name == DRY_RUN_TOOL:
            fs = result.get("failedStep") if isinstance(result.get("failedStep"), dict) else {}
            fail_label = str(fs.get("slug") or fs.get("nodeId") or "")
            ds = result.get("datasets") if isinstance(result.get("datasets"), dict) else {}
            ds_text = ", ".join(
                f"{k}:{(v.get('totalCount') if isinstance(v, dict) else v)}"
                for k, v in list(ds.items())[:4]
            )
            parts = [
                f"runId={result.get('runId')}" if result.get("runId") else None,
                f"status={result.get('status') or result.get('executionStatus')}",
                f"failedStep={fail_label}" if fail_label else None,
                f"datasets=[{ds_text}]" if ds_text else None,
                f"error={str(result.get('error'))[:140]}" if result.get("error") else None,
            ]
            self.last_dry_run = " · ".join(p for p in parts if p)
            return

        if fn_name == OUTPUT_REVIEW_TOOL:
            self.last_review = f"status={result.get('status')} · {str(result.get('reason') or '')[:140]}"

    def render_markdown(self, *, current_workflow_summary: str = "", max_chars: int = 12_000) -> str:
        sections: list[str] = []

        if self.node_specs:
            spec_lines = []
            for nt, spec in self.node_specs.items():
                spec_lines.append(f"- `{nt}`: {json.dumps(spec, ensure_ascii=False)}")
            sections.append("### 已查节点参数契约（无需重复调用 canvas_describe_node）\n" + "\n".join(spec_lines))

        if self.recipes:
            recipe_lines = [
                f"- `{pat}`: {json.dumps(r, ensure_ascii=False)}"
                for pat, r in self.recipes.items()
            ]
            sections.append("### 已查阅编排蓝图\n" + "\n".join(recipe_lines))

        if self.reconned_pages or self.dom_findings:
            dom_lines = []
            if self.reconned_pages:
                dom_lines.append("- 已勘探页面：" + "；".join(self.reconned_pages))
            for key, outline in list(self.dom_findings.items())[-10:]:
                dom_lines.append(f"- DOM `{key}`：\n{outline}")
            sections.append("### 页面勘探与 DOM 结构发现\n" + "\n".join(dom_lines))

        if self.captured_apis or self.tested_locators:
            api_lines = []
            if self.captured_apis:
                api_lines.append("- JSON 接口：" + "；".join(self.captured_apis))
            if self.tested_locators:
                locs = ", ".join(f"{k}=>{v}" for k, v in self.tested_locators.items())
                api_lines.append(f"- 已测定位器：{locs}")
            sections.append("### 捕获接口与定位器验证\n" + "\n".join(api_lines))

        if self.visual_notes:
            sections.append("### 历史视觉观察结论\n" + "\n".join(f"- {n}" for n in self.visual_notes))

        if self.last_dry_run or self.last_review:
            status_lines = []
            if self.last_dry_run:
                status_lines.append(f"- 最新试跑：{self.last_dry_run}")
            if self.last_review:
                status_lines.append(f"- 最新验收：{self.last_review}")
            sections.append("### 最新试跑与验收状态\n" + "\n".join(status_lines))

        if current_workflow_summary:
            sections.append(f"### 当前画布最新拓扑\n{current_workflow_summary}")

        rendered = "\n\n".join(sections)
        if len(rendered) > max_chars:
            return rendered[: max_chars - 24] + "\n…(工作记忆已裁剪)"
        return rendered


class ContextCompactionManager:
    """Manages append-only Prompt Cache stability, screenshot lifecycle, and Codex checkpoints."""

    def __init__(
        self,
        *,
        compact_trigger_tokens: int = DEFAULT_COMPACT_TRIGGER_TOKENS,
        compact_target_tokens: int = DEFAULT_COMPACT_TARGET_TOKENS,
        tools_tokens: int = 0,
    ) -> None:
        self.compact_trigger_tokens = max(MIN_COMPACT_TRIGGER_TOKENS, int(compact_trigger_tokens))
        self.compact_target_tokens = max(
            MIN_COMPACT_TARGET_TOKENS,
            min(int(compact_target_tokens), int(self.compact_trigger_tokens * 0.75)),
        )
        self.tools_tokens = max(0, int(tools_tokens))
        self.working_memory = AgentWorkingMemory()
        self.last_prompt_tokens: int | None = None
        self.last_usage_msg_count: int = 0
        self.readonly_call_counts: dict[tuple[str, str], int] = {}
        self.last_unannotated_vision_msg: dict[str, Any] | None = None
        self.compaction_count: int = 0
        self._next_compact_floor_tokens: int = self.compact_trigger_tokens

    def record_usage(self, prompt_tokens: int, conv_len: int) -> None:
        if prompt_tokens > 0:
            self.last_prompt_tokens = prompt_tokens
            self.last_usage_msg_count = conv_len

    def adapt_budget_for_emergency(self, observed_tokens: int) -> None:
        base = max(MIN_COMPACT_TRIGGER_TOKENS, observed_tokens or self.compact_trigger_tokens)
        self.compact_trigger_tokens = max(MIN_COMPACT_TRIGGER_TOKENS, int(base * 0.60))
        self.compact_target_tokens = max(
            MIN_COMPACT_TARGET_TOKENS,
            int(self.compact_trigger_tokens * 0.55),
        )
        self._next_compact_floor_tokens = self.compact_trigger_tokens

    def estimate_current_tokens(self, conv: list[dict[str, Any]]) -> int:
        if self.last_prompt_tokens is not None and len(conv) >= self.last_usage_msg_count:
            delta_tokens = sum(_estimate_message_tokens(m) for m in conv[self.last_usage_msg_count:])
            return self.last_prompt_tokens + delta_tokens
        return _estimate_messages_tokens(conv, tools_tokens=self.tools_tokens)

    def should_compact(self, conv: list[dict[str, Any]]) -> bool:
        threshold = max(self.compact_trigger_tokens, self._next_compact_floor_tokens)
        return self.estimate_current_tokens(conv) >= threshold

    def attach_vision_message(
        self,
        conv: list[dict[str, Any]],
        *,
        image_base64: str,
        url: str,
        reason: str,
        turn: int,
    ) -> None:
        if not image_base64:
            return
        msg: dict[str, Any] = {
            "role": "user",
            "content": [
                {
                    "type": "text",
                    "text": (
                        f"[当前浏览器视口截图 url={url} reason={reason}；"
                        "仅供视觉分析页面结构/登录墙/弹窗/验证码，分析后请继续调用工具]"
                    ),
                },
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/jpeg;base64,{image_base64}"},
                },
            ],
            "_geefox_vision_turn": turn,
            "_geefox_vision_meta": {
                "url": url,
                "reason": reason,
                "observation": "",
            },
        }
        conv.append(msg)
        self.last_unannotated_vision_msg = msg

        active_vision = [m for m in conv if _message_has_image(m)]
        while len(active_vision) > MAX_ACTIVE_IMAGES:
            oldest = active_vision.pop(0)
            _evict_message_image_inplace(oldest)
            if oldest is self.last_unannotated_vision_msg:
                self.last_unannotated_vision_msg = None

    def capture_visual_observation(self, assistant_text: str, reasoning_text: str) -> None:
        msg = self.last_unannotated_vision_msg
        if msg is None:
            return
        obs = " ".join((assistant_text or "").split()).strip()[:480]
        if not obs:
            obs = _distill_reasoning_observation(reasoning_text, max_chars=480)
        if obs:
            meta = msg.get("_geefox_vision_meta")
            if isinstance(meta, dict):
                meta["observation"] = obs
                self.working_memory.record_visual_observation(
                    str(meta.get("url") or ""),
                    str(meta.get("reason") or ""),
                    obs,
                )
        self.last_unannotated_vision_msg = None

    def check_duplicate_readonly(self, fn_name: str, args: dict[str, Any]) -> str | None:
        if fn_name in PAGE_MUTATING_TOOLS:
            for k in [key for key in self.readonly_call_counts if key[0] in ("actuator_inspect_dom", "actuator_inspect_api", "actuator_test_locator")]:
                self.readonly_call_counts.pop(k, None)
            return None
        if fn_name in GRAPH_MUTATING_TOOLS or fn_name.startswith("workspace_"):
            for k in [key for key in self.readonly_call_counts if key[0] == "canvas_get_workflow"]:
                self.readonly_call_counts.pop(k, None)
            return None
        if fn_name not in READONLY_DEDUP_TOOLS:
            return None

        canonical = json.dumps(args or {}, sort_keys=True, ensure_ascii=False, default=str)
        dedup_key = (fn_name, canonical)
        count = self.readonly_call_counts.get(dedup_key, 0) + 1
        self.readonly_call_counts[dedup_key] = count

        threshold = 2 if fn_name in STATIC_SPEC_TOOLS else 3
        if count >= threshold:
            return (
                f"你已连续 {count} 次查询完全相同的只读工具 `{fn_name}`，期间页面/画布并未变化。"
                "完整结果及工作记忆已保留在上方上下文中，请直接调用 `canvas_upsert_nodes` / `canvas_upsert_node` "
                "或执行下一步交互操作，不要继续重复查询。"
            )
        return None

    def prepare_outbound(
        self,
        conv: list[dict[str, Any]],
        *,
        allow_vision: bool = True,
    ) -> tuple[list[dict[str, Any]], bool]:
        """Append-only prefix projection: preserves byte-identical history when vision is allowed."""
        outbound: list[dict[str, Any]] = []
        has_vision = False
        for msg in conv:
            if _message_has_image(msg) and not allow_vision:
                meta = msg.get("_geefox_vision_meta")
                if isinstance(meta, dict):
                    outbound.append({
                        "role": str(msg.get("role") or "user"),
                        "content": _format_expired_vision_placeholder(meta),
                    })
                continue
            clean = {k: v for k, v in msg.items() if not str(k).startswith("_geefox_")}
            if _message_has_image(clean):
                has_vision = True
            outbound.append(clean)
        return outbound, has_vision

    async def _generate_llm_handoff_summary(
        self,
        client: Any,
        *,
        model: str,
        folded_groups: list[list[dict[str, Any]]],
    ) -> str | None:
        if not folded_groups:
            return None
        transcript_lines: list[str] = []
        total = 0
        for g in folded_groups:
            for m in g:
                role = str(m.get("role") or "")
                content = m.get("content")
                if isinstance(content, list):
                    content = " ".join(
                        str(b.get("text") or "")
                        for b in content
                        if isinstance(b, dict) and b.get("type") == "text"
                    )
                text = " ".join(str(content or "").split())[:500]
                tcs = m.get("tool_calls")
                tc_names = (
                    ",".join(str((tc.get("function") or {}).get("name") or "") for tc in tcs if isinstance(tc, dict))
                    if isinstance(tcs, list) else ""
                )
                line = f"[{role}]{f' calls=({tc_names})' if tc_names else ''}: {text}"
                if total + len(line) > 12_000:
                    break
                transcript_lines.append(line)
                total += len(line)

        prompt_msgs = [
            {
                "role": "system",
                "content": (
                    "你是上下文交接摘要器。请根据历史执行轨迹，用简洁中文输出 3 个小节：\n"
                    "1. 已确认的关键事实\n"
                    "2. 已排除的失败尝试（避免后续重复踩坑）\n"
                    "3. 下一步应立即执行的动作\n"
                    "总字数控制在 400 字以内。"
                ),
            },
            {
                "role": "user",
                "content": "\n".join(transcript_lines),
            },
        ]

        async def _call() -> str:
            stream = await client.chat.completions.create(
                model=model,
                messages=prompt_msgs,
                temperature=0.1,
                stream=True,
            )
            collected = ""
            try:
                async for chunk in stream:
                    if not getattr(chunk, "choices", None):
                        continue
                    delta = chunk.choices[0].delta
                    if getattr(delta, "content", None):
                        collected += str(delta.content)
            finally:
                for close_name in ("aclose", "close"):
                    close_fn = getattr(stream, close_name, None)
                    if callable(close_fn):
                        res = close_fn()
                        if inspect.isawaitable(res):
                            await res
                        break
            return collected.strip()

        try:
            text = await asyncio.wait_for(_call(), timeout=LLM_COMPACTION_TIMEOUT_SEC)
            return text[:1500] if text else None
        except Exception:
            return None

    async def compact_checkpoint(
        self,
        conv: list[dict[str, Any]],
        *,
        system_prompt: str,
        current_workflow_summary: str,
        client: Any | None = None,
        model: str = "",
        mode: Literal["checkpoint", "emergency"] = "checkpoint",
        allow_llm_summary: bool = True,
    ) -> dict[str, Any] | None:
        """Perform a one-shot Codex checkpoint compaction committing a clean prefix back to `conv`."""
        if len(conv) <= 1:
            return None

        before_tokens = self.estimate_current_tokens(conv)
        rest = copy.deepcopy(conv[1:])
        groups = _partition_into_atomic_groups(rest)

        anchor_count = 0
        for g in groups:
            if g[0].get("role") in ("assistant", "tool"):
                break
            anchor_count += 1
        anchors = groups[:anchor_count]
        remaining_groups = groups[anchor_count:]

        for g in anchors:
            for m in g:
                if _message_has_image(m):
                    _evict_message_image_inplace(m)
                if mode == "emergency" and isinstance(m.get("content"), str) and len(m["content"]) > 3000:
                    txt = m["content"]
                    m["content"] = txt[:1500] + "\n…(早期长输入已压缩)…\n" + txt[-600:]

        min_keep = 1 if (mode == "emergency" and len(remaining_groups) >= 2) else CHECKPOINT_MIN_TAIL_GROUPS
        static_tokens = self.tools_tokens + _estimate_text_tokens(system_prompt) + sum(
            _estimate_message_tokens(m) for g in anchors for m in g
        )
        available_history_tokens = max(2000, self.compact_target_tokens - static_tokens - 1500)
        tail_token_budget = max(1200, min(18_000, int(available_history_tokens * 0.60)))

        tail_groups_rev: list[list[dict[str, Any]]] = []
        tail_tokens = 0
        for g in reversed(remaining_groups):
            g_tokens = sum(_estimate_message_tokens(m) for m in g)
            if len(tail_groups_rev) >= CHECKPOINT_MAX_TAIL_GROUPS:
                break
            if len(tail_groups_rev) < min_keep or tail_tokens + g_tokens <= tail_token_budget:
                tail_groups_rev.append(g)
                tail_tokens += g_tokens
            else:
                break

        tail_groups = list(reversed(tail_groups_rev))
        split_idx = max(0, len(remaining_groups) - len(tail_groups))
        folded_groups = remaining_groups[:split_idx]

        # Evict all images from folded groups and enforce active-image cap on surviving tail
        for g in folded_groups:
            for m in g:
                if _message_has_image(m):
                    _evict_message_image_inplace(m)

        max_tail_images = 0 if mode == "emergency" else MAX_ACTIVE_IMAGES
        tail_msgs = [m for g in tail_groups for m in g]
        active_tail_imgs = [m for m in tail_msgs if _message_has_image(m)]
        while len(active_tail_imgs) > max_tail_images:
            _evict_message_image_inplace(active_tail_imgs.pop(0))

        llm_handoff: str | None = None
        if (
            mode == "checkpoint"
            and allow_llm_summary
            and client is not None
            and model
            and len(folded_groups) >= 4
        ):
            llm_handoff = await self._generate_llm_handoff_summary(
                client,
                model=model,
                folded_groups=folded_groups,
            )

        pinned_md = self.working_memory.render_markdown(
            current_workflow_summary=current_workflow_summary,
            max_chars=6_000 if mode == "emergency" else 12_000,
        )
        folded_digest = (
            _summarize_folded_groups(folded_groups, max_chars=3000)
            if folded_groups
            else ""
        )

        checkpoint_sections: list[str] = []
        if folded_groups or pinned_md or llm_handoff:
            header = (
                f"[Codex 上下文检查点压缩（{mode}）：已折叠早期 {len(folded_groups)} 个执行组；以下为持久工作记忆与当前最新进展]"
            )
            checkpoint_sections.append(header)
            if llm_handoff:
                checkpoint_sections.append(f"### 阶段交接摘要\n{llm_handoff}")
            if pinned_md:
                checkpoint_sections.append(pinned_md)
            if folded_digest:
                checkpoint_sections.append(folded_digest)

        anchor_msgs = [m for g in anchors for m in g]
        new_conv: list[dict[str, Any]] = [{"role": "system", "content": system_prompt}]
        new_conv.extend(anchor_msgs)
        if checkpoint_sections:
            new_conv.append({"role": "user", "content": "\n\n".join(checkpoint_sections)})
        new_conv.extend(tail_msgs)

        target_char_budget = max(6000, int(self.compact_target_tokens * 2.5))
        if mode == "emergency" or _estimate_messages_tokens(new_conv, tools_tokens=self.tools_tokens) >= before_tokens:
            tail_only = new_conv[1:]
            _tighten_tail_messages(tail_only, max_budget_chars=target_char_budget)

        after_tokens = _estimate_messages_tokens(new_conv, tools_tokens=self.tools_tokens)
        if mode == "checkpoint" and not folded_groups and after_tokens >= before_tokens:
            return None

        conv[:] = new_conv
        if self.last_unannotated_vision_msg is not None and not any(
            m is self.last_unannotated_vision_msg for m in conv
        ):
            self.last_unannotated_vision_msg = None

        # Clear browser read-only dedup counters after checkpoint (keep static node_spec dedup)
        for k in [key for key in self.readonly_call_counts if key[0] not in STATIC_SPEC_TOOLS]:
            self.readonly_call_counts.pop(k, None)

        self.last_prompt_tokens = None
        self.last_usage_msg_count = 0
        self.compaction_count += 1
        self._next_compact_floor_tokens = max(
            self.compact_trigger_tokens,
            after_tokens + max(2500, int(self.compact_target_tokens * 0.35)),
        )

        return {
            "beforeTokens": before_tokens,
            "afterTokens": after_tokens,
            "foldedGroups": len(folded_groups),
            "preservedSpecs": len(self.working_memory.node_specs),
            "mode": mode,
        }
