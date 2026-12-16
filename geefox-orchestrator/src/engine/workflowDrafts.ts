import { getLocale, t } from "@/i18n";
import { localizeNodeSpec } from "@/i18n/nodeSpecsI18n";
import { NODE_SPEC_MAP, type GFlowWorkflow } from "@/protocol/types";

const STORAGE_KEY = "dscrawler.workflow-drafts.v1";

export interface WorkflowDraft {
  workflow: GFlowWorkflow;
  savedAt: number;
}

interface Drafts {
  activeId?: string;
  entries: WorkflowDraft[];
}

export function createWorkflow(name = t("新建爬虫编排规则"), withStart = false): GFlowWorkflow {
  const start = localizeNodeSpec(NODE_SPEC_MAP["flow.start"], getLocale());
  return {
    version: "1.0",
    id: `wf_${crypto.randomUUID()}`,
    name,
    description: "",
    inputs: [],
    stateSchema: [{ name: "items", type: "array", initialValue: [] }],
    nodes: withStart ? [{
      id: "start",
      slug: "start",
      type: "flow.start",
      label: start.label,
      position: { x: 80, y: 180 },
      config: structuredClone(start.defaultConfig),
    }] : [],
    edges: [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseWorkflow(value: unknown): GFlowWorkflow {
  if (!isObject(value) || typeof value.id !== "string" || !value.id || typeof value.name !== "string"
    || value.version !== "1.0" || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    throw new Error(t("请选择 DsCrawler 1.0 工作流 JSON。"));
  }
  if (value.templateSetup !== undefined && value.templateSetup !== true) {
    throw new Error(t("模板的节点配置清单无效。"));
  }
  const parents = new Map<string, string | null>();
  for (const node of value.nodes) {
    if (!isObject(node) || typeof node.id !== "string" || !node.id || parents.has(node.id)
      || [node.type, node.slug, node.label].some((field) => typeof field !== "string")
      || !isObject(node.position) || !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)
      || !isObject(node.config) || (node.parentId != null && typeof node.parentId !== "string")) {
      throw new Error(t("工作流中存在无效或重复的节点。"));
    }
    if (node.templateSetup !== undefined && (!Array.isArray(node.templateSetup)
      || node.templateSetup.some((binding) => !isObject(binding) || typeof binding.key !== "string" || !binding.key.trim()
        || typeof binding.kind !== "string" || !["profile", "target", "value"].includes(binding.kind)))) {
      throw new Error(t("模板的节点配置清单无效。"));
    }
    parents.set(node.id, typeof node.parentId === "string" ? node.parentId : null);
  }
  for (const id of parents.keys()) {
    const visited = new Set([id]);
    for (let parent = parents.get(id); parent; parent = parents.get(parent)) {
      if (!parents.has(parent) || visited.has(parent)) throw new Error(t("工作流的容器层级无效。"));
      visited.add(parent);
    }
  }
  if (!value.edges.every((edge) => isObject(edge) && typeof edge.id === "string"
    && typeof edge.source === "string" && parents.has(edge.source)
    && typeof edge.target === "string" && parents.has(edge.target))) {
    throw new Error(t("工作流中存在无效的连线。"));
  }
  for (const key of ["inputs", "stateSchema"]) {
    const fields = value[key];
    if (fields !== undefined && (!Array.isArray(fields) || !fields.every((field) => isObject(field)
      && typeof field.name === "string" && typeof field.type === "string"))) {
      throw new Error(t("工作流中的输入或全局变量定义无效。"));
    }
  }
  return { inputs: [], stateSchema: [], ...value } as unknown as GFlowWorkflow;
}

function readDrafts(): Drafts {
  const raw = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(STORAGE_KEY.replace("dscrawler", "geefox"));
  if (!raw) return { entries: [] };
  try {
    const parsed = JSON.parse(raw) as Drafts;
    if (!parsed || !Array.isArray(parsed.entries)) return { entries: [] };
    return parsed;
  } catch {
    // Corrupted local storage must not break the whole workbench menu.
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    return { entries: [] };
  }
}

export function listDrafts(): WorkflowDraft[] {
  return readDrafts().entries;
}

export function restoreDraft(): GFlowWorkflow | undefined {
  try {
    const { activeId, entries } = readDrafts();
    const draft = entries.find(({ workflow }) => workflow.id === activeId);
    return draft ? parseWorkflow(draft.workflow) : undefined;
  } catch {
    return undefined;
  }
}

export function saveDraft(workflow: GFlowWorkflow, activate = true): WorkflowDraft[] {
  const { activeId, entries } = readDrafts();
  const next = [{ workflow, savedAt: Date.now() }, ...entries.filter((draft) => draft.workflow.id !== workflow.id)];
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    activeId: activate ? workflow.id : activeId, entries: next,
  } satisfies Drafts));
  return next;
}

export function deleteDraft(id: string): WorkflowDraft[] {
  const { activeId, entries } = readDrafts();
  const next = entries.filter(({ workflow }) => workflow.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify({
    activeId: activeId === id ? undefined : activeId,
    entries: next,
  } satisfies Drafts));
  return next;
}

export function copyWorkflow(workflow: GFlowWorkflow): GFlowWorkflow {
  return { ...workflow, id: `wf_${crypto.randomUUID()}` };
}
