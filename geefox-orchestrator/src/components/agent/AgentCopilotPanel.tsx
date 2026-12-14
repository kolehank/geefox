import { StudioButton } from "@/components/ui/StudioButton";
import { Disclosure } from "@/components/ui/Disclosure";
import { JsonViewer } from "@/components/ui/JsonViewer";
import { Input, Modal } from "@arco-design/web-react";
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Bot,
  BrainCircuit,
  CalendarClock,
  CheckCircle2,
  Clock,
  Compass,
  ExternalLink,
  Eye,
  EyeOff,
  HelpCircle,
  History,
  Layers,
  Loader2,
  MessageSquarePlus,
  PanelRightClose,
  RefreshCw,
  Send,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { useWorkflowStore } from "@/store/useWorkflowStore";
import {
  useAgentChatStore,
  type AgentFeedItem,
  type AgentFeedPart,
  type AgentRetryState,
  type AgentThreadSummary,
  type LLMFormConfig,
  type NodeSetupPayload,
  type QueuedAgentPrompt,
  type ScheduleActionPayload,
  type ScheduleDraftPayload,
  type ToolArgs,
  type ToolResult,
  type UserQuestionItem,
  type UserQuestionPayload,
} from "@/store/useAgentChatStore";
import { AgentChanges } from "./AgentChanges";
import { useNodeCatalog } from "@/engine/nodePackages";
import { getTemplateShortLabel } from "@/engine/templates";
import { openNodeManager } from "@/store/useNodeManagerStore";
import { useI18n, t, tc, formatDateTime, translateRuntimeMessage } from "@/i18n";
import { localizeNodeSpec } from "@/i18n/nodeSpecsI18n";
import { formatDuration } from "@/engine/formatDuration";
import { NODE_SPEC_MAP, type WorkflowOperation, type WorkflowOperationResult } from "@/protocol/types";

const EMPTY_THREADS: AgentThreadSummary[] = [];
const EMPTY_FEED: AgentFeedItem[] = [];
const EMPTY_QUEUE: QueuedAgentPrompt[] = [];

function formatThreadTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return formatDateTime(iso, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

const STORAGE_KEY = "dscrawler_llm_config_v1";

const MARKDOWN_PLUGINS = [remarkGfm];
const DISALLOWED_MD_ELEMENTS = ["img"];
const AUTO_SCROLL_REATTACH_PX = 16;
const BASE_MARKDOWN_COMPONENTS: Components = {
  table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
  a: ({ node: _node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
};
const STREAMING_MARKDOWN_COMPONENTS: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  pre: ({ children }) => <pre>{children}</pre>,
};
const STATIC_MARKDOWN_COMPONENTS: Components = {
  ...BASE_MARKDOWN_COMPONENTS,
  pre: ({ children }) => {
    if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(children)) {
      const className = children.props?.className || "";
      const isJsonLang = /\blanguage-jsonc?\b/i.test(className);
      const rawContent = Array.isArray(children.props?.children)
        ? children.props.children.join("")
        : typeof children.props?.children === "string"
          ? children.props.children
          : "";
      if (isJsonLang && rawContent.trim()) {
        try {
          const parsed = JSON.parse(rawContent);
          return <JsonViewer data={parsed} compact defaultExpandDepth={2} maxHeight={260} />;
        } catch {
          // Fall back to plain pre block for non-standard JSONC or partial blocks
        }
      }
    }
    return <pre>{children}</pre>;
  },
};

// Splits Markdown into top-level blocks outside fenced code blocks so completed blocks keep their string
// identity and skip re-parsing while only the trailing block streams in. Reference link/footnote
// definitions disable splitting to preserve cross-block link resolution.
function splitMarkdownBlocks(content: string): string[] {
  if (!content) return [];
  if (/^\s*\[[^\]]+\]:\s*\S/m.test(content)) return [content];
  const lines = content.split(/\r?\n/);
  const blocks: string[] = [];
  let currentLines: string[] = [];
  let pendingBlanks: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let inListBlock = false;
  let inBlockquote = false;

  for (const line of lines) {
    if (inFence) {
      currentLines.push(line);
      const closeRe = inListBlock ? /^\s*(`{3,}|~{3,})\s*$/ : /^ {0,3}(`{3,}|~{3,})\s*$/;
      const closeMatch = closeRe.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    if (line.trim() === "") {
      if (currentLines.length > 0) pendingBlanks.push(line);
      continue;
    }

    if (pendingBlanks.length > 0) {
      const isContinuation = /^(?: {2,}|\t)/.test(line)
        || (inListBlock && /^\s*(?:[-*+]|\d+[.)])\s+/.test(line))
        || (inBlockquote && /^\s*>/.test(line));
      if (isContinuation) {
        currentLines.push(...pendingBlanks);
        pendingBlanks = [];
      } else {
        blocks.push(currentLines.join("\n"));
        currentLines = [];
        pendingBlanks = [];
        inListBlock = false;
        inBlockquote = false;
      }
    }

    currentLines.push(line);
    const openRe = inListBlock ? /^\s*(`{3,}|~{3,})(.*)$/ : /^ {0,3}(`{3,}|~{3,})(.*)$/;
    const openMatch = openRe.exec(line);
    if (openMatch && (openMatch[1][0] === "~" || !openMatch[2].includes("`"))) {
      inFence = true;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
    } else if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      inListBlock = true;
    } else if (/^\s*>/.test(line)) {
      inBlockquote = true;
    }
  }

  if (currentLines.length > 0) {
    blocks.push(currentLines.join("\n"));
  }
  return blocks;
}

// Render <ReactMarkdown> directly with no wrapper <div> so .copilot-markdown direct-child CSS rules
// (block spacing and streaming caret ::after) continue matching verbatim.
const MarkdownBlock = React.memo(function MarkdownBlock({
  content,
  streaming,
}: {
  content: string;
  streaming: boolean;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={MARKDOWN_PLUGINS}
      skipHtml
      disallowedElements={DISALLOWED_MD_ELEMENTS}
      components={streaming ? STREAMING_MARKDOWN_COMPONENTS : STATIC_MARKDOWN_COMPONENTS}
    >
      {content}
    </ReactMarkdown>
  );
});

function StreamingMarkdown({ content, activeText }: { content: string; activeText: boolean }) {
  const blocks = useMemo(() => splitMarkdownBlocks(content), [content]);
  return (
    <div className="copilot-markdown" data-streaming={activeText ? "true" : undefined}>
      {blocks.map((block, idx) => (
        <MarkdownBlock
          key={idx}
          content={block}
          streaming={activeText && idx === blocks.length - 1}
        />
      ))}
    </div>
  );
}
const QUICK_PROMPT_KEYS = [
  "帮我爬取 https://www.baidu.com 上的最新热搜的标题和url",
  "帮我爬取 https://blog.netlab.360.com 的最新的十条文章的详情",
] as const;
const TOOL_LABEL_KEYS: Record<string, string> = {
  actuator_recon_page: "勘探页面",
  actuator_interact_and_recon: "操作并检查页面",
  actuator_inspect_dom: "检查页面 DOM",
  actuator_inspect_api: "查看捕获接口",
  actuator_view_screenshot: "视觉查看页面",
  actuator_test_locator: "验证元素定位",
  canvas_set_workflow_meta: "更新流程信息",
  workspace_list_workflows: "查看流程列表",
  workspace_create_workflow: "新建流程",
  workspace_open_workflow: "打开流程",
  workspace_rename_workflow: "重命名流程",
  workspace_delete_workflow: "删除流程",
  canvas_describe_node: "查看节点参数",
  canvas_get_recipe: "参考标准编排模板",
  canvas_get_workflow: "读取当前流程",
  canvas_search_custom_nodes: "搜索自定义节点",
  canvas_upsert_node: "写入节点",
  canvas_upsert_nodes: "批量写入节点",
  canvas_remove_node: "移除节点",
  actuator_dry_run_workflow: "真机试跑",
  actuator_get_active_run: "查看运行状态",
  actuator_stop_active_run: "中止当前试跑",
  actuator_inspect_step: "检查步骤",
  actuator_replay_step: "单步复验",
  actuator_review_output: "验收采集结果",
  agent_request_node_setup: "检查节点配置",
  agent_ask_user: "确认方案选项",
  agent_create_schedule: "创建计划任务",
  agent_propose_schedule: "生成计划任务建议",
  agent_list_proxies: "查询可用代理",
  actuator_set_session_proxy: "切换会话代理",
};

