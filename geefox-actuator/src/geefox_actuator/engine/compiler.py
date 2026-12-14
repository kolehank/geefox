"""GFlow IR Graph Compiler & Static Validator."""

from __future__ import annotations

from dataclasses import dataclass, field
from geefox_actuator.models.ir import GFlowEdge, GFlowNode, GFlowWorkflow
from geefox_actuator.protocol import get_node_spec_map


class LoopBreakSignal(Exception):
    def __init__(self, reason: str = "") -> None:
        super().__init__(reason)
        self.reason = reason


class LoopContinueSignal(Exception):
    def __init__(self, reason: str = "") -> None:
        super().__init__(reason)
        self.reason = reason


@dataclass
class CompiledWorkflow:
    workflow: GFlowWorkflow
    nodes_by_id: dict[str, GFlowNode] = field(default_factory=dict)
    outgoing: dict[str, list[GFlowEdge]] = field(default_factory=dict)
    incoming: dict[str, list[GFlowEdge]] = field(default_factory=dict)
    children_by_parent: dict[str | None, list[GFlowNode]] = field(default_factory=dict)
    entry_node_id: str | None = None
    warnings: list[str] = field(default_factory=list)

    def next_targets(self, node_id: str, handle: str = "out") -> list[str]:
        edges = self.outgoing.get(node_id, [])
        # Do not follow edges crossing into a child container via "body"/"try" when looking for "out"
        matched = [
            e.target
            for e in edges
            if (e.sourceHandle or "out") == handle
            or (handle == "out" and (e.sourceHandle in ("", "default", "next", "output")))
        ]
        # Filter out children whose parentId differs from current node's parentId unless handle explicitly routes out
        cur_node = self.nodes_by_id.get(node_id)
        cur_parent = cur_node.parentId if cur_node else None
        result: list[str] = []
        for tid in matched:
            tnode = self.nodes_by_id.get(tid)
            if tnode and tnode.parentId == cur_parent:
                result.append(tid)
            elif handle in ("catch", "if_true", "else"):
                result.append(tid)
        return result

    def container_entry_ids(self, container_id: str) -> list[str]:
        children = [n for n in self.children_by_parent.get(container_id, []) if not n.disabled]
        if children:
            child_ids = {c.id for c in children}
            has_sibling_incoming = {
                e.target
                for e in self.workflow.edges
                if e.source in child_ids and e.target in child_ids
            }
            roots = [c for c in children if c.id not in has_sibling_incoming]
            roots.sort(key=lambda n: (n.position.y, n.position.x))
            return [r.id for r in roots]

        # Fallback: support explicit edge with sourceHandle in ("body", "try")
        edges = self.outgoing.get(container_id, [])
        return [e.target for e in edges if e.sourceHandle in ("body", "try")]


def compile_workflow(workflow: GFlowWorkflow, extension_types: set[str] | None = None) -> CompiledWorkflow:
    known_types = get_node_spec_map().keys() | (extension_types or set())
    compiled = CompiledWorkflow(workflow=workflow)

    seen_slugs: set[str] = set()
    for node in workflow.nodes:
        compiled.nodes_by_id[node.id] = node
        compiled.children_by_parent.setdefault(node.parentId, []).append(node)
        if node.type not in known_types:
            compiled.warnings.append(f"Unknown node type '{node.type}' on node '{node.id}'.")
        if node.slug in seen_slugs:
            compiled.warnings.append(f"Duplicate node slug '{node.slug}'; downstream references may shadow.")
        seen_slugs.add(node.slug)

    for edge in workflow.edges:
        if edge.source in compiled.nodes_by_id and edge.target in compiled.nodes_by_id:
            compiled.outgoing.setdefault(edge.source, []).append(edge)
            compiled.incoming.setdefault(edge.target, []).append(edge)

    top_nodes = [n for n in compiled.children_by_parent.get(None, []) if not n.disabled]
    start_nodes = [n for n in top_nodes if n.type == "flow.start"]
    if start_nodes:
        compiled.entry_node_id = start_nodes[0].id
    elif top_nodes:
        top_ids = {n.id for n in top_nodes}
        targets = {e.target for e in workflow.edges if e.source in top_ids and e.target in top_ids}
        roots = [n for n in top_nodes if n.id not in targets]
        roots.sort(key=lambda n: (n.position.x, n.position.y))
        compiled.entry_node_id = roots[0].id if roots else top_nodes[0].id

    return compiled


def check_template_bindings(node: GFlowNode) -> None:
    """Keep a template with an unbound connection from silently using a local default."""
    bindings = getattr(node, "templateSetup", None)
    if not bindings:
        return
    if not isinstance(bindings, list):
        raise ValueError("模板的节点配置清单无效。")
    config = node.config
    spec = get_node_spec_map().get(node.type, {})
    params = {param["key"]: param for param in spec.get("params", [])}
    defaults = spec.get("defaultConfig", {})
    for binding in bindings:
        if not isinstance(binding, dict) or not isinstance(binding.get("key"), str) or not binding["key"].strip():
            raise ValueError("模板的节点配置清单无效。")
        key = binding["key"]
        param = params.get(key, {})
        conditions = param.get("showWhen", {})
        if node.type == "output.emit" and key == "webhookUrl":
            conditions = {"outputTargets": ["webhook"]}
        if node.type == "output.emit" and key == "exportPath":
            conditions = {"outputTargets": ["local_file"]}
        if any(not _matches_condition(config.get(field, defaults.get(field)), allowed)
               for field, allowed in conditions.items()):
            continue
        if node.type == "output.emit" and key in ("webhookTargetId", "webhookUrl"):
            if _has_template_value(config.get("webhookTargetId")) or _has_template_value(config.get("webhookUrl")):
                continue
        elif _has_template_value(config.get(key)):
            continue
        label = param.get("label") or key
        raise ValueError(f"节点「{node.label}」缺少模板配置「{label}」，请在画布中选择或填写后再运行。")


def _matches_condition(value: object, allowed: list) -> bool:
    return any(item in allowed for item in value) if isinstance(value, list) else value in allowed


def _has_template_value(value: object) -> bool:
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, dict):
        field = {"ref": "path", "expr": "expr", "template": "template", "literal": "value"}.get(str(value.get("$kind")))
        if field:
            return _has_template_value(value.get(field))
    if isinstance(value, (list, dict)):
        return bool(value)
    return value is not None
