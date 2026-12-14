import { create } from "zustand";
import { readSse } from "@/engine/sse";
import { saveDraft } from "@/engine/workflowDrafts";
import type { AgentChangesReport } from "@/components/agent/AgentChanges";
import { summarizeAgentChanges } from "@/components/agent/AgentChanges";
import { patchWorkflow, useWorkflowStore, workflowSessionId, workspaceSessionId } from "./useWorkflowStore";
import { t, getLocale, translateRuntimeMessage } from "@/i18n";
import type { GFlowWorkflow, GraphPatchOp, RunReceipt, WorkflowOperation, WorkflowOperationResult } from "@/protocol/types";

export interface LLMFormConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  supportsVision?: boolean | null;
}

export interface QueuedAgentPrompt {
  id: string;
  content: string;
  threadId: string | null;
  createdAt: string;
}

export interface AgentRetryState {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  retryAt: number;
  reason?: string;
}

export interface ReconSummary {
  dom?: {
    url?: string;
    title?: string;
    repeatingCollections?: Array<{ containerSelector: string; itemCount: number }>;
    paginationControls?: unknown[];
  };
  capturedJsonApis?: unknown[];
  diagnostics?: {
    httpStatus?: number | null;
    warnings?: string[];
    suspectedLoginWall?: boolean;
    suspectedBotChallenge?: boolean;
    emptyOrSkeleton?: boolean;
  };
}

export interface DryRunReport {
  status: string;
  stage?: "preflight";
  durationMs?: number;
  error?: string | null;
  datasets?: Record<string, { totalCount: number }>;
  failedStep?: { slug: string; label: string; iteration?: number | null; hasReplayCheckpoint?: boolean } | null;
}

export interface OutputReviewReport {
  status: "accepted" | "needs_repair";
  reason: string;
  issues: string[];
  checkedSources: Array<{ source: "dataset" | "node"; name: string; totalCount: number }>;
}

export interface ToolArgs {
  id?: string;
  nodeId?: string;
  selector?: string;
  reason?: string;
  name?: string;
  urlPattern?: string;
  pattern?: string;
  nodes?: Array<{ id?: string }>;
  types?: string[];
  actionType?: string;
}

export interface ToolResult {
  ok?: boolean;
  error?: string;
  stepError?: string | null;
  inputPreview?: Record<string, unknown> | null;
  outputSample?: unknown;
  textPreviews?: Array<{ path: Array<string | number>; originalLength: number; previewLength: number }>;
  pageRecovery?: "live" | "reopened";
  replayMode?: "tab_open";
  target?: { name: string };
}

export interface NodeSetupItem {
  nodeType: string;
  label: string;
  packageId: string;
  packageName: string;
  status: string;
  usable: boolean;
  missingFields: string[];
  requiredAction: string;
  reason: string;
}

export interface NodeSetupPayload {
  summary: string;
  nodes: NodeSetupItem[];
  canProceedWithout?: boolean;
}