function AgentThinking() {
  useI18n();
  return <div className="agent-thinking" role="status">
    <BrainCircuit size={15} strokeWidth={1.7} aria-hidden="true" />
    <span>{t("思考中")}</span>
    <span className="agent-thinking-dots" aria-hidden="true"><i /><i /><i /></span>
  </div>;
}

function AgentRetrying({ retry }: { retry: AgentRetryState }) {
  useI18n();
  const [now, setNow] = useState(() => Date.now());
  const remainingSec = Math.max(0, Math.ceil((retry.retryAt - now) / 1000));

  useEffect(() => {
    const currentRemaining = Math.ceil((retry.retryAt - Date.now()) / 1000);
    setNow(Date.now());
    if (currentRemaining <= 0) return;
    const timer = window.setInterval(() => {
      const tick = Date.now();
      setNow(tick);
      if (tick >= retry.retryAt) {
        window.clearInterval(timer);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [retry.attempt, retry.retryAt]);

  return (
    <div className="agent-retrying" role="status" aria-live="polite">
      <RefreshCw size={14} strokeWidth={1.8} className="animate-spin" aria-hidden="true" />
      <span>
        {remainingSec > 0
          ? t("网络波动，{seconds}s 后重试 · retry {attempt}/{max}", {
              seconds: remainingSec,
              attempt: retry.attempt,
              max: retry.maxRetries,
            })
          : t("正在重新连接 · retry {attempt}/{max}", {
              attempt: retry.attempt,
              max: retry.maxRetries,
            })}
      </span>
      {retry.reason && (
        <span className="agent-retrying-reason">{translateRuntimeMessage(retry.reason)}</span>
      )}
    </div>
  );
}

function AgentReport({ icon: Icon, heading, note, status, children }: {
  icon: LucideIcon; heading: string; note?: string; status?: "success" | "error" | "warning"; children?: React.ReactNode;
}) {
  return <section className="agent-report">
    <header><Icon size={15} aria-hidden="true" /><h3>{heading}</h3>
      {note && <span className="agent-report-note" data-status={status}>{note}</span>}
    </header>
    {children && <div className="agent-report-body">{children}</div>}
  </section>;
}

function NodeSetupCard({
  payload,
  disabled,
  previouslyAnswered = false,
  onContinue,
}: {
  payload: NodeSetupPayload;
  disabled: boolean;
  previouslyAnswered?: boolean;
  onContinue: (reply: string) => void;
}) {
  const { locale } = useI18n();
  useNodeCatalog();
  const [continued, setContinued] = useState(previouslyAnswered);
  useEffect(() => {
    if (previouslyAnswered) setContinued(true);
  }, [previouslyAnswered]);
  const items = payload.nodes ?? [];
  const allReady = items.length > 0 && items.every((item) => NODE_SPEC_MAP[item.nodeType]?.availability?.usable ?? item.usable);

  return (
    <section className="agent-setup-card" aria-label={t("所需节点配置引导")}>
      <header className="agent-setup-head">
        <AlertTriangle size={15} aria-hidden="true" />
        <div>
          <h3>{t("需要先配置并启用节点")}</h3>
          {payload.summary && <p>{translateRuntimeMessage(payload.summary)}</p>}
        </div>
      </header>
      <div className="agent-setup-list">
        {items.map((item) => {
          const rawSpec = NODE_SPEC_MAP[item.nodeType];
          const localizedSpec = rawSpec ? localizeNodeSpec(rawSpec, locale) : undefined;
          const live = rawSpec?.availability;
          const status = live?.status ?? item.status;
          const usable = live ? live.usable : item.usable;
          const reason = live?.reason || item.reason;
          const nodeLabel = !item.label || (rawSpec && item.label === rawSpec.label)
            ? (localizedSpec?.label || item.label || item.nodeType)
            : item.label;
          const statusText = usable
            ? t("已就绪")
            : status === "needs_config"
              ? t("待配置")
              : status === "config_invalid"
                ? t("配置异常")
                : status === "disabled"
                  ? t("已停用")
                  : t("不可用");
          return (
            <div key={item.nodeType} className="agent-setup-row" data-usable={usable ? "true" : "false"}>
              <div className="agent-setup-row-info">
                <div className="agent-setup-row-title">
                  <strong>{nodeLabel}</strong>
                  <code>{item.nodeType}</code>
                  <span className="nm-status-pill" data-status={usable ? "available" : status}>{statusText}</span>
                </div>
                {reason && <p>{translateRuntimeMessage(reason)}</p>}
              </div>
              <StudioButton
                type="button"
                className="studio-button"
                onClick={() => openNodeManager({
                  packageId: item.packageId,
                  nodeType: item.nodeType,
                  openConfig: true,
                  guideMessage: reason || payload.summary,
                  workflowContext: useWorkflowStore.getState().workflow,
                })}
              >
                <SlidersHorizontal size={13} /><span>{t("去配置")}</span>
              </StudioButton>
            </div>
          );
        })}
      </div>
      <div className="agent-setup-actions">
        <StudioButton
          type="button"
          className={`studio-button ${allReady ? "primary-button" : ""}`}
          disabled={disabled || continued}
          onClick={() => {
            setContinued(true);
            onContinue(t("我已在节点管理器完成所需节点的配置并启用，请继续为我编排流程。"));
          }}
        >
          <CheckCircle2 size={14} /><span>{continued ? t("已通知 Agent 继续") : allReady ? t("配置已就绪，继续编排") : t("我已配置完成，继续编排")}</span>
        </StudioButton>
      </div>
    </section>
  );
}

function AgentQuestionCard({
  payload,
  disabled,
  previouslyAnswered = false,
  onSubmit,
}: {
  payload: UserQuestionPayload;
  disabled: boolean;
  previouslyAnswered?: boolean;
  onSubmit: (reply: string) => void;
}) {
  useI18n();
  const [selections, setSelections] = useState<Record<string, string[]>>({});
  const [customInputs, setCustomInputs] = useState<Record<string, string>>({});
  const [submitted, setSubmitted] = useState(previouslyAnswered);
  useEffect(() => {
    if (previouslyAnswered) setSubmitted(true);
  }, [previouslyAnswered]);
  const questions = payload.questions ?? [];
  const canSubmit = questions.length > 0 && questions.every((q) =>
    (selections[q.id]?.length ?? 0) > 0 || Boolean(customInputs[q.id]?.trim()),
  );

  const toggleOption = (q: UserQuestionItem, optValue: string) => {
    if (submitted || disabled) return;
    setSelections((prev) => {
      const cur = prev[q.id] ?? [];
      if (!q.multiSelect) return { ...prev, [q.id]: [optValue] };
      return {
        ...prev,
        [q.id]: cur.includes(optValue) ? cur.filter((v) => v !== optValue) : [...cur, optValue],
      };
    });
  };

  const handleSubmit = () => {
    if (!canSubmit || submitted || disabled) return;
    const sep = t("、");
    const lines = questions.map((q) => {
      const chosen = (selections[q.id] ?? []).map((val) => q.options.find((o) => o.value === val)?.label ?? val);
      const custom = customInputs[q.id]?.trim();
      if (custom) chosen.push(custom);
      return t("- {question}：{answers}", { question: q.question, answers: chosen.join(sep) });
    });
    setSubmitted(true);
    onSubmit(t("我的选择如下：\n{lines}\n请按以上选择继续为我编排流程。", { lines: lines.join("\n") }));
  };

  return (
    <section className="agent-question-card" aria-label={payload.title || t("方案选项确认")}>
      <header className="agent-question-head">
        <HelpCircle size={15} aria-hidden="true" />
        <div>
          <h3>{payload.title || t("请确认实现方案")}</h3>
          {payload.description && <p>{payload.description}</p>}
        </div>
      </header>
      <div className="agent-question-list">
        {questions.map((q) => {
          const picked = selections[q.id] ?? [];
          return (
            <div key={q.id} className="agent-question-block">
              <div className="agent-question-title">
                <span>{q.question}</span>
                {q.multiSelect && <small>{t("可多选")}</small>}
              </div>
              <div className="agent-question-options">
                {q.options.map((opt) => {
                  const selected = picked.includes(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={disabled || submitted}
                      data-selected={selected ? "true" : undefined}
                      className="agent-question-option"
                      onClick={() => toggleOption(q, opt.value)}
                    >
                      <div className="agent-question-option-top">
                        <strong>{opt.label}</strong>
                        {opt.recommended && <span className="agent-question-rec">{t("推荐")}</span>}
                      </div>
                      {opt.description && <p>{opt.description}</p>}
                    </button>
                  );
                })}
              </div>
              {q.allowCustom !== false && (
                <div className="agent-question-custom">
                  <Input
                    size="small"
                    disabled={disabled || submitted}
                    value={customInputs[q.id] ?? ""}
                    onChange={(val) => setCustomInputs((prev) => ({ ...prev, [q.id]: val }))}
                    placeholder={t("或输入自定义要求（可选）")}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div className="agent-question-footer">
        <StudioButton
          type="button"
          className="studio-button primary-button"
          disabled={disabled || submitted || !canSubmit}
          onClick={handleSubmit}
        >
          <Send size={13} /><span>{submitted ? t("已提交选择") : t("提交选择并继续")}</span>
        </StudioButton>
      </div>
    </section>
  );
}

function formatScheduleRunTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return formatDateTime(iso, {
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function ScheduleActionCard({
  payload,
  disabled,
  onResolve,
}: {
  payload: ScheduleActionPayload;
  disabled: boolean;
  onResolve: (patch: Partial<ScheduleActionPayload>) => void;
}) {
  useI18n();
  const options: ScheduleDraftPayload[] = payload.suggested
    ? [payload.suggested]
    : (payload.presets ?? []);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const activeOption = options[selectedIndex] ?? options[0] ?? null;

  const createdRecord = (payload.action === "created" ? payload.schedule : payload.createdSchedule) ?? null;
  const isCreated = payload.action === "created" || payload.resolvedStatus === "created";

  const openScheduleList = () => {
    const sid = typeof createdRecord?.id === "string" ? createdRecord.id : undefined;
    window.dispatchEvent(new CustomEvent("dscrawler:navigate", { detail: { page: "schedules", scheduleId: sid } }));
  };

  const openScheduleEditor = () => {
    const sid = typeof createdRecord?.id === "string" ? createdRecord.id : undefined;
    const draftWithProxy = activeOption
      ? {
          ...activeOption,
          ...(payload.proxyMode ? { proxyMode: payload.proxyMode } : {}),
          ...(payload.proxyId !== undefined ? { proxyId: payload.proxyId } : {}),
        }
      : undefined;
    window.dispatchEvent(
      new CustomEvent("dscrawler:open-schedule-modal", {
        detail: sid
          ? { scheduleId: sid, ruleId: payload.ruleId }
          : { ruleId: payload.ruleId, initialDraft: draftWithProxy },
      }),
    );
  };

  if (isCreated) {
    const scheduleName = String(createdRecord?.name || payload.ruleName || t("计划任务"));
    const summary = String(createdRecord?.summary || payload.summary || t("已启用定时下发"));
    const nextRuns = (payload.nextRuns?.length
      ? payload.nextRuns
      : typeof createdRecord?.nextRunAt === "string"
        ? [createdRecord.nextRunAt]
        : []);
    const overlapPolicy = String(createdRecord?.overlapPolicy || "skip");
    return (
      <section className="agent-schedule-card" data-status="created" aria-label={t("计划任务已创建")}>
        <header className="agent-schedule-head">
          <CalendarClock size={15} aria-hidden="true" />
          <div>
            <h3>{t("已创建计划任务")}</h3>
            <p>{scheduleName} · {summary}</p>
          </div>
          <span className="agent-schedule-pill">
            {overlapPolicy === "queue" ? t("重叠时排队") : t("重叠时跳过本次")}
          </span>
        </header>
        {nextRuns.length > 0 && (
          <div className="agent-schedule-runs">
            <span>{t("下次触发：")}</span>
            <time className="agent-schedule-time" dateTime={nextRuns[0]}>{formatScheduleRunTime(nextRuns[0])}</time>
          </div>
        )}
        <div className="agent-schedule-actions">
          <StudioButton type="button" className="studio-button" onClick={openScheduleEditor}>
            <SlidersHorizontal size={12} /><span>{t("调整计划")}</span>
          </StudioButton>
          <StudioButton type="button" className="studio-button primary-button" onClick={openScheduleList}>
            <ExternalLink size={12} /><span>{t("查看计划任务")}</span>
          </StudioButton>
        </div>
      </section>
    );
  }

  if (payload.resolvedStatus === "dismissed") {
    return (
      <section className="agent-schedule-card" data-status="dismissed" aria-label={t("已跳过计划任务设置")}>
        <div className="agent-schedule-dismissed-row">
          <span>{t("暂不设置计划任务，后续可在主页或「计划任务」中随时配置。")}</span>
          <StudioButton type="button" className="studio-button" onClick={openScheduleEditor}>
            <span>{t("自定义配置")}</span>
          </StudioButton>
        </div>
      </section>
    );
  }

  const handleConfirm = async () => {
    if (!activeOption || submitting) return;
    setError("");
    setSubmitting(true);
    try {
      const state = useWorkflowStore.getState();
      const wf = state.workflow.id === payload.ruleId ? state.workflow : undefined;
      const resp = await fetch("/api/actuator/desktop/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: activeOption.name || undefined,
          ruleId: wf?.id || payload.ruleId,
          workflow: wf,
          enabled: true,
          mode: activeOption.mode,
          config: activeOption.config,
          overlapPolicy: activeOption.overlapPolicy || "skip",
          misfirePolicy: activeOption.misfirePolicy || "skip",
          proxyMode: activeOption.proxyMode || payload.proxyMode || "inherit",
          proxyId: activeOption.proxyId ?? payload.proxyId ?? null,
          createdBy: "agent",
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(typeof data?.detail === "string" ? translateRuntimeMessage(data.detail) : t("创建计划任务失败"));
      onResolve({
        resolvedStatus: "created",
        createdSchedule: data,
        summary: data.summary,
        nextRuns: data.previewRuns || (data.nextRunAt ? [data.nextRunAt] : []),
      });
      window.dispatchEvent(new CustomEvent("dscrawler:schedules-changed", { detail: data }));
    } catch (err) {
      setError(err instanceof Error ? translateRuntimeMessage(err.message) : t("创建计划任务失败，请重试。"));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section className="agent-schedule-card" data-status="proposed" aria-label={payload.title || t("设置计划任务")}>
      <header className="agent-schedule-head">
        <CalendarClock size={15} aria-hidden="true" />
        <div>
          <h3>{payload.title || t("是否需要设置计划任务？")}</h3>
          {payload.description && <p>{payload.description}</p>}
        </div>
      </header>

      {options.length > 0 && (
        <div className="agent-schedule-presets">
          {options.map((opt, idx) => {
            const label = opt.label || opt.summary || opt.name || t("方案 {index}", { index: idx + 1 });
            return (
              <button
                key={`${label}-${idx}`}
                type="button"
                disabled={disabled || submitting}
                data-selected={selectedIndex === idx ? "true" : undefined}
                className="agent-schedule-preset"
                onClick={() => {
                  setError("");
                  setSelectedIndex(idx);
                }}
              >
                <strong>{label}</strong>
                {opt.summary && opt.summary !== label && <span>{opt.summary}</span>}
              </button>
            );
          })}
        </div>
      )}

      {activeOption && (
        <div className="agent-schedule-preview">
          <div className="agent-schedule-preview-meta">
            <span>{t("规则：{rule}", { rule: activeOption.summary || activeOption.label || "" })}</span>
            <span>{t("重叠策略：{policy}", { policy: activeOption.overlapPolicy === "queue" ? t("排队等待") : t("跳过本次，等待下次") })}</span>
            {(payload.proxyName || (payload.proxyMode && payload.proxyMode !== "inherit")) && (
              <span>{t("代理：{proxy}", { proxy: payload.proxyName || payload.proxyMode || "" })}</span>
            )}
          </div>
          {activeOption.nextRuns && activeOption.nextRuns.length > 0 && (
            <div className="agent-schedule-runs">
              <span>{t("预计最近运行：")}</span>
              <span className="agent-schedule-time">{activeOption.nextRuns.slice(0, 3).map(formatScheduleRunTime).join("  /  ")}</span>
            </div>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-xs text-rose-400">{error}</p>}

      <div className="agent-schedule-actions">
        <StudioButton
          type="button"
          className="studio-button"
          disabled={submitting}
          onClick={() => onResolve({ resolvedStatus: "dismissed" })}
        >
          <span>{t("暂不需要")}</span>
        </StudioButton>
        <StudioButton
          type="button"
          className="studio-button"
          disabled={submitting}
          onClick={openScheduleEditor}
        >
          <SlidersHorizontal size={12} /><span>{t("自定义定时")}</span>
        </StudioButton>
        {activeOption && (
          <StudioButton
            type="button"
            className="studio-button primary-button"
            disabled={disabled || submitting}
            onClick={() => void handleConfirm()}
          >
            {submitting ? <Loader2 size={12} className="animate-spin" /> : <CheckCircle2 size={12} />}
            <span>{submitting ? t("正在创建…") : t("确认创建计划任务")}</span>
          </StudioButton>
        )}
      </div>
    </section>
  );
}

// Memoized per part: streaming appends or replaces only the tail part, so earlier parts (tool results with
// JSON trees, change diffs) keep their identity and skip re-rendering. Keep every prop primitive or stable.
const AgentFeedEntry = React.memo(function AgentFeedEntry({ part, partIndex, messageId, workflowId, threadId, streaming, activeText, activeThinking, markdown, interactionDisabled, previouslyAnswered, onSendReply }: {
  part: AgentFeedPart; partIndex: number; messageId: string; workflowId: string; threadId: string | null;
  streaming: boolean; activeText?: boolean; activeThinking?: boolean; markdown: boolean;
  interactionDisabled: boolean; previouslyAnswered?: boolean; onSendReply: (text: string) => void;
}) {
  useI18n();
  switch (part.type) {
    case "changes":
      return <AgentChanges report={part.report} />;
    case "compaction": {
      const before = formatTokenCount(part.beforeTokens);
      const after = formatTokenCount(part.afterTokens);
      const specs = part.preservedSpecs ?? 0;
      const summary = part.mode === "emergency"
        ? t("上下文超限应急压缩（约 {before} → {after} tokens）", { before, after })
        : t("上下文已自动压缩（约 {before} → {after} tokens）", { before, after });
      return (
        <div className="agent-compaction" role="status">
          <Layers size={13} aria-hidden="true" />
          <span>{summary}</span>
          {specs > 0 && <span>· {t("保留 {count} 项节点契约", { count: specs })}</span>}
        </div>
      );
    }
    case "thinking":
      return (
        <Disclosure
          className="agent-reasoning"
          label={
            <span className="agent-reasoning-trigger">
              <BrainCircuit size={13} aria-hidden="true" />
              <span>{activeThinking ? t("正在思考…") : t("思考过程")}</span>
            </span>
          }
        >
          <div className="agent-reasoning-body">{part.content}</div>
        </Disclosure>
      );
    case "text":
      return markdown
        ? <StreamingMarkdown content={part.content} activeText={Boolean(activeText)} />
        : <div className="copilot-user-text">{part.content}</div>;
    case "error":
      return (
        <div role="alert" className="agent-alert"><AlertCircle size={16} aria-hidden="true" /><p>{translateRuntimeMessage(part.content)}</p></div>
      );
    case "tool_call": {
      const inspected = part.toolName === "actuator_inspect_step" || part.toolName === "actuator_replay_step";
      const result = part.result;
      const recipePattern = part.toolName === "canvas_get_recipe" ? part.toolArgs?.pattern : undefined;
      const recipeLabel = typeof recipePattern === "string" ? getTemplateShortLabel(recipePattern) : undefined;
      const target =
        result?.target?.name ||
        part.toolArgs?.name ||
        part.toolArgs?.id ||
        part.toolArgs?.nodeId ||
        part.toolArgs?.selector ||
        part.toolArgs?.urlPattern ||
        recipeLabel ||
        part.toolArgs?.pattern ||
        (Array.isArray(part.toolArgs?.nodes) ? t("{count} 个节点", { count: part.toolArgs.nodes.length }) : undefined);
      const failure = result?.error || result?.ok === false;
      const toolLabelKey = TOOL_LABEL_KEYS[part.toolName];
      return (
        <div className="agent-tool">
          <div className="agent-tool-row">
            <span className="agent-tool-icon"><Wrench size={13} aria-hidden="true" /></span>
            <div className="agent-tool-copy">
              <span data-tooltip={part.toolName}>{toolLabelKey ? tc("agentTool", toolLabelKey) : part.toolName}</span>
              {target && <code data-tooltip={recipePattern || target}>{target}</code>}
            </div>
            {result !== undefined ? (
              failure ? <AlertCircle size={15} role="img" aria-label={t("工具执行失败")} className="agent-tool-failed" />
                : <CheckCircle2 size={15} role="img" aria-label={t("工具执行完成")} className="agent-tool-completed" />
            ) : streaming ? (
              <Loader2 size={15} role="img" aria-label={t("工具执行中")} className="agent-tool-running animate-spin" />
            ) : null}
          </div>
          {result && (inspected || result.error) && (
            <Disclosure className="agent-tool-details" label={inspected ? t("查看步骤输入和输出") : t("错误详情")}>
              {result.pageRecovery && (
                <p>
                  {result.pageRecovery === "live" ? t("使用原浏览器页面") : t("已从原页面地址重新打开")}
                  {result.replayMode === "tab_open" && ` · ${t("验证标签页打开")}`}
                </p>
              )}
              {(result.stepError || result.error) && <p>{translateRuntimeMessage((result.stepError || result.error)!)}</p>}
              {result.inputPreview && (
                <div>
                  <span>{t("执行输入")}</span>
                  <JsonViewer data={result.inputPreview} compact defaultExpandDepth={2} maxHeight={220} />
                </div>
              )}
              {result.outputSample !== undefined && (
                <div>
                  <span>{t("输出预览")}</span>
                  <JsonViewer data={result.outputSample} compact defaultExpandDepth={2} maxHeight={220} />
                  {result.textPreviews?.map(({ path, originalLength, previewLength }) => (
                    <p key={JSON.stringify(path)}>
                      <code>{path.join(".") || t("输出值")}</code> · {t("原文 {original} 字符，预览 {preview} 字符", { original: originalLength, preview: previewLength })}
                    </p>
                  ))}
                </div>
              )}
            </Disclosure>
          )}
        </div>
      );
    }
    case "recon_summary": {
      const { dom, capturedJsonApis, diagnostics } = part.recon;
      if (!dom) return null;
      const collection = dom.repeatingCollections?.[0];
      const warnings = diagnostics?.warnings ?? [];
      return (
        <AgentReport icon={Compass} heading={t("页面勘探")}>
          {dom.title && <p>{dom.title}</p>}
          <dl className="agent-report-metrics">
            <div><dt>{t("重复卡片组")}</dt><dd>{dom.repeatingCollections?.length ?? 0}</dd></div>
            <div><dt>{t("翻页控件")}</dt><dd>{dom.paginationControls?.length ?? 0}</dd></div>
            <div><dt>{t("JSON 接口")}</dt><dd>{capturedJsonApis?.length ?? 0}</dd></div>
          </dl>
          {collection && (
            <p><code>{collection.containerSelector}</code> · {t("{count} 项", { count: collection.itemCount })}</p>
          )}
          {warnings.length > 0 && (
            <ul className="agent-report-warnings">
              {warnings.map((w, idx) => <li key={idx}>{translateRuntimeMessage(w)}</li>)}
            </ul>
          )}
        </AgentReport>
      );
    }
    case "dry_run_report": {
      const report = part.report;
      const completed = report.status === "completed";
      const outcome = report.stage === "preflight" ? t("作用域问题") : completed ? t("完成") : t("失败");
      return (
        <AgentReport icon={Activity} heading={report.stage === "preflight" ? t("试跑前检查") : t("真机试跑")}
          status={completed ? "success" : "error"}
          note={report.durationMs == null ? outcome : `${outcome} · ${formatDuration(report.durationMs)}`}>
          {report.error && <p>{translateRuntimeMessage(report.error)}</p>}
          {report.failedStep && (
            <p>
              <code>{report.failedStep.slug}</code>
              {report.failedStep.iteration != null && ` · ${t("第 {iteration} 轮", { iteration: report.failedStep.iteration + 1 })}`}
              {report.failedStep.hasReplayCheckpoint && ` · ${t("可单步复验")}`}
            </p>
          )}
          {Object.entries(report.datasets ?? {}).map(([name, info]) => (
            <p key={name}><code>{name}</code> · <strong>{info.totalCount}</strong> {t("条记录")}</p>
          ))}
        </AgentReport>
      );
    }
    case "output_review": {
      const report = part.report;
      const accepted = report.status === "accepted";
      return (
        <AgentReport icon={ShieldCheck} heading={t("数据验收")} note={accepted ? t("通过") : t("待修复")}
          status={accepted ? "success" : "warning"}>
          {report.reason && <p>{translateRuntimeMessage(report.reason)}</p>}
          {report.checkedSources.map((source, index) => (
            <p key={index}><code>{source.name}</code> · {t("已检查 {count} 条样本", { count: source.totalCount })}</p>
          ))}
          {report.issues.length > 0 && (
            <ul className="list-disc space-y-0.5 pl-4">
              {report.issues.map((issue, index) => <li key={index}>{translateRuntimeMessage(issue)}</li>)}
            </ul>
          )}
        </AgentReport>
      );
    }
    case "node_setup_required":
      return (
        <NodeSetupCard
          payload={part.payload}
          disabled={interactionDisabled}
          previouslyAnswered={previouslyAnswered}
          onContinue={onSendReply}
        />
      );
    case "user_question":
      return (
        <AgentQuestionCard
          payload={part.payload}
          disabled={interactionDisabled}
          previouslyAnswered={previouslyAnswered}
          onSubmit={onSendReply}
        />
      );
    case "schedule_action":
      return (
        <ScheduleActionCard
          payload={part.payload}
          disabled={interactionDisabled}
          onResolve={(patch) =>
            useAgentChatStore.getState().updateScheduleActionPart(workflowId, threadId, messageId, partIndex, patch)
          }
        />
      );
  }
});

// Memoized so that a streaming update, which replaces only the last message, re-renders that message alone
// instead of rebuilding every earlier message's markdown, diffs and JSON trees on each animation frame.
const AgentFeedMessage = React.memo(function AgentFeedMessage({
  msg, workflowId, threadId, isLast, streaming, thinking, retryState, interactionLocked, onSendReply,
}: {
  msg: AgentFeedItem; workflowId: string; threadId: string | null; isLast: boolean; streaming: boolean;
  thinking: boolean; retryState?: AgentRetryState | null; interactionLocked: boolean; onSendReply: (text: string) => void;
}) {
  return (
    <div className="copilot-message" data-role={msg.role}>
      {msg.parts.map((part, index) => (
        <AgentFeedEntry key={`${threadId ?? "new"}-${msg.id}-${index}`} part={part}
          partIndex={index} messageId={msg.id} workflowId={workflowId} threadId={threadId}
          streaming={streaming}
          activeText={streaming && index === msg.parts.length - 1 && !thinking && !retryState}
          activeThinking={streaming && index === msg.parts.length - 1 && thinking && !retryState}
          markdown={msg.role === "assistant"}
          interactionDisabled={interactionLocked || !isLast}
          previouslyAnswered={!isLast}
          onSendReply={onSendReply} />
      ))}
      {msg.role === "assistant" && streaming && retryState && <AgentRetrying retry={retryState} />}
      {msg.role === "assistant" && streaming && !retryState && thinking && <AgentThinking />}
    </div>
  );
});

const AgentFeedList = React.memo(function AgentFeedList({
  workflowId,
  activeThreadId,
  onSendReply,
}: {
  workflowId: string;
  activeThreadId: string | null;
  onSendReply: (text: string) => void;
}) {
  useI18n();
  const feed = useAgentChatStore((s) =>
    activeThreadId ? (s.threadCache[`${workflowId}::${activeThreadId}`]?.messages ?? EMPTY_FEED) : EMPTY_FEED,
  );
  const workflowStream = useAgentChatStore((s) => s.activeStreamsByWorkflow[workflowId]);
  const isWorkflowStreaming = Boolean(workflowStream);
  const isThisThreadStreaming = Boolean(workflowStream && activeThreadId === workflowStream.threadId);
  const thinking = Boolean(isThisThreadStreaming && workflowStream?.thinking);
  const retryState = isThisThreadStreaming ? (workflowStream?.retry ?? null) : null;
  const isRunning = useWorkflowStore((s) => s.isRunning);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const touchStartYRef = useRef<number | null>(null);
  const prevThreadKeyRef = useRef("");
  const prevFeedLengthRef = useRef(0);

  const cancelPendingScroll = useCallback(() => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const detachAutoScroll = useCallback(() => {
    shouldAutoScrollRef.current = false;
    cancelPendingScroll();
  }, [cancelPendingScroll]);

  const handleWheel = useCallback((event: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (el && event.deltaY < 0 && el.scrollHeight > el.clientHeight) {
      detachAutoScroll();
    }
  }, [detachAutoScroll]);

  const handleTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    touchStartYRef.current = event.touches[0]?.clientY ?? null;
  }, []);

  const handleTouchMove = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const startY = touchStartYRef.current;
    const currentY = event.touches[0]?.clientY;
    if (startY !== null && currentY !== undefined && currentY > startY + 2) {
      detachAutoScroll();
    }
  }, [detachAutoScroll]);

  const handleTouchEnd = useCallback(() => {
    touchStartYRef.current = null;
  }, []);

  const handlePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (event.clientX >= rect.left + el.clientWidth) {
      detachAutoScroll();
    }
  }, [detachAutoScroll]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const distanceFromBottom = el.scrollHeight - currentTop - el.clientHeight;
    const movedUp = currentTop < lastScrollTopRef.current - 1 && distanceFromBottom > 2;
    const movedDown = currentTop > lastScrollTopRef.current + 1;
    lastScrollTopRef.current = currentTop;

    if (movedUp) {
      detachAutoScroll();
      return;
    }
    if (movedDown && distanceFromBottom <= AUTO_SCROLL_REATTACH_PX) {
      shouldAutoScrollRef.current = true;
    }
  }, [detachAutoScroll]);

  useEffect(() => {
    const threadKeyStr = `${workflowId}::${activeThreadId ?? "new"}`;
    const threadChanged = prevThreadKeyRef.current !== threadKeyStr;
    const userAppended = !threadChanged
      && feed.length > prevFeedLengthRef.current
      && (feed.at(-1)?.role === "user" || feed.at(-2)?.role === "user");
    prevThreadKeyRef.current = threadKeyStr;
    prevFeedLengthRef.current = feed.length;

    if (threadChanged || userAppended) {
      shouldAutoScrollRef.current = true;
    }
    if (!shouldAutoScrollRef.current || scrollRafRef.current !== null) return;

    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollRef.current;
      if (el && shouldAutoScrollRef.current) {
        const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
        if (Math.abs(el.scrollTop - targetTop) > 0.5) {
          el.scrollTop = targetTop;
        }
        lastScrollTopRef.current = el.scrollTop;
      }
    });
  }, [workflowId, activeThreadId, feed, isThisThreadStreaming, thinking, retryState]);

  useEffect(() => cancelPendingScroll, [cancelPendingScroll]);

  return (
    <>
      <div
        ref={scrollRef}
        className="copilot-feed"
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onPointerDown={handlePointerDown}
        onScroll={handleScroll}
      >
        {!feed.length && <section className="copilot-welcome" aria-label={t("DsCrawler Agent 简介")}>
          <span className="copilot-welcome-icon"><Bot size={25} strokeWidth={1.65} aria-hidden="true" /></span>
          <h3>DsCrawler Agent</h3>
          <p>{t("我可以帮你勘探网页、搭建采集流程，并试跑检查结果。")}</p>
        </section>}
        {feed.map((msg, msgIndex) => {
          const isLast = msgIndex === feed.length - 1;
          const streaming = isThisThreadStreaming && isLast;
          return (
            <AgentFeedMessage
              key={`${activeThreadId ?? "new"}-${msg.id}`}
              msg={msg}
              workflowId={workflowId}
              threadId={activeThreadId}
              isLast={isLast}
              streaming={streaming}
              thinking={streaming && thinking}
              retryState={streaming ? retryState : null}
              interactionLocked={isLast && (isWorkflowStreaming || isRunning)}
              onSendReply={onSendReply}
            />
          );
        })}
      </div>

      {!feed.length && <div className="copilot-examples">
        <p>{t("快速试一试")}</p>
        {QUICK_PROMPT_KEYS.map((promptKey) => {
          const prompt = t(promptKey);
          return (
            <StudioButton key={promptKey} className="copilot-example" disabled={isWorkflowStreaming || isRunning} onClick={() => onSendReply(prompt)}>
              <Sparkles size={14} aria-hidden="true" /><span>{prompt}</span>
            </StudioButton>
          );
        })}
      </div>}
    </>
  );
});

const AgentComposer = React.memo(function AgentComposer({
  workflowId,
  activeThreadId,
  onSubmitPrompt,
  onInterruptAndSend,
  onEnqueuePrompt,
}: {
  workflowId: string;
  activeThreadId: string | null;
  onSubmitPrompt: () => void;
  onInterruptAndSend: () => void;
  onEnqueuePrompt: () => void;
}) {
  useI18n();
  const input = useAgentChatStore((s) => s.draftInputByWorkflow[workflowId] ?? "");
  const queued = useAgentChatStore((s) => s.queuedPromptsByWorkflow[workflowId] ?? EMPTY_QUEUE);
  const streamingThreadId = useAgentChatStore((s) => s.activeStreamsByWorkflow[workflowId]?.threadId ?? null);
  const isWorkflowStreaming = streamingThreadId !== null;
  const isThisThreadStreaming = Boolean(streamingThreadId && activeThreadId === streamingThreadId);
  const isRunning = useWorkflowStore((s) => s.isRunning);
  const hasDraft = Boolean(input.trim());

  return (
    <>
      {queued.length > 0 && (
        <div className="copilot-queue-list" aria-label={t("待发送队列")}>
          {queued.map((item) => (
            <div key={item.id} className="copilot-queue-item">
              <Clock size={12} className="shrink-0 text-slate-400" aria-hidden="true" />
              <span className="copilot-queue-badge">{t("排队中")}</span>
              <span className="copilot-queue-text" title={item.content}>{item.content}</span>
              {isWorkflowStreaming ? (
                <StudioButton
                  type="button"
                  disabled={isRunning}
                  className="studio-button copilot-queue-action"
                  onClick={() => void useAgentChatStore.getState().interruptWithQueuedPrompt(workflowId, item.id)}
                >
                  {t("打断并发送")}
                </StudioButton>
              ) : (
                <StudioButton
                  type="button"
                  disabled={isRunning}
                  className="studio-button copilot-queue-action"
                  onClick={() => void useAgentChatStore.getState().sendQueuedPromptNow(workflowId, item.id)}
                >
                  {t("立即发送")}
                </StudioButton>
              )}
              <StudioButton
                type="button"
                className="studio-icon-button copilot-queue-remove"
                aria-label={t("取消排队")}
                title={t("取消排队")}
                onClick={() => useAgentChatStore.getState().removeQueuedPrompt(workflowId, item.id)}
              >
                <X size={12} />
              </StudioButton>
            </div>
          ))}
        </div>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!isWorkflowStreaming && !isRunning && hasDraft) {
            onSubmitPrompt();
          }
        }}
        className="copilot-composer"
      >
        <textarea
          rows={2}
          value={input}
          onChange={(event) => useAgentChatStore.getState().setDraftInput(workflowId, event.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!hasDraft || isRunning) return;
              if (isWorkflowStreaming) {
                onEnqueuePrompt();
              } else {
                onSubmitPrompt();
              }
            }
          }}
          aria-label={t("采集需求")}
          placeholder={t("描述你想爬取的一切")}
          className="copilot-input"
        />
        <div className="copilot-send-row">
          {isWorkflowStreaming ? (
            hasDraft ? (
              <>
                <StudioButton
                  key="queue-send"
                  type="button"
                  disabled={isRunning}
                  onClick={() => onEnqueuePrompt()}
                  className="studio-button"
                  title={t("等待当前回复完成后自动发送（Enter）")}
                >
                  <Clock className="h-3.5 w-3.5" /> {t("排队发送")}
                </StudioButton>
                <StudioButton
                  key="interrupt-send"
                  type="button"
                  disabled={isRunning}
                  onClick={() => onInterruptAndSend()}
                  className="studio-button primary-button"
                  title={t("停止当前生成并立即发送这条新消息")}
                >
                  <Zap className="h-3.5 w-3.5" /> {t("打断并发送")}
                </StudioButton>
              </>
            ) : (
              <StudioButton
                key="stop-stream"
                type="button"
                onClick={() => useAgentChatStore.getState().abortStream(workflowId)}
                className="studio-button"
              >
                {isThisThreadStreaming ? t("停止生成") : t("停止当前任务")}
              </StudioButton>
            )
          ) : (
            <StudioButton
              key="send-prompt"
              type="submit"
              disabled={isRunning || !hasDraft}
              className="studio-button primary-button"
              title={t("Enter 发送 · Shift+Enter 换行")}
            >
              <Send className="h-3.5 w-3.5" /> {t("发送")}
            </StudioButton>
          )}
        </div>
      </form>
    </>
  );
});

export interface AgentApiKeyFieldRenderProps {
  id: string;
  value: string;
  disabled: boolean;
  baseUrl: string;
  serverKey: { baseUrl: string; apiKeyMasked: string } | null;
  onChange: (apiKey: string) => void;
}

export function AgentCopilotPanel({
  onCollapse,
  onFailure,
  onWorkflowOperation,
  onSettingsSaved,
  renderApiKeyField,
}: {
  onCollapse: () => void;
  onFailure: (failed: boolean) => void;
  onWorkflowOperation: (operation: WorkflowOperation) => WorkflowOperationResult | Promise<WorkflowOperationResult>;
  onSettingsSaved?: () => void;
  renderApiKeyField?: (field: AgentApiKeyFieldRenderProps) => React.ReactNode;
}) {
  useI18n();
  const workflowId = useWorkflowStore((s) => s.workflow.id);
  const isRunning = useWorkflowStore((s) => s.isRunning);
  const agentOnline = useWorkflowStore((s) => s.agentOnline);
  const ensureWorkflowLoaded = useAgentChatStore((s) => s.ensureWorkflowLoaded);
  const threads = useAgentChatStore((s) => s.threadsByWorkflow[workflowId] ?? EMPTY_THREADS);
  const activeThreadId = useAgentChatStore((s) => s.activeThreadIdByWorkflow[workflowId] ?? null);
  const streamingThreadId = useAgentChatStore((s) => s.activeStreamsByWorkflow[workflowId]?.threadId ?? null);
  const isWorkflowStreaming = streamingThreadId !== null;
  const loadingThreads = useAgentChatStore((s) => Boolean(s.loadingWorkflows[workflowId]));
  const failed = useAgentChatStore((s) => {
    const stream = s.activeStreamsByWorkflow[workflowId];
    const isStreamingThis = Boolean(stream && activeThreadId && stream.threadId === activeThreadId);
    if (isStreamingThis || !activeThreadId) return false;
    const rec = s.threadCache[`${workflowId}::${activeThreadId}`];
    return Boolean(rec?.messages.at(-1)?.parts.some((part) => part.type === "error"));
  });

  const [historyOpen, setHistoryOpen] = useState(false);
  const [settingsDraft, setSettingsDraft] = useState<LLMFormConfig | null>(null);
  const [settingsError, setSettingsError] = useState("");
  const [settingsTestNotice, setSettingsTestNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [testingSettingsModel, setTestingSettingsModel] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);
  const [hasServerKey, setHasServerKey] = useState(false);
  const [serverKey, setServerKey] = useState<{ baseUrl: string; apiKeyMasked: string } | null>(null);
  const [llmCfg, setLlmCfg] = useState<LLMFormConfig>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY) ?? localStorage.getItem(STORAGE_KEY.replace("dscrawler", "geefox"));
      if (saved) return JSON.parse(saved);
    } catch {
      // ignore
    }
    return {
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      model: "gpt-4o",
      temperature: 0.2,
      supportsVision: null,
    };
  });

  useEffect(() => onFailure(failed), [failed, onFailure]);

  useEffect(() => {
    setHistoryOpen(false);
    void ensureWorkflowLoaded(workflowId);
  }, [workflowId, ensureWorkflowLoaded]);

  useEffect(() => {
    if (!agentOnline) return;
    let activeController: AbortController | null = null;
    const loadServerConfig = () => {
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      fetch("/api/agent/config", { signal: controller.signal, cache: "no-store" })
        .then((r) => {
          if (!r.ok) throw new Error(`Agent HTTP ${r.status}`);
          return r.json();
        })
        .then((d) => {
          setHasServerKey(Boolean(d.hasApiKey));
          setServerKey(d.hasApiKey ? { baseUrl: d.baseUrl, apiKeyMasked: d.apiKeyMasked } : null);
          setLlmCfg((prev) => ({
            ...prev,
            baseUrl: prev.apiKey ? prev.baseUrl : d.baseUrl || prev.baseUrl,
            model: prev.apiKey ? prev.model : d.model || prev.model,
            temperature: prev.apiKey ? prev.temperature : d.temperature ?? prev.temperature,
            supportsVision: prev.apiKey ? prev.supportsVision : (d.supportsVision ?? null),
          }));
        })
        .catch(() => {});
    };
    loadServerConfig();
    window.addEventListener("geefox:settings-saved", loadServerConfig);
    return () => {
      window.removeEventListener("geefox:settings-saved", loadServerConfig);
      activeController?.abort();
    };
  }, [agentOnline]);

  const testSettingsModel = async () => {
    if (!settingsDraft || testingSettingsModel || savingSettings) return;
    setSettingsError("");
    setSettingsTestNotice(null);
    setTestingSettingsModel(true);
    try {
      const resp = await fetch("/api/agent/config/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(60000),
        body: JSON.stringify({
          baseUrl: settingsDraft.baseUrl.trim(),
          model: settingsDraft.model.trim(),
          temperature: settingsDraft.temperature,
          ...(settingsDraft.apiKey.trim() ? { apiKey: settingsDraft.apiKey.trim() } : {}),
        }),
      });
      const result = await resp.json();
      if (!resp.ok) {
        throw new Error(typeof result?.detail === "string" ? translateRuntimeMessage(result.detail) : t("模型测试失败"));
      }
      const nextVision: boolean | null = typeof result.supportsVision === "boolean" ? result.supportsVision : null;
      setSettingsDraft((prev) => (prev ? { ...prev, supportsVision: nextVision } : prev));
      if (result.persisted) {
        setLlmCfg((prev) => ({ ...prev, supportsVision: nextVision }));
      }
      const durationText = formatDuration(result.firstTokenMs);
      const visionHint = nextVision === true
        ? t("支持图像多模态")
        : nextVision === false
          ? t("不支持图像多模态（Agent 将禁用视觉查看）")
          : t("多模态能力未确认");
      setSettingsTestNotice({
        ok: true,
        text: `${t("测试通过 · 首字延迟 {duration}", { duration: durationText })} · ${visionHint}`,
      });
    } catch (error) {
      setSettingsTestNotice({
        ok: false,
        text: error instanceof Error ? translateRuntimeMessage(error.message) : t("模型测试失败"),
      });
    } finally {
      setTestingSettingsModel(false);
    }
  };

  const saveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settingsDraft || savingSettings) return;
    setSettingsError("");
    setSavingSettings(true);
    try {
      const resp = await fetch("/api/agent/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...settingsDraft,
          baseUrl: settingsDraft.baseUrl.trim(),
          apiKey: settingsDraft.apiKey.trim(),
          model: settingsDraft.model.trim(),
          supportsVision: settingsDraft.supportsVision ?? null,
        }),
      });
      if (!resp.ok) throw new Error(t("模型配置保存失败（HTTP {status}）", { status: resp.status }));
      const d = await resp.json();
      setHasServerKey(Boolean(d.hasApiKey));
      setServerKey(d.hasApiKey ? { baseUrl: d.baseUrl, apiKeyMasked: d.apiKeyMasked } : null);
      setLlmCfg({
        baseUrl: d.baseUrl,
        model: d.model,
        temperature: d.temperature,
        apiKey: "",
        supportsVision: d.supportsVision ?? null,
      });
      try { localStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
      setSettingsDraft(null);
      setSettingsTestNotice(null);
      onSettingsSaved?.();
    } catch (error) {
      setSettingsError(error instanceof Error ? translateRuntimeMessage(error.message) : t("模型配置保存失败"));
    } finally {
      setSavingSettings(false);
    }
  };

  const sendPrompt = async (promptText?: string) => {
    await useAgentChatStore.getState().sendPrompt({
      promptText,
      workflow: useWorkflowStore.getState().workflow,
      llmCfg,
      onWorkflowOperation: async (evt) => {
        const result = await onWorkflowOperation(evt.operation);
        return result;
      },
    });
  };

  const interruptAndSend = async (promptText?: string) => {
    await useAgentChatStore.getState().interruptAndSend({
      promptText,
      workflow: useWorkflowStore.getState().workflow,
      llmCfg,
      onWorkflowOperation: async (evt) => {
        const result = await onWorkflowOperation(evt.operation);
        return result;
      },
    });
  };

  const enqueuePrompt = async (promptText?: string) => {
    const activeWf = useWorkflowStore.getState().workflow;
    await useAgentChatStore.getState().enqueuePrompt({
      workflowId: activeWf.id,
      promptText,
      llmCfg,
      onWorkflowOperation: async (evt) => {
        const result = await onWorkflowOperation(evt.operation);
        return result;
      },
    });
  };

  // Stable identity keeps memoized feed messages and composer from re-rendering; the ref always calls the latest handlers.
  const sendPromptRef = useRef(sendPrompt);
  const interruptAndSendRef = useRef(interruptAndSend);
  const enqueuePromptRef = useRef(enqueuePrompt);
  useLayoutEffect(() => {
    sendPromptRef.current = sendPrompt;
    interruptAndSendRef.current = interruptAndSend;
    enqueuePromptRef.current = enqueuePrompt;
  });
  const handleSendReply = useCallback((text: string) => void sendPromptRef.current(text), []);
  const handleSubmitPrompt = useCallback(() => void sendPromptRef.current(), []);
  const handleInterruptAndSend = useCallback(() => void interruptAndSendRef.current(), []);
  const handleEnqueuePrompt = useCallback(() => void enqueuePromptRef.current(), []);

  const keyReady = Boolean(llmCfg.apiKey.trim()) || hasServerKey;

  return (
    <div className="flex flex-1 flex-col overflow-hidden relative">
      {/* Agent Sub-header */}
      <div className="copilot-header">
        <div className="flex items-center gap-2 min-w-0">
          <span className="node-symbol"><Sparkles size={17} aria-hidden="true" /></span>
          <div className="min-w-0 truncate">
            <h2 id="agent-panel-title" className="text-sm font-semibold text-slate-100">DsCrawler Agent</h2>
            <div className="text-[10px] text-slate-400 truncate">
              <span className="font-mono">{llmCfg.model}</span> · {keyReady ? t("已就绪") : t("待配 API Key")}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <StudioButton
            type="button"
            className="studio-icon-button"
            aria-label={t("新建对话")}
            title={t("新建对话")}
            disabled={isWorkflowStreaming || isRunning}
            onClick={() => {
              useAgentChatStore.getState().startNewThread(workflowId);
              setHistoryOpen(false);
            }}
          >
            <MessageSquarePlus size={16} />
          </StudioButton>
          <StudioButton
            type="button"
            className="studio-icon-button copilot-history-btn"
            aria-label={t("历史对话")}
            aria-expanded={historyOpen}
            title={t("当前流程历史对话 ({count})", { count: threads.length })}
            data-active={historyOpen ? "true" : undefined}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            <History size={16} />
            {threads.length > 0 && <span className="copilot-history-badge">{threads.length}</span>}
          </StudioButton>
          <StudioButton
            type="button"
            onClick={() => {
              setSettingsError("");
              setSettingsTestNotice(null);
              setSettingsDraft({ ...llmCfg });
            }}
            className={`studio-icon-button ${keyReady ? "" : "text-amber-300"}`}
            aria-label={t("模型设置")} title={t("模型设置")}
          >
            <Settings2 size={17} />
          </StudioButton>
          <StudioButton className="studio-icon-button" aria-label={t("收起 DsCrawler Agent")} title={t("收起 DsCrawler Agent")}
            aria-controls="workflow-agent" aria-expanded={true} onClick={onCollapse}><PanelRightClose size={17} /></StudioButton>
        </div>
      </div>

      {historyOpen && (
        <section className="copilot-history-panel" aria-label={t("当前流程历史对话")}>
          <div className="copilot-history-head">
            <span>{t("当前流程历史对话（{count}）", { count: threads.length })}</span>
            <StudioButton
              type="button"
              className="studio-icon-button"
              aria-label={t("关闭历史对话")}
              onClick={() => setHistoryOpen(false)}
            >
              <X size={14} />
            </StudioButton>
          </div>
          {!threads.length ? (
            <div className="copilot-history-empty">
              {loadingThreads ? t("正在加载历史对话…") : t("当前流程暂无历史对话，发送需求后会自动保存。")}
            </div>
          ) : (
            <div className="copilot-history-list">
              {threads.map((thread) => {
                const selected = thread.id === activeThreadId;
                return (
                  <div
                    key={thread.id}
                    className="copilot-history-row"
                    data-active={selected ? "true" : undefined}
                  >
                    <button
                      type="button"
                      className="copilot-history-pick"
                      onClick={() => {
                        void useAgentChatStore.getState().selectThread(workflowId, thread.id);
                        setHistoryOpen(false);
                      }}
                    >
                      <strong className="copilot-history-title">{thread.title || t("新对话")}</strong>
                      {thread.preview && <span className="copilot-history-preview">{thread.preview}</span>}
                      <span className="copilot-history-meta">
                        {t("{count} 轮", { count: Math.max(1, Math.ceil(thread.messageCount / 2)) })} · {formatThreadTime(thread.updatedAt)}
                      </span>
                    </button>
                    <StudioButton
                      type="button"
                      className="studio-icon-button copilot-history-delete"
                      aria-label={t("删除对话 {title}", { title: thread.title })}
                      title={t("删除这条对话")}
                      disabled={streamingThreadId === thread.id}
                      onClick={() => void useAgentChatStore.getState().deleteThread(workflowId, thread.id)}
                    >
                      <Trash2 size={13} />
                    </StudioButton>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Chat & Recon Stream */}
      <AgentFeedList workflowId={workflowId} activeThreadId={activeThreadId} onSendReply={handleSendReply} />

      {/* Input Box */}
      <AgentComposer
        workflowId={workflowId}
        activeThreadId={activeThreadId}
        onSubmitPrompt={handleSubmitPrompt}
        onInterruptAndSend={handleInterruptAndSend}
        onEnqueuePrompt={handleEnqueuePrompt}
      />

      {/* OpenAI-Compatible Settings Modal */}
      {settingsDraft && (
        <Modal visible title={t("OpenAI-Compatible 模型配置")} footer={null} className="workbench-modal"
          maskClosable={!savingSettings && !testingSettingsModel} closable={!savingSettings && !testingSettingsModel}
          onCancel={() => { if (!savingSettings && !testingSettingsModel) setSettingsDraft(null); }}>
          <form
            onSubmit={saveSettings}
            className="space-y-3"
          >

            <div className="space-y-2 text-xs">
              <div>
                <label htmlFor="llm-base-url" className="block text-[11px] text-slate-400 mb-1">{t("API Base URL")}</label>
                <Input
                  id="llm-base-url"
                  type="url"
                  required
                  value={settingsDraft.baseUrl}
                  onChange={(baseUrl) => {
                    setSettingsTestNotice(null);
                    setSettingsDraft({ ...settingsDraft, baseUrl, supportsVision: null });
                  }}
                  placeholder="https://api.openai.com/v1"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
                />
              </div>

              {renderApiKeyField ? (
                renderApiKeyField({
                  id: "llm-key",
                  value: settingsDraft.apiKey,
                  disabled: savingSettings || testingSettingsModel,
                  baseUrl: settingsDraft.baseUrl,
                  serverKey,
                  onChange: (apiKey) => setSettingsDraft({ ...settingsDraft, apiKey }),
                })
              ) : (
                <div>
                  <label htmlFor="llm-key" className="block text-[11px] text-slate-400 mb-1">
                    {t("API Key")} {hasServerKey && !settingsDraft.apiKey && t("(后端已配置，留空则沿用)")}
                  </label>
                  <Input.Password
                    id="llm-key"
                    value={settingsDraft.apiKey}
                    onChange={(apiKey) => setSettingsDraft({ ...settingsDraft, apiKey })}
                    placeholder="sk-..."
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
                  />
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <label htmlFor="llm-model" className="block text-[11px] text-slate-400 mb-1">{t("Model 名称")}</label>
                  <Input
                    id="llm-model"
                    required
                    value={settingsDraft.model}
                    onChange={(model) => {
                      setSettingsTestNotice(null);
                      setSettingsDraft({ ...settingsDraft, model, supportsVision: null });
                    }}
                    placeholder="gpt-4o / deepseek-chat / gemini-2.5-pro"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-xs text-slate-100"
                  />
                </div>
                <div>
                  <label htmlFor="llm-temperature" className="block text-[11px] text-slate-400 mb-1">{t("Temperature")}</label>
                  <Input
                    id="llm-temperature"
                    type="number"
                    step="any"
                    min="0"
                    max="2"
                    value={String(settingsDraft.temperature)}
                    onChange={(temperature) => setSettingsDraft({ ...settingsDraft, temperature: Number(temperature) })}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-xs text-slate-100"
                  />
                </div>
              </div>

              <div className="copilot-vision-row">
                <span className="copilot-vision-status" data-vision={settingsDraft.supportsVision === true ? "true" : settingsDraft.supportsVision === false ? "false" : "unknown"}>
                  {settingsDraft.supportsVision === true ? (
                    <>
                      <Eye size={13} aria-hidden="true" />
                      <span>{t("支持图像多模态")}</span>
                    </>
                  ) : settingsDraft.supportsVision === false ? (
                    <>
                      <EyeOff size={13} aria-hidden="true" />
                      <span>{t("不支持图像多模态 · Agent 已禁用视觉查看")}</span>
                    </>
                  ) : (
                    <span>{t("多模态能力未检测")}</span>
                  )}
                </span>
                <StudioButton
                  type="button"
                  disabled={savingSettings || testingSettingsModel || !settingsDraft.baseUrl.trim() || !settingsDraft.model.trim()}
                  onClick={() => void testSettingsModel()}
                  className="studio-button"
                >
                  {testingSettingsModel && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                  <span>{testingSettingsModel ? t("正在测试…") : t("测试模型")}</span>
                </StudioButton>
              </div>
              {settingsTestNotice && (
                <p role="status" className={`text-xs ${settingsTestNotice.ok ? "text-emerald-300" : "text-rose-300"}`}>
                  {settingsTestNotice.text}
                </p>
              )}
            </div>

            {settingsError && <p role="alert" className="text-xs text-rose-300">{settingsError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <StudioButton
                type="button"
                disabled={savingSettings || testingSettingsModel}
                onClick={() => setSettingsDraft(null)}
                className="rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300"
              >
                {t("取消")}
              </StudioButton>
              <StudioButton
                type="submit"
                disabled={savingSettings || testingSettingsModel}
                className="studio-button primary-button"
              >
                {t("保存并生效")}
              </StudioButton>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