export interface UserQuestionOption {
  value: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UserQuestionItem {
  id: string;
  question: string;
  multiSelect?: boolean;
  allowCustom?: boolean;
  options: UserQuestionOption[];
}

export interface UserQuestionPayload {
  title: string;
  description?: string;
  questions: UserQuestionItem[];
}

export interface ScheduleDraftPayload {
  name?: string;
  label?: string;
  mode: "once" | "interval" | "window_interval" | "cron";
  config: Record<string, unknown>;
  overlapPolicy?: "skip" | "queue";
  misfirePolicy?: "skip" | "run_once_if_within";
  proxyMode?: "inherit" | "default" | "profile" | "direct";
  proxyId?: string | null;
  proxyName?: string | null;
  summary?: string;
  nextRuns?: string[];
}

export interface ScheduleActionPayload {
  action: "created" | "proposed";
  ruleId: string;
  ruleName: string;
  title?: string;
  description?: string;
  reason?: string;
  summary?: string;
  proxyMode?: "inherit" | "default" | "profile" | "direct";
  proxyId?: string | null;
  proxyName?: string | null;
  nextRuns?: string[];
  schedule?: Record<string, unknown>;
  suggested?: ScheduleDraftPayload | null;
  presets?: ScheduleDraftPayload[];
  resolvedStatus?: "created" | "dismissed";
  createdSchedule?: Record<string, unknown>;
}

export type AgentEvent =
  | { type: "status"; content?: string }
  | { type: "retry"; attempt: number; maxRetries: number; delayMs: number; reason?: string }
  | { type: "compaction"; beforeTokens: number; afterTokens: number; foldedGroups: number; preservedSpecs?: number; mode?: "checkpoint" | "emergency" }
  | { type: "thinking"; content?: string; turnId?: string }
  | { type: "done" }
  | { type: "text_delta"; content: string; turnId?: string }
  | { type: "text_discard"; turnId: string; discardThinking?: boolean }
  | { type: "error"; content: string }
  | { type: "graph_patch"; patches: GraphPatchOp[] }
  | { type: "workflow_operation"; requestId: string; operation: WorkflowOperation }
  | { type: "recon_summary"; recon: ReconSummary }
  | { type: "dry_run_report"; report: DryRunReport; run?: RunReceipt }
  | { type: "output_review"; report: OutputReviewReport }
  | { type: "node_setup_required"; payload: NodeSetupPayload }
  | { type: "user_question"; payload: UserQuestionPayload }
  | { type: "schedule_action"; payload: ScheduleActionPayload }
  | { type: "tool_call"; toolName: string; toolArgs: ToolArgs }
  | { type: "tool_result"; toolName: string; toolResult: ToolResult | null };

export type AgentFeedPart =
  | { type: "changes"; report: AgentChangesReport }
  | { type: "thinking"; content: string; turnId?: string }
  | { type: "text"; content: string; turnId?: string }
  | { type: "error"; content: string }
  | { type: "tool_call"; toolName: string; toolArgs: ToolArgs; result?: ToolResult | null }
  | Extract<AgentEvent, { type: "compaction" | "recon_summary" | "dry_run_report" | "output_review" | "node_setup_required" | "user_question" | "schedule_action" }>;

export interface AgentFeedItem {
  id: string;
  role: "user" | "assistant";
  parts: AgentFeedPart[];
}

export interface AgentThreadSummary {
  id: string;
  ruleId: string;
  title: string;
  messageCount: number;
  lastStatus: "idle" | "running" | "done" | "error";
  preview: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentThreadRecord extends AgentThreadSummary {
  messages: AgentFeedItem[];
}
const LOCAL_PREFIX = "dscrawler_agent_threads_v1:";
const LEGACY_LOCAL_PREFIX = "geefox_agent_threads_v1:";
const STREAM_CONNECT_MAX_RETRIES = 5;
const STREAM_CONNECT_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 32000] as const;
const RETRYABLE_CONNECT_HTTP_STATUS = new Set([429, 502, 503, 504]);
const BROWSER_TOOLS = new Set([
  "actuator_recon_page",
  "actuator_interact_and_recon",
  "actuator_test_locator",
  "actuator_inspect_dom",
  "actuator_inspect_api",
  "actuator_view_screenshot",
]);

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function summarizeFeedPart(part: AgentFeedPart): string | null {
  switch (part.type) {
    case "recon_summary": {
      const { dom, capturedJsonApis, diagnostics } = part.recon;
      const lines: string[] = [];
      if (dom?.url || dom?.title) {
        lines.push(`勘探页面：${dom.title || ""} (${dom.url || ""})`.trim());
      }
      const cols = dom?.repeatingCollections ?? [];
      if (cols.length) {
        lines.push(`识别列表：${cols.slice(0, 2).map((c) => `${c.containerSelector}[${c.itemCount}]`).join(", ")}`);
      }
      if (capturedJsonApis?.length) {
        const urls = capturedJsonApis
          .slice(0, 3)
          .map((item) => (item && typeof item === "object" && "url" in item ? String((item as { url?: unknown }).url ?? "").slice(0, 100) : ""))
          .filter(Boolean);
        lines.push(`捕获 JSON 接口 ${capturedJsonApis.length} 个${urls.length ? ` (${urls.join(", ")})` : ""}`);
      }
      if (diagnostics?.warnings?.length) {
        lines.push(`页面诊断告警：${diagnostics.warnings.join("；")}`);
      }
      return lines.length ? lines.join("；") : null;
    }
    case "dry_run_report": {
      const r = part.report;
      const parts = [`试跑状态=${r.status}`];
      if (r.failedStep?.slug) {
        parts.push(`失败节点=${r.failedStep.slug}${r.failedStep.iteration != null ? `#${r.failedStep.iteration + 1}` : ""}`);
      }
      if (r.error) parts.push(`错误=${r.error}`);
      const ds = Object.entries(r.datasets ?? {}).map(([k, v]) => `${k}:${v.totalCount}条`);
      if (ds.length) parts.push(`数据集=${ds.join(",")}`);
      return parts.join("；");
    }
    case "output_review": {
      const r = part.report;
      const issueText = r.issues?.length ? ` 问题=${r.issues.join("；")}` : "";
      return `数据验收=${r.status}（${r.reason}）${issueText}`;
    }
    case "changes": {
      const changed = (part.report.nodes ?? [])
        .slice(0, 8)
        .map((n) => `${n.kind}:${n.label || n.id}(${n.id})`)
        .join(", ");
      return changed ? `画布改动：${changed}` : null;
    }
    case "user_question": {
      const qs = (part.payload.questions ?? []).map((q) => q.question).filter(Boolean).join(" / ");
      return qs ? `向用户提问：${part.payload.title || ""} (${qs})`.trim() : null;
    }
    case "node_setup_required": {
      const nts = (part.payload.nodes ?? []).map((n) => n.nodeType).filter(Boolean).join(", ");
      return nts ? `提示配置节点：${nts}` : null;
    }
    case "error":
      return `执行失败：${part.content}`;
    default:
      return null;
  }
}

export function buildAgentHistoryMessages(
  priorMessages: AgentFeedItem[],
  latestContent: string,
): Array<{ role: "user" | "assistant"; content: string }> {
  const recent = priorMessages.slice(-16);
  const history: Array<{ role: "user" | "assistant"; content: string }> = [];

  for (const item of recent) {
    const textBlocks = item.parts.flatMap((part) => (part.type === "text" && part.content.trim() ? [part.content.trim()] : []));
    const metaSummaries: string[] = [];
    for (const part of item.parts) {
      const s = summarizeFeedPart(part);
      if (s) metaSummaries.push(s);
    }
    let metaBlock = metaSummaries.join("\n");
    if (metaBlock.length > 700) {
      metaBlock = metaBlock.slice(0, 697) + "…";
    }
    const sections = [...textBlocks];
    if (metaBlock) {
      sections.push(`[操作上下文摘要]\n${metaBlock}`);
    }
    const combined = sections.join("\n\n").trim();
    if (combined) {
      history.push({ role: item.role, content: combined });
    }
  }

  history.push({ role: "user", content: latestContent });
  return history;
}

function threadKey(workflowId: string, threadId: string) {
  return `${workflowId}::${threadId}`;
}

function summarizeThread(thread: AgentThreadRecord): AgentThreadSummary {
  const { messages: _, ...summary } = thread;
  return summary;
}

function deriveTitle(messages: AgentFeedItem[], fallback = t("新对话")): string {
  for (const item of messages) {
    if (item.role !== "user") continue;
    const text = item.parts.find((p): p is { type: "text"; content: string } => p.type === "text")?.content?.trim();
    if (text) return text.length > 42 ? text.slice(0, 42) + "…" : text;
  }
  return fallback;
}

function derivePreview(messages: AgentFeedItem[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    for (let j = item.parts.length - 1; j >= 0; j--) {
      const part = item.parts[j];
      if (part.type === "text" && part.content.trim()) {
        const clean = part.content.trim().replace(/\s+/g, " ");
        return clean.length > 72 ? clean.slice(0, 72) + "…" : clean;
      }
      if (part.type === "error" && part.content.trim()) {
        return part.content.trim().slice(0, 72);
      }
    }
  }
  return "";
}

function readLocalThreads(workflowId: string): AgentThreadRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_PREFIX + workflowId) ?? localStorage.getItem(LEGACY_LOCAL_PREFIX + workflowId);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLocalThreads(workflowId: string, threads: AgentThreadRecord[]) {
  try {
    if (!threads.length) localStorage.removeItem(LOCAL_PREFIX + workflowId);
    else localStorage.setItem(LOCAL_PREFIX + workflowId, JSON.stringify(threads.slice(0, 30)));
  } catch {
    // Ignore storage quota / restricted context errors.
  }
}

function removeLocalThreads(workflowId: string) {
  try {
    localStorage.removeItem(LOCAL_PREFIX + workflowId);
  } catch {
    // Ignore
  }
}

export function applyAgentEvent(parts: AgentFeedPart[], event: AgentEvent): AgentFeedPart[] {
  switch (event.type) {
    case "thinking": {
      if (!event.content) return parts;
      const last = parts.at(-1);
      if (last?.type === "thinking" && last.turnId === event.turnId) {
        return [...parts.slice(0, -1), { type: "thinking", content: last.content + event.content, turnId: event.turnId }];
      }
      return [...parts, { type: "thinking", content: event.content, turnId: event.turnId }];
    }
    case "text_delta": {
      if (!event.content) return parts;
      const last = parts.at(-1);
      if (last?.type === "text" && last.turnId === event.turnId) {
        return [...parts.slice(0, -1), { type: "text", content: last.content + event.content, turnId: event.turnId }];
      }
      return [...parts, { type: "text", content: event.content, turnId: event.turnId }];
    }
    case "text_discard": {
      const next = parts.filter((part) => !(
        (part.type === "text" || (event.discardThinking && part.type === "thinking"))
        && part.turnId === event.turnId
      ));
      return next.length === parts.length ? parts : next;
    }
    case "compaction":
    case "tool_call":
    case "recon_summary":
    case "output_review":
    case "node_setup_required":
    case "user_question":
    case "schedule_action":
      return [...parts, event];
    case "dry_run_report":
      return [...parts, { type: event.type, report: event.report }];
    case "tool_result": {
      const index = parts.findIndex((part) =>
        part.type === "tool_call" && part.toolName === event.toolName && part.result === undefined
      );
      return index < 0 ? parts : parts.map((part, i) =>
        i === index && part.type === "tool_call" ? { ...part, result: event.toolResult } : part
      );
    }
    case "error":
      return [...parts, { type: "error", content: event.content }];
    default:
      return parts;
  }
}

async function persistRemoteThread(thread: AgentThreadRecord): Promise<AgentThreadRecord> {
  const payload = {
    title: thread.title,
    messages: thread.messages,
    lastStatus: thread.lastStatus,
    preview: thread.preview,
  };
  try {
    const resp = await fetch(
      `/api/actuator/desktop/rules/${encodeURIComponent(thread.ruleId)}/agent-threads/${encodeURIComponent(thread.id)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      },
    );
    if (resp.ok) return await resp.json();
  } catch {
    // Fall back to local persistence when running standalone Orchestrator without Desktop backend.
  }
  const existing = readLocalThreads(thread.ruleId);
  const next = [thread, ...existing.filter((item) => item.id !== thread.id)];
  writeLocalThreads(thread.ruleId, next);
  return thread;
}

function emitAgentWorkflowUpdated(workflow: GFlowWorkflow, immediate = false) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("dscrawler:agent-workflow-updated", {
    detail: { workflow, immediate },
  }));
}

interface AgentChatState {
  threadsByWorkflow: Record<string, AgentThreadSummary[]>;
  threadCache: Record<string, AgentThreadRecord>;
  activeThreadIdByWorkflow: Record<string, string | null | undefined>;
  draftInputByWorkflow: Record<string, string>;
  queuedPromptsByWorkflow: Record<string, QueuedAgentPrompt[]>;
  loadedWorkflows: Record<string, boolean>;
  loadingWorkflows: Record<string, boolean>;
  activeStreamsByWorkflow: Record<string, { threadId: string; thinking: boolean; retry?: AgentRetryState | null }>;
  liveWorkflowsById: Record<string, GFlowWorkflow>;

  setDraftInput: (workflowId: string, value: string) => void;
  ensureWorkflowLoaded: (workflowId: string, options?: { force?: boolean }) => Promise<void>;
  selectThread: (workflowId: string, threadId: string) => Promise<void>;
  startNewThread: (workflowId: string) => void;
  deleteThread: (workflowId: string, threadId: string, options?: { skipAbort?: boolean }) => Promise<void>;
  deleteWorkflowHistory: (workflowId: string) => Promise<void>;
  updateScheduleActionPart: (
    workflowId: string,
    threadId: string | null,
    messageId: string,
    partIndex: number,
    patch: Partial<ScheduleActionPayload>,
  ) => void;
  abortStream: (workflowId?: string) => void;
  enqueuePrompt: (params: {
    workflowId: string;
    promptText?: string;
    llmCfg?: LLMFormConfig;
    onWorkflowOperation: (evt: { operation: WorkflowOperation }) => Promise<WorkflowOperationResult>;
  }) => Promise<void>;
  removeQueuedPrompt: (workflowId: string, id: string) => void;
  interruptAndSend: (params: {
    promptText?: string;
    workflow: GFlowWorkflow;
    llmCfg?: LLMFormConfig;
    onWorkflowOperation: (evt: { operation: WorkflowOperation }) => Promise<WorkflowOperationResult>;
  }) => Promise<void>;
  interruptWithQueuedPrompt: (workflowId: string, id: string) => Promise<void>;
  sendQueuedPromptNow: (workflowId: string, id: string) => Promise<void>;
  sendPrompt: (params: {
    promptText?: string;
    workflow: GFlowWorkflow;
    llmCfg?: LLMFormConfig;
    onWorkflowOperation: (evt: { operation: WorkflowOperation }) => Promise<WorkflowOperationResult>;
  }) => Promise<void>;
}

const activeAbortControllers = new Map<string, AbortController>();
const activeStreamPromises = new Map<string, Promise<void>>();
const interruptedWorkflows = new Set<string>();
const interruptInFlight = new Map<string, Promise<void>>();
const queuedDispatchMeta = new Map<
  string,
  {
    llmCfg?: LLMFormConfig;
    onWorkflowOperation: (evt: { operation: WorkflowOperation }) => Promise<WorkflowOperationResult>;
  }
>();
const loadingWorkflowPromises = new Map<string, Promise<void>>();

export const useAgentChatStore = create<AgentChatState>((set, get) => ({
  threadsByWorkflow: {},
  threadCache: {},
  activeThreadIdByWorkflow: {},
  draftInputByWorkflow: {},
  queuedPromptsByWorkflow: {},
  loadedWorkflows: {},
  loadingWorkflows: {},
  activeStreamsByWorkflow: {},
  liveWorkflowsById: {},

  setDraftInput: (workflowId, value) =>
    set((s) => ({
      draftInputByWorkflow: { ...s.draftInputByWorkflow, [workflowId]: value },
    })),

  ensureWorkflowLoaded: async (workflowId, options) => {
    if (!workflowId) return;
    const force = Boolean(options?.force);
    if (!force && get().loadedWorkflows[workflowId]) return;
    const inflight = loadingWorkflowPromises.get(workflowId);
    if (inflight) return inflight;

    const job = (async () => {
      set((s) => ({
        loadingWorkflows: { ...s.loadingWorkflows, [workflowId]: true },
      }));
      let summaries: AgentThreadSummary[] | null = null;
      try {
        const resp = await fetch(`/api/actuator/desktop/rules/${encodeURIComponent(workflowId)}/agent-threads`, {
          cache: "no-store",
        });
        if (resp.ok) {
          const data = await resp.json();
          if (Array.isArray(data?.threads)) summaries = data.threads;
        }
      } catch {
        // Standalone fallback handled below.
      }
      if (summaries === null) {
        const local = readLocalThreads(workflowId);
        summaries = local.map(summarizeThread);
        if (local.length) {
          set((s) => {
            const nextCache = { ...s.threadCache };
            for (const t of local) nextCache[threadKey(workflowId, t.id)] = t;
            return { threadCache: nextCache };
          });
        }
      }

      const activeNow = get().activeThreadIdByWorkflow[workflowId];
      const hasActiveInList = typeof activeNow === "string" && summaries.some((t) => t.id === activeNow);
      const chosenId = activeNow === null
        ? null
        : hasActiveInList
          ? activeNow
          : summaries[0]?.id ?? null;

      set((s) => {
        const nextLoading = { ...s.loadingWorkflows };
        delete nextLoading[workflowId];
        return {
          threadsByWorkflow: { ...s.threadsByWorkflow, [workflowId]: summaries! },
          loadedWorkflows: { ...s.loadedWorkflows, [workflowId]: true },
          activeThreadIdByWorkflow: {
            ...s.activeThreadIdByWorkflow,
            ...(s.activeThreadIdByWorkflow[workflowId] === undefined || (activeNow && !hasActiveInList)
              ? { [workflowId]: chosenId }
              : {}),
          },
          loadingWorkflows: nextLoading,
        };
      });

      if (chosenId) {
        await get().selectThread(workflowId, chosenId);
      }
    })().finally(() => {
      loadingWorkflowPromises.delete(workflowId);
      set((s) => {
        if (!s.loadingWorkflows[workflowId]) return s;
        const nextLoading = { ...s.loadingWorkflows };
        delete nextLoading[workflowId];
        return { loadingWorkflows: nextLoading };
      });
    });

    loadingWorkflowPromises.set(workflowId, job);
    return job;
  },

  selectThread: async (workflowId, threadId) => {
    set((s) => ({
      activeThreadIdByWorkflow: { ...s.activeThreadIdByWorkflow, [workflowId]: threadId },
    }));
    const key = threadKey(workflowId, threadId);
    if (get().threadCache[key]) return;
    try {
      const resp = await fetch(
        `/api/actuator/desktop/rules/${encodeURIComponent(workflowId)}/agent-threads/${encodeURIComponent(threadId)}`,
        { cache: "no-store" },
      );
      if (resp.ok) {
        const record: AgentThreadRecord = await resp.json();
        set((s) => ({
          threadCache: { ...s.threadCache, [key]: record },
        }));
        return;
      }
    } catch {
      // Fallback below
    }
    const local = readLocalThreads(workflowId).find((item) => item.id === threadId);
    if (local) {
      set((s) => ({
        threadCache: { ...s.threadCache, [key]: local },
      }));
    }
  },

  startNewThread: (workflowId) =>
    set((s) => ({
      activeThreadIdByWorkflow: { ...s.activeThreadIdByWorkflow, [workflowId]: null },
    })),

  deleteThread: async (workflowId, threadId, options) => {
    if (!options?.skipAbort && get().activeStreamsByWorkflow[workflowId]?.threadId === threadId) {
      activeAbortControllers.get(workflowId)?.abort();
    }
    try {
      await fetch(
        `/api/actuator/desktop/rules/${encodeURIComponent(workflowId)}/agent-threads/${encodeURIComponent(threadId)}`,
        { method: "DELETE" },
      );
    } catch {
      // Also clean local cache below.
    }
    const remainingLocal = readLocalThreads(workflowId).filter((t) => t.id !== threadId);
    writeLocalThreads(workflowId, remainingLocal);

    set((s) => {
      const nextList = (s.threadsByWorkflow[workflowId] ?? []).filter((t) => t.id !== threadId);
      const nextCache = { ...s.threadCache };
      delete nextCache[threadKey(workflowId, threadId)];
      const curActive = s.activeThreadIdByWorkflow[workflowId];
      const nextActive = curActive === threadId ? (nextList[0]?.id ?? null) : curActive;
      return {
        threadsByWorkflow: { ...s.threadsByWorkflow, [workflowId]: nextList },
        threadCache: nextCache,
        activeThreadIdByWorkflow: { ...s.activeThreadIdByWorkflow, [workflowId]: nextActive },
      };
    });
    const nextId = get().activeThreadIdByWorkflow[workflowId];
    if (nextId) await get().selectThread(workflowId, nextId);
  },

  deleteWorkflowHistory: async (workflowId) => {
    activeAbortControllers.get(workflowId)?.abort();
    removeLocalThreads(workflowId);
    set((s) => {
      const nextThreads = { ...s.threadsByWorkflow };
      delete nextThreads[workflowId];
      const nextActive = { ...s.activeThreadIdByWorkflow };
      delete nextActive[workflowId];
      const nextDrafts = { ...s.draftInputByWorkflow };
      delete nextDrafts[workflowId];
      const nextQueued = { ...s.queuedPromptsByWorkflow };
      for (const qItem of nextQueued[workflowId] ?? []) {
        queuedDispatchMeta.delete(qItem.id);
      }
      delete nextQueued[workflowId];
      const nextLoaded = { ...s.loadedWorkflows };
      delete nextLoaded[workflowId];
      const nextLive = { ...s.liveWorkflowsById };
      delete nextLive[workflowId];
      const nextCache: Record<string, AgentThreadRecord> = {};
      const prefix = `${workflowId}::`;
      for (const [k, v] of Object.entries(s.threadCache)) {
        if (!k.startsWith(prefix)) nextCache[k] = v;
      }
      return {
        threadsByWorkflow: nextThreads,
        threadCache: nextCache,
        activeThreadIdByWorkflow: nextActive,
        draftInputByWorkflow: nextDrafts,
        queuedPromptsByWorkflow: nextQueued,
        loadedWorkflows: nextLoaded,
        liveWorkflowsById: nextLive,
      };
    });
  },

  updateScheduleActionPart: (workflowId, threadId, messageId, partIndex, patch) => {
    if (!workflowId || !threadId) return;
    const key = threadKey(workflowId, threadId);
    let updatedRecord: AgentThreadRecord | null = null;
    set((s) => {
      const rec = s.threadCache[key];
      if (!rec) return s;
      let changed = false;
      const nextMessages = rec.messages.map((msg) => {
        if (msg.id !== messageId) return msg;
        const nextParts = msg.parts.map((part, idx) => {
          if (idx !== partIndex || part.type !== "schedule_action") return part;
          changed = true;
          return { ...part, payload: { ...part.payload, ...patch } };
        });
        return changed ? { ...msg, parts: nextParts } : msg;
      });
      if (!changed) return s;
      updatedRecord = {
        ...rec,
        messages: nextMessages,
        updatedAt: new Date().toISOString(),
      };
      const list = s.threadsByWorkflow[workflowId] ?? [];
      const summary = summarizeThread(updatedRecord);
      return {
        threadsByWorkflow: {
          ...s.threadsByWorkflow,
          [workflowId]: [summary, ...list.filter((item) => item.id !== summary.id)],
        },
        threadCache: { ...s.threadCache, [key]: updatedRecord },
      };
    });
    if (updatedRecord) void persistRemoteThread(updatedRecord);
  },

  abortStream: (workflowId) => {
    const targetId = workflowId ?? useWorkflowStore.getState().workflow.id;
    activeAbortControllers.get(targetId)?.abort();
  },

  removeQueuedPrompt: (workflowId, id) => {
    queuedDispatchMeta.delete(id);
    set((s) => {
      const current = s.queuedPromptsByWorkflow[workflowId];
      if (!current?.length) return s;
      const remaining = current.filter((item) => item.id !== id);
      if (remaining.length === current.length) return s;
      const next = { ...s.queuedPromptsByWorkflow };
      if (remaining.length) next[workflowId] = remaining;
      else delete next[workflowId];
      return { queuedPromptsByWorkflow: next };
    });
  },

  enqueuePrompt: async ({ workflowId, promptText, llmCfg, onWorkflowOperation }) => {
    const content = (promptText ?? get().draftInputByWorkflow[workflowId] ?? "").trim();
    if (!content) return;
    const wfState = useWorkflowStore.getState();
    if (
      wfState.manualRunWorkflowId === workflowId
      || (wfState.isRunning && wfState.workflow.id === workflowId)
    ) {
      return;
    }
    set((s) => ({
      draftInputByWorkflow: { ...s.draftInputByWorkflow, [workflowId]: "" },
    }));
    if (
      !activeAbortControllers.has(workflowId)
      && !activeStreamPromises.has(workflowId)
      && !interruptInFlight.has(workflowId)
      && !get().activeStreamsByWorkflow[workflowId]
    ) {
      const liveWorkflow = wfState.workflow.id === workflowId
        ? wfState.workflow
        : (get().liveWorkflowsById[workflowId] ?? wfState.workflow);
      await get().sendPrompt({
        promptText: content,
        workflow: liveWorkflow,
        llmCfg,
        onWorkflowOperation,
      });
      return;
    }
    const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const threadId = get().activeThreadIdByWorkflow[workflowId] ?? null;
    queuedDispatchMeta.set(id, { llmCfg, onWorkflowOperation });
    set((s) => ({
      queuedPromptsByWorkflow: {
        ...s.queuedPromptsByWorkflow,
        [workflowId]: [
          ...(s.queuedPromptsByWorkflow[workflowId] ?? []),
          { id, content, threadId, createdAt: new Date().toISOString() },
        ],
      },
    }));
  },

  interruptAndSend: async ({ promptText, workflow, llmCfg, onWorkflowOperation }) => {
    const workflowId = workflow.id;
    const content = (promptText ?? get().draftInputByWorkflow[workflowId] ?? "").trim();
    if (!content) return;
    const wfState = useWorkflowStore.getState();
    if (
      wfState.manualRunWorkflowId === workflowId
      || (wfState.isRunning && wfState.workflow.id === workflowId)
    ) {
      return;
    }
    set((s) => ({
      draftInputByWorkflow: { ...s.draftInputByWorkflow, [workflowId]: "" },
    }));

    const priorInterrupt = interruptInFlight.get(workflowId);
    let job!: Promise<void>;
    job = (async () => {
      if (priorInterrupt) {
        await priorInterrupt.catch(() => {});
      }
      interruptedWorkflows.add(workflowId);
      try {
        const inflightStream = activeStreamPromises.get(workflowId);
        activeAbortControllers.get(workflowId)?.abort();
        if (inflightStream) {
          await inflightStream.catch(() => {});
        }
      } finally {
        interruptedWorkflows.delete(workflowId);
      }
      const latestWfState = useWorkflowStore.getState();
      if (
        latestWfState.manualRunWorkflowId === workflowId
        || (latestWfState.isRunning && latestWfState.workflow.id === workflowId)
      ) {
        return;
      }
      const liveWorkflow = latestWfState.workflow.id === workflowId ? latestWfState.workflow : workflow;
      await get().sendPrompt({
        promptText: content,
        workflow: liveWorkflow,
        llmCfg,
        onWorkflowOperation,
      });
    })();
    interruptInFlight.set(workflowId, job);
    try {
      await job;
    } finally {
      if (interruptInFlight.get(workflowId) === job) {
        interruptInFlight.delete(workflowId);
      }
    }
  },

  interruptWithQueuedPrompt: async (workflowId, id) => {
    const item = (get().queuedPromptsByWorkflow[workflowId] ?? []).find((entry) => entry.id === id);
    if (!item) return;
    const meta = queuedDispatchMeta.get(id);
    get().removeQueuedPrompt(workflowId, id);
    const wfState = useWorkflowStore.getState();
    const liveWorkflow = wfState.workflow.id === workflowId
      ? wfState.workflow
      : (get().liveWorkflowsById[workflowId] ?? wfState.workflow);
    await get().interruptAndSend({
      promptText: item.content,
      workflow: liveWorkflow,
      llmCfg: meta?.llmCfg,
      onWorkflowOperation: meta?.onWorkflowOperation ?? (async () => ({ ok: false, error: "Workflow handler unavailable" })),
    });
  },

  sendQueuedPromptNow: async (workflowId, id) => {
    const item = (get().queuedPromptsByWorkflow[workflowId] ?? []).find((entry) => entry.id === id);
    if (!item) return;
    const meta = queuedDispatchMeta.get(id);
    get().removeQueuedPrompt(workflowId, id);
    const wfState = useWorkflowStore.getState();
    const liveWorkflow = wfState.workflow.id === workflowId
      ? wfState.workflow
      : (get().liveWorkflowsById[workflowId] ?? wfState.workflow);
    await get().sendPrompt({
      promptText: item.content,
      workflow: liveWorkflow,
      llmCfg: meta?.llmCfg,
      onWorkflowOperation: meta?.onWorkflowOperation ?? (async () => ({ ok: false, error: "Workflow handler unavailable" })),
    });
  },

  sendPrompt: async ({ promptText, workflow, llmCfg, onWorkflowOperation }) => {
    const initialWorkflowId = workflow.id;
    const content = (promptText ?? get().draftInputByWorkflow[initialWorkflowId] ?? "").trim();
    const wfState = useWorkflowStore.getState();
    if (
      !content
      || activeAbortControllers.has(initialWorkflowId)
      || activeStreamPromises.has(initialWorkflowId)
      || get().activeStreamsByWorkflow[initialWorkflowId]
      || wfState.manualRunWorkflowId === initialWorkflowId
      || (wfState.isRunning && wfState.workflow.id === initialWorkflowId)
    ) {
      return;
    }

    const controller = new AbortController();
    activeAbortControllers.set(initialWorkflowId, controller);
    let currentWorkflowId = initialWorkflowId;
    let runPromise!: Promise<void>;
    runPromise = (async () => {
      try {
        await get().ensureWorkflowLoaded(initialWorkflowId);
      } catch (err) {
        if (activeAbortControllers.get(initialWorkflowId) === controller) {
          activeAbortControllers.delete(initialWorkflowId);
        }
        throw err;
      }
      if (controller.signal.aborted) {
        if (activeAbortControllers.get(initialWorkflowId) === controller) {
          activeAbortControllers.delete(initialWorkflowId);
        }
        return;
      }

      const nowIso = new Date().toISOString();

    const existingId = get().activeThreadIdByWorkflow[currentWorkflowId] ?? null;
    let threadId = existingId || `thr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const existingRecord = existingId ? get().threadCache[threadKey(currentWorkflowId, existingId)] : undefined;
    const priorMessages = existingRecord?.messages ?? [];

    const userItem: AgentFeedItem = {
      id: `u_${Date.now()}`,
      role: "user",
      parts: [{ type: "text", content }],
    };
    const asstId = `a_${Date.now()}`;
    const asstItem: AgentFeedItem = {
      id: asstId,
      role: "assistant",
      parts: [],
    };
    const initialMessages = [...priorMessages, userItem, asstItem];
    const baseThread: AgentThreadRecord = {
      id: threadId,
      ruleId: currentWorkflowId,
      title: existingRecord?.title || deriveTitle(initialMessages),
      messages: initialMessages,
      messageCount: initialMessages.length,
      lastStatus: "running",
      preview: derivePreview(initialMessages),
      createdAt: existingRecord?.createdAt || nowIso,
      updatedAt: nowIso,
    };

    const upsertThreadInStore = (rec: AgentThreadRecord) => {
      set((s) => {
        const list = s.threadsByWorkflow[rec.ruleId] ?? [];
        const summary = summarizeThread(rec);
        const filtered = list.filter((item) => item.id !== rec.id);
        return {
          threadsByWorkflow: { ...s.threadsByWorkflow, [rec.ruleId]: [summary, ...filtered] },
          threadCache: { ...s.threadCache, [threadKey(rec.ruleId, rec.id)]: rec },
          activeThreadIdByWorkflow: { ...s.activeThreadIdByWorkflow, [rec.ruleId]: rec.id },
          loadedWorkflows: { ...s.loadedWorkflows, [rec.ruleId]: true },
        };
      });
    };

    upsertThreadInStore(baseThread);
    set((s) => ({
      draftInputByWorkflow: { ...s.draftInputByWorkflow, [currentWorkflowId]: "" },
      activeStreamsByWorkflow: {
        ...s.activeStreamsByWorkflow,
        [currentWorkflowId]: { threadId, thinking: true },
      },
      liveWorkflowsById: { ...s.liveWorkflowsById, [currentWorkflowId]: workflow },
    }));
    useWorkflowStore.getState().setAgentStreaming(true, currentWorkflowId);
    void persistRemoteThread(baseThread);

    const historyMessages = buildAgentHistoryMessages(priorMessages, content);

    const setWorkflowThinking = (val: boolean) => {
      set((s) => {
        const entry = s.activeStreamsByWorkflow[currentWorkflowId];
        if (!entry || entry.threadId !== threadId || (entry.thinking === val && !entry.retry)) return s;
        return {
          activeStreamsByWorkflow: {
            ...s.activeStreamsByWorkflow,
            [currentWorkflowId]: { ...entry, thinking: val, retry: null },
          },
        };
      });
    };

    const setWorkflowRetry = (retry: AgentRetryState | null) => {
      set((s) => {
        const entry = s.activeStreamsByWorkflow[currentWorkflowId];
        if (!entry || entry.threadId !== threadId) return s;
        if (retry === null && !entry.retry) return s;
        return {
          activeStreamsByWorkflow: {
            ...s.activeStreamsByWorkflow,
            [currentWorkflowId]: {
              ...entry,
              thinking: retry ? false : entry.thinking,
              retry,
            },
          },
        };
      });
    };

    const updateCurrentFeed = (
      updater: (items: AgentFeedItem[]) => AgentFeedItem[],
      options?: { syncThreadList?: boolean },
    ) => {
      const syncThreadList = options?.syncThreadList ?? true;
      const k = threadKey(currentWorkflowId, threadId);
      set((s) => {
        const rec = s.threadCache[k];
        if (!rec) return s;
        const nextMessages = updater(rec.messages);
        if (nextMessages === rec.messages) return s;
        if (!syncThreadList) {
          const updated: AgentThreadRecord = {
            ...rec,
            messages: nextMessages,
            messageCount: nextMessages.length,
          };
          return {
            threadCache: { ...s.threadCache, [k]: updated },
          };
        }
        const updated: AgentThreadRecord = {
          ...rec,
          messages: nextMessages,
          messageCount: nextMessages.length,
          preview: derivePreview(nextMessages) || rec.preview,
          updatedAt: new Date().toISOString(),
        };
        const list = s.threadsByWorkflow[currentWorkflowId] ?? [];
        const summary = summarizeThread(updated);
        return {
          threadsByWorkflow: {
            ...s.threadsByWorkflow,
            [currentWorkflowId]: [summary, ...list.filter((item) => item.id !== updated.id)],
          },
          threadCache: { ...s.threadCache, [k]: updated },
        };
      });
    };

    const receiveEvent = (event: AgentEvent) => {
      if (event.type === "retry") {
        setWorkflowRetry({
          attempt: event.attempt,
          maxRetries: event.maxRetries,
          delayMs: event.delayMs,
          retryAt: Date.now() + event.delayMs,
          reason: event.reason,
        });
        return;
      }
      if (event.type === "status") {
        setWorkflowRetry(null);
        setWorkflowThinking(event.content === "thinking");
        return;
      }
      if (event.type === "compaction") {
        setWorkflowRetry(null);
      }
      if (event.type === "thinking") {
        setWorkflowRetry(null);
        setWorkflowThinking(true);
        if (!event.content) return;
      }
      if (event.type === "tool_result" || event.type === "text_discard") {
        setWorkflowRetry(null);
        setWorkflowThinking(true);
      }
      if (event.type === "tool_call" || event.type === "done" || event.type === "error"
        || event.type === "node_setup_required" || event.type === "user_question"
        || (event.type === "text_delta" && event.content.trim())) {
        setWorkflowRetry(null);
        setWorkflowThinking(false);
      }
      const syncThreadList = event.type !== "text_delta" && event.type !== "thinking";
      updateCurrentFeed((items) => {
        const item = items.at(-1);
        if (item?.id !== asstId) return items;
        const parts = applyAgentEvent(item.parts, event);
        return parts === item.parts ? items : [...items.slice(0, -1), { ...item, parts }];
      }, { syncThreadList });
    };

    const STREAM_FLUSH_INTERVAL_MS = 32;
    const reducedMotion = typeof window !== "undefined"
      && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    let pendingChars: string[] = [];
    let pendingTurnId: string | undefined;
    let frameHandle: { kind: "raf" | "timer"; id: number } | null = null;
    let lastTick = 0;
    let lastFlushAt = -1;
    let charBudget = 0;
    let drainWaiters: Array<() => void> = [];
    const resolveDrainWaiters = () => {
      const waiters = drainWaiters;
      drainWaiters = [];
      for (const resolve of waiters) resolve();
    };
    const cancelPendingFrame = () => {
      if (frameHandle === null) return;
      if (frameHandle.kind === "raf") window.cancelAnimationFrame(frameHandle.id);
      else window.clearTimeout(frameHandle.id);
      frameHandle = null;
    };
    const dropPendingText = (turnId?: string) => {
      if (turnId === undefined || pendingTurnId === turnId) {
        cancelPendingFrame();
        pendingChars = [];
        pendingTurnId = undefined;
        lastTick = 0;
        lastFlushAt = -1;
        charBudget = 0;
        resolveDrainWaiters();
      }
    };
    const schedulePendingStep = () => {
      if (frameHandle !== null || !pendingChars.length || controller.signal.aborted) return;
      if (typeof document !== "undefined" && document.hidden) {
        frameHandle = { kind: "timer", id: window.setTimeout(stepPendingText, STREAM_FLUSH_INTERVAL_MS) };
      } else {
        frameHandle = { kind: "raf", id: window.requestAnimationFrame(stepPendingText) };
      }
    };
    const stepPendingText = () => {
      frameHandle = null;
      if (!pendingChars.length || controller.signal.aborted) {
        lastTick = 0;
        lastFlushAt = -1;
        charBudget = 0;
        resolveDrainWaiters();
        return;
      }
      const now = performance.now();
      if (lastFlushAt >= 0 && now - lastFlushAt < STREAM_FLUSH_INTERVAL_MS) {
        schedulePendingStep();
        return;
      }
      if (lastTick === 0) {
        lastTick = now;
        lastFlushAt = now;
        charBudget = Math.max(charBudget, 1);
      } else {
        const dtSec = Math.min(0.1, Math.max(0.004, (now - lastTick) / 1000));
        lastTick = now;
        lastFlushAt = now;
        const charsPerSec = Math.min(420, Math.max(90, pendingChars.length * 0.65));
        charBudget += dtSec * charsPerSec;
      }
      const take = Math.min(pendingChars.length, Math.floor(charBudget));
      if (take >= 1) {
        const chunk = pendingChars.splice(0, take).join("");
        charBudget -= take;
        const turnId = pendingTurnId;
        if (!pendingChars.length) {
          pendingTurnId = undefined;
          lastTick = 0;
          lastFlushAt = -1;
          charBudget = 0;
        }
        receiveEvent({ type: "text_delta", content: chunk, turnId });
      }
      if (pendingChars.length > 0) schedulePendingStep();
      else resolveDrainWaiters();
    };
    const drainPendingText = (): Promise<void> => {
      if (!pendingChars.length || controller.signal.aborted) return Promise.resolve();
      schedulePendingStep();
      return new Promise((resolve) => {
        drainWaiters.push(resolve);
      });
    };

    let hasCheckpoint = false;
    let hasGraphMutated = false;
    const reasons = new Map<string, string>();
    let pendingReason: string | undefined;
    let pendingNodeId: string | undefined;
    let dryRunWorkflow: GFlowWorkflow | undefined;
    let baseline = workflow;
    let agentWorkflow = baseline;
    const currentAgentWorkflow = () => {
      const active = useWorkflowStore.getState().workflow;
      if (active.id === agentWorkflow.id) return active;
      return get().liveWorkflowsById[agentWorkflow.id] ?? agentWorkflow;
    };
    const reportChanges = (wf: GFlowWorkflow) => {
      if (!hasCheckpoint || wf.id !== baseline.id) return;
      const report = summarizeAgentChanges(baseline, wf, reasons);
      updateCurrentFeed((items) => {
        const item = items.at(-1);
        return item?.id === asstId
          ? [...items.slice(0, -1), { ...item, parts: [...item.parts, { type: "changes", report }] }]
          : items;
      });
    };

    let finalStatus: "done" | "error" = "done";
    const onAbort = () => { dropPendingText(); };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const requestBody = JSON.stringify({
        messages: historyMessages,
        workflow,
        workflowManagement: true,
        sessionId: workflowSessionId(workflow.id),
        workspaceSessionId,
        llmConfig: llmCfg?.apiKey ? llmCfg : undefined,
        locale: getLocale(),
      });
      let resp!: Response;
      for (let connectAttempt = 0; ; connectAttempt++) {
        try {
          resp = await fetch("/api/agent/chat/stream", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: controller.signal,
            body: requestBody,
          });
          if (resp.ok && resp.body) {
            setWorkflowRetry(null);
            break;
          }
          const retryableStatus = RETRYABLE_CONNECT_HTTP_STATUS.has(resp.status);
          if (retryableStatus && connectAttempt < STREAM_CONNECT_MAX_RETRIES) {
            const nextAttempt = connectAttempt + 1;
            const delayMs = STREAM_CONNECT_RETRY_DELAYS_MS[connectAttempt] ?? 32000;
            const reason = resp.status === 503
              ? t("Agent 服务重连中 (HTTP 503)")
              : t("连接暂时不可用 (HTTP {status})", { status: resp.status });
            setWorkflowRetry({
              attempt: nextAttempt,
              maxRetries: STREAM_CONNECT_MAX_RETRIES,
              delayMs,
              retryAt: Date.now() + delayMs,
              reason,
            });
            await sleepWithSignal(delayMs, controller.signal);
            continue;
          }
          throw new Error(t("Agent HTTP {status} — 请确认 geefox-agent (:8766) 已启动", { status: resp.status }));
        } catch (connectErr) {
          if (controller.signal.aborted) throw connectErr;
          const isNetworkErr = connectErr instanceof TypeError;
          if (isNetworkErr && connectAttempt < STREAM_CONNECT_MAX_RETRIES) {
            const nextAttempt = connectAttempt + 1;
            const delayMs = STREAM_CONNECT_RETRY_DELAYS_MS[connectAttempt] ?? 32000;
            setWorkflowRetry({
              attempt: nextAttempt,
              maxRetries: STREAM_CONNECT_MAX_RETRIES,
              delayMs,
              retryAt: Date.now() + delayMs,
              reason: t("网络连接抖动"),
            });
            await sleepWithSignal(delayMs, controller.signal);
            continue;
          }
          throw connectErr;
        }
      }

      if (!resp.body) {
        throw new Error(t("Agent HTTP {status} — 请确认 dscrawler-agent (:8766) 已启动", { status: resp.status }));
      }

      let receivedTerminal = false;
      for await (const { data } of readSse(resp.body)) {
        const evt = data as AgentEvent;
        if (evt.type === "retry") {
          receiveEvent(evt);
          continue;
        }
        if (evt.type === "text_delta") {
          if (!evt.content) continue;
          if (reducedMotion) {
            receiveEvent(evt);
          } else {
            if (pendingChars.length > 0 && pendingTurnId !== evt.turnId) {
              await drainPendingText();
              controller.signal.throwIfAborted();
            }
            pendingTurnId = evt.turnId;
            pendingChars.push(...Array.from(evt.content));
            schedulePendingStep();
          }
          continue;
        }
        if (evt.type === "text_discard") {
          dropPendingText(evt.turnId);
          receiveEvent(evt);
          continue;
        }
        if (evt.type !== "thinking" && pendingChars.length > 0) {
          await drainPendingText();
          controller.signal.throwIfAborted();
        }
        if (evt.type === "workflow_operation") {
          controller.signal.throwIfAborted();
          const previous = currentAgentWorkflow();
          const result = await onWorkflowOperation(evt);
          if (result.ok) {
            const active = result.workflow;
            if (active && active.id !== previous.id) {
              const oldWorkflowId = currentWorkflowId;
              const newWorkflowId = active.id;
              if (evt.operation.action !== "delete") reportChanges(previous);

              if (activeAbortControllers.get(oldWorkflowId) === controller) {
                activeAbortControllers.delete(oldWorkflowId);
              }
              activeAbortControllers.set(newWorkflowId, controller);
              if (activeStreamPromises.get(oldWorkflowId) === runPromise) {
                activeStreamPromises.delete(oldWorkflowId);
              }
              activeStreamPromises.set(newWorkflowId, runPromise);
              set((s) => {
                const nextStreams = { ...s.activeStreamsByWorkflow };
                const prevEntry = nextStreams[oldWorkflowId] ?? { threadId, thinking: false };
                delete nextStreams[oldWorkflowId];
                nextStreams[newWorkflowId] = prevEntry;
                const nextLive = { ...s.liveWorkflowsById };
                delete nextLive[oldWorkflowId];
                nextLive[newWorkflowId] = active;
                return { activeStreamsByWorkflow: nextStreams, liveWorkflowsById: nextLive };
              });
              useWorkflowStore.getState().setAgentStreaming(false, oldWorkflowId);
              useWorkflowStore.getState().setAgentStreaming(true, newWorkflowId);

              // Move/clone newly started conversation onto the created/switched workflow cleanly when it has 1 turn.
              if (evt.operation.action === "create") {
                const oldRec = get().threadCache[threadKey(oldWorkflowId, threadId)];
                if (oldRec && priorMessages.length === 0) {
                  await get().deleteThread(oldWorkflowId, threadId, { skipAbort: true });
                  currentWorkflowId = newWorkflowId;
                  const moved: AgentThreadRecord = { ...oldRec, ruleId: newWorkflowId };
                  upsertThreadInStore(moved);
                  void persistRemoteThread(moved);
                } else {
                  currentWorkflowId = newWorkflowId;
                  await get().ensureWorkflowLoaded(newWorkflowId);
                }
              } else if (evt.operation.action === "delete" && evt.operation.workflowId) {
                currentWorkflowId = newWorkflowId;
                void get().deleteWorkflowHistory(evt.operation.workflowId);
              } else {
                currentWorkflowId = newWorkflowId;
              }
              agentWorkflow = baseline = active;
              hasCheckpoint = false;
              hasGraphMutated = false;
              reasons.clear();
              dryRunWorkflow = undefined;
            } else if (!hasCheckpoint) {
              baseline = currentAgentWorkflow();
            }
          }
          const ack = await fetch(`/api/agent/workflow-operations/${encodeURIComponent(evt.requestId)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(result),
            signal: controller.signal,
          });
          if (!ack.ok) throw new Error(t("Agent 未收到流程操作结果，已停止后续编排。"));
          continue;
        }
        if (evt.type === "tool_call") {
          pendingReason = evt.toolArgs?.reason;
          pendingNodeId = evt.toolArgs?.id ?? evt.toolArgs?.nodeId;
          const liveStore = useWorkflowStore.getState();
          if (BROWSER_TOOLS.has(evt.toolName) && liveStore.workflow.id === agentWorkflow.id) liveStore.followBrowser();
          if (evt.toolName === "actuator_dry_run_workflow") dryRunWorkflow = currentAgentWorkflow();
        }
        if (evt.type === "dry_run_report" && evt.run) {
          useWorkflowStore.getState().applyRunResult(evt.run, dryRunWorkflow ?? currentAgentWorkflow(), true);
        }
        if (evt.type === "graph_patch" && Array.isArray(evt.patches) && evt.patches.length) {
          for (const patch of evt.patches) {
            const nodeId = patch.node?.id ?? patch.nodeId;
            if (nodeId && pendingReason && ["add_node", "update_node", "remove_node"].includes(patch.op)) reasons.set(nodeId, pendingReason);
          }
          const checkpoint = !hasCheckpoint && evt.patches.some((patch) => patch.op !== "pin_sample_output");
          const added = evt.patches.filter((patch) => patch.op === "add_node").at(-1);
          const updated = evt.patches.filter((patch) => patch.op === "update_node");
          const focusId = (added ?? updated.find((patch) => patch.node?.id === pendingNodeId || patch.node?.slug === pendingNodeId)
            ?? updated[0])?.node?.id;
          const liveStore = useWorkflowStore.getState();
          if (liveStore.workflow.id === agentWorkflow.id) {
            liveStore.applyGraphPatches(evt.patches, { checkpoint, focusId });
            agentWorkflow = useWorkflowStore.getState().workflow;
          } else {
            const nextPatched = patchWorkflow(agentWorkflow, evt.patches).workflow;
            if (nextPatched !== agentWorkflow) {
              agentWorkflow = nextPatched;
              saveDraft(agentWorkflow, false);
            }
          }
          set((s) => ({
            liveWorkflowsById: { ...s.liveWorkflowsById, [agentWorkflow.id]: agentWorkflow },
          }));
          hasGraphMutated = true;
          emitAgentWorkflowUpdated(agentWorkflow, false);
          if (checkpoint) hasCheckpoint = true;
        }
        if (evt.type === "error") finalStatus = "error";
        if (evt.type === "schedule_action" && evt.payload?.action === "created") {
          window.dispatchEvent(new CustomEvent("dscrawler:schedules-changed", { detail: evt.payload }));
        }
        if (evt.type === "done" || evt.type === "error") receivedTerminal = true;
        receiveEvent(evt);
        if (receivedTerminal) break;
      }
      if (!receivedTerminal) throw new Error(t("Agent 连接提前结束，已收到的画布改动仍可撤销。"));
    } catch (error) {
      finalStatus = "error";
      if (controller.signal.aborted) {
        dropPendingText();
      } else if (pendingChars.length > 0) {
        const remaining = pendingChars.join("");
        const turnId = pendingTurnId;
        dropPendingText();
        receiveEvent({ type: "text_delta", content: remaining, turnId });
      }
      const message = controller.signal.aborted
        ? t("已停止生成。")
        : error instanceof Error
          ? translateRuntimeMessage(error.message)
          : t("Agent 请求失败");
      receiveEvent({ type: "error", content: message });
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
      dropPendingText();
      const finalWf = currentAgentWorkflow();
      reportChanges(finalWf);
      if (hasGraphMutated) {
        emitAgentWorkflowUpdated(finalWf, true);
      }
      if (activeAbortControllers.get(currentWorkflowId) === controller) {
        activeAbortControllers.delete(currentWorkflowId);
      }
      const latestRec = get().threadCache[threadKey(currentWorkflowId, threadId)];
      if (latestRec) {
        const finalized: AgentThreadRecord = {
          ...latestRec,
          lastStatus: finalStatus,
          preview: derivePreview(latestRec.messages) || latestRec.preview,
          updatedAt: new Date().toISOString(),
        };
        upsertThreadInStore(finalized);
        void persistRemoteThread(finalized);
      }
      set((s) => {
        const nextStreams = { ...s.activeStreamsByWorkflow };
        if (nextStreams[currentWorkflowId]?.threadId === threadId) {
          delete nextStreams[currentWorkflowId];
        }
        const nextLive = { ...s.liveWorkflowsById };
        delete nextLive[currentWorkflowId];
        delete nextLive[finalWf.id];
        return {
          activeStreamsByWorkflow: nextStreams,
          liveWorkflowsById: nextLive,
        };
      });
      useWorkflowStore.getState().setAgentStreaming(false, currentWorkflowId);
      if (activeStreamPromises.get(currentWorkflowId) === runPromise) {
        activeStreamPromises.delete(currentWorkflowId);
      }
      if (activeStreamPromises.get(initialWorkflowId) === runPromise) {
        activeStreamPromises.delete(initialWorkflowId);
      }
      if (
        finalStatus === "done"
        && !controller.signal.aborted
        && !interruptedWorkflows.has(currentWorkflowId)
      ) {
        const nextQueue = get().queuedPromptsByWorkflow[currentWorkflowId] ?? [];
        const nextItem = nextQueue[0];
        const nextWfState = useWorkflowStore.getState();
        const busyWorkflow = nextWfState.manualRunWorkflowId === currentWorkflowId
          || (nextWfState.isRunning && nextWfState.workflow.id === currentWorkflowId);
        if (nextItem && !busyWorkflow) {
          const meta = queuedDispatchMeta.get(nextItem.id);
          queuedDispatchMeta.delete(nextItem.id);
          set((s) => {
            const remaining = (s.queuedPromptsByWorkflow[currentWorkflowId] ?? []).filter(
              (item) => item.id !== nextItem.id,
            );
            const nextMap = { ...s.queuedPromptsByWorkflow };
            if (remaining.length) nextMap[currentWorkflowId] = remaining;
            else delete nextMap[currentWorkflowId];
            return { queuedPromptsByWorkflow: nextMap };
          });
          queueMicrotask(() => {
            const latestWf = useWorkflowStore.getState().workflow;
            if (latestWf.id !== currentWorkflowId) return;
            void get().sendPrompt({
              promptText: nextItem.content,
              workflow: latestWf,
              llmCfg: meta?.llmCfg ?? llmCfg,
              onWorkflowOperation: meta?.onWorkflowOperation ?? onWorkflowOperation,
            });
          });
        }
      }
    }
    })();
    activeStreamPromises.set(initialWorkflowId, runPromise);
    try {
      await runPromise;
    } finally {
      if (activeStreamPromises.get(initialWorkflowId) === runPromise) {
        activeStreamPromises.delete(initialWorkflowId);
      }
      if (activeStreamPromises.get(currentWorkflowId) === runPromise) {
        activeStreamPromises.delete(currentWorkflowId);
      }
    }
  },
}));
