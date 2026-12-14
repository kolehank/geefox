import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Input } from "@arco-design/web-react";
import {
  ArrowLeft, AudioLines, CalendarClock, Check, CircleAlert, Focus, Info, LayoutDashboard, LoaderCircle, Lock,
  Monitor, Moon, PanelRight, Pause, Play, Plus, Redo2, Save, ScanLine, Share2, ShieldAlert, Sparkles, Square, Sun, Undo2, Waypoints, X,
} from "lucide-react";
import { AgentCopilotPanel } from "@/components/agent/AgentCopilotPanel";
import { FlowCanvas, type QuickNodeDrop } from "@/components/canvas/FlowCanvas";
import { LiveDebugDock } from "@/components/debugger/LiveDebugDock";
import { BrowserPreview } from "@/components/debugger/BrowserPreview";
import { CanvasRunPreview } from "@/components/debugger/CanvasRunPreview";
import { HumanCheckpointOverlay } from "@/components/debugger/HumanCheckpointOverlay";
import { StudioButton } from "@/components/ui/StudioButton";
import { JsonViewer } from "@/components/ui/JsonViewer";
import { NodeInspector } from "@/components/inspector/NodeInspector";
import { NodePaletteSidebar } from "@/components/sidebar/NodePaletteSidebar";
import type { OperationNotice } from "./DesktopNotice";
import { DesktopTaskStatusBadge, isActiveTaskStatus, taskProgressText, type DesktopTaskDetail, type DesktopTaskSummary } from "./DesktopViews";
import type { GFlowWorkflow, WorkflowOperation, WorkflowOperationResult } from "@/protocol/types";
import { WorkflowRunControls, type RunFeedback } from "@/components/WorkflowRunControls";
import { analyzeWorkflowDiagnostics } from "@/engine/diagnostics";
import { useNodeCatalog } from "@/engine/nodePackages";
import { isAgentEditing, useWorkflowStore } from "@/store/useWorkflowStore";
import { readPreference, savePreference } from "@/engine/appearance";
import { WindowControls } from "./WindowControls";
import { formatDuration } from "./formatDuration";
import type { ScheduleFailureNotification } from "./scheduleTypes";
import { AgentApiKeyField, getAgentKeyPlaceholder } from "./AgentApiKeyField";
import { useI18n } from "@/i18n";
import { TemplateSetupPanel } from "./TemplateSetupPanel";
import type { TemplateLocalConnections } from "./templateSetupChecks";

export interface CoreStudioProps extends TemplateLocalConnections {
  mode: "edit" | "readonly";
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onBack: () => void;
  onSaveRule: (workflow: GFlowWorkflow) => Promise<boolean>;
  onShareWorkflow?: (workflow: GFlowWorkflow) => void;
  onWorkflowOperation: (operation: WorkflowOperation, originWorkflowId: string) => Promise<WorkflowOperationResult>;
  onNotice: (notice: OperationNotice) => void;
  onRunFeedback: (feedback: RunFeedback | null) => void;
  onTriggerTaskRun?: () => Promise<void>;
  onOpenRuleEdit?: () => void;
  onTaskAction?: (task: DesktopTaskSummary, action: "pause" | "resume" | "stop") => void;
  pendingTaskAction?: { runId: string; action: string } | null;
  taskMeta?: DesktopTaskDetail | null;
  stepScreenshotsEnabled?: boolean;
  autoSaveWorkflow?: boolean;
  onOpenScreenshotSettings?: () => void;
  onOpenScheduleForWorkflow?: (workflow: GFlowWorkflow) => void;
  activeRuntime?: { id: string; kind: string; name: string } | null;
  onOpenRuntime?: () => void;
}

function ServiceStatus({ name, online }: { name: string; online: boolean }) {
  const { t } = useI18n();
  return (
    <span className="service-status" data-online={online}>
      <span className="service-light" aria-hidden="true" />
      <span>{name} {online ? t("在线") : t("离线")}</span>
    </span>
  );
}

const notificationStatuses = {
  pending: { label: "等待发送", tone: "neutral" },
  sending: { label: "正在发送通知", tone: "accent" },
  sent: { label: "通知已发送", tone: "success" },
  failed: { label: "通知发送失败", tone: "danger" },
  unknown: { label: "送达状态未知", tone: "warning" },
} satisfies Record<ScheduleFailureNotification["status"], { label: string; tone: string }>;

function TaskReplayDetails({ task, onClose, onOpenBrowser }: {
  task: DesktopTaskDetail;
  onClose: () => void;
  onOpenBrowser?: () => void;
}) {
  const { t, formatDateTime, translateRuntimeMessage } = useI18n();
  const rawProgress = taskProgressText(task);
  const progress = rawProgress ? translateRuntimeMessage(rawProgress) : "";
  const live = isActiveTaskStatus(task.status);
  const duration = task.startedAt && !live
    ? formatDuration(task.durationMs)
    : live && task.startedAt
      ? t("进行中 ({seconds} s)", { seconds: Math.max(0, Math.round((Date.now() - Date.parse(task.startedAt)) / 1000)) })
      : "—";
  const times = [
    { label: t("提交时间"), value: task.queuedAt },
    { label: t("开始时间"), value: task.startedAt },
    { label: t("结束时间"), value: task.finishedAt },
  ];

  return (
    <aside id="desktop-task-details" className="floating-panel inspector-panel desktop-replay-details"
      aria-labelledby="desktop-task-details-title" data-canvas-obstacle onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) onClose();
      }}>
      <header>
        <h2 id="desktop-task-details-title">{t("任务详情")}</h2>
        <StudioButton autoFocus className="studio-icon-button" aria-label={t("关闭任务详情")} title={t("关闭任务详情")} onClick={onClose}>
          <X size={16} />
        </StudioButton>
      </header>
      <div className="desktop-replay-details-body">
        <div className="desktop-replay-details-summary">
          <DesktopTaskStatusBadge task={task} />
          {progress && <p>{progress}</p>}
        </div>
        {task.activeCheckpoint && (
          <div className="desktop-replay-details-checkpoint">
            <h3><ShieldAlert size={14} /> {t("等待人工介入")}</h3>
            <p>{task.activeCheckpoint.instructions || task.activeCheckpoint.title || t("请在实时浏览器中完成操作并点击继续执行。")}</p>
            {onOpenBrowser && (
              <StudioButton className="studio-button primary-button" onClick={onOpenBrowser}>
                <Monitor size={13} /><span>{t("前往实时浏览器处理")}</span>
              </StudioButton>
            )}
          </div>
        )}
        <dl>
          <div><dt>{t("执行进度")}</dt><dd>{t("{completed} / {total} 步", { completed: task.completedSteps, total: task.totalSteps })}</dd></div>
          <div><dt>{t("执行环境")}</dt><dd>{task.runtimeName ? translateRuntimeMessage(task.runtimeName) : "—"}</dd></div>
          <div><dt>{t("代理网络")}</dt><dd>{task.proxyName || t("跟随流程配置")}</dd></div>
          <div><dt>{t("采集数据")}</dt><dd>{task.totalRows === 1 ? t("1 条") : t("{count} 条", { count: task.totalRows })}</dd></div>
          <div><dt>{t("耗时")}</dt><dd>{duration}</dd></div>
          {times.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt><dd>{value ? <time dateTime={value}>{formatDateTime(value)}</time> : "—"}</dd>
            </div>
          ))}
          <div><dt>{t("任务编号")}</dt><dd><code>#{task.runId}</code></dd></div>
          {task.triggerSource === "schedule" && (
            <div><dt>{t("触发来源")}</dt><dd>{task.scheduleName ? t("计划 · {name}", { name: task.scheduleName }) : t("计划任务")}</dd></div>
          )}
        </dl>
        {task.errorMessage && <div className="desktop-replay-details-error">
          <h3>{t("错误信息")}</h3>
          <p>{translateRuntimeMessage(task.errorMessage)}</p>
        </div>}
        {Boolean(task.failureNotifications?.length) && <section className="desktop-task-failure-notifications">
          <h3>{t("失败通知记录")}</h3>
          <ul aria-live="polite">
            {task.failureNotifications?.map(({ profileId, profileName, status, error }) => {
              const { label, tone } = notificationStatuses[status] ?? notificationStatuses.unknown;
              return <li key={profileId}>
                <div>
                  <strong>{profileName || profileId}</strong>
                  <span className={`desktop-badge desktop-badge-${tone}`}>{t(label)}</span>
                </div>
                {error && <p>{translateRuntimeMessage(error)}</p>}
              </li>;
            })}
          </ul>
        </section>}
      </div>
    </aside>
  );
}

export default function CoreStudioHost({
  mode,
  theme,
  onToggleTheme,
  onBack,
  onSaveRule,
  onShareWorkflow,
  onWorkflowOperation,
  onNotice,
  onRunFeedback,
  onTriggerTaskRun,
  onOpenRuleEdit,
  onTaskAction,
  pendingTaskAction,
  taskMeta,
  stepScreenshotsEnabled = true,
  autoSaveWorkflow = true,
  onOpenScreenshotSettings,
  onOpenScheduleForWorkflow,
  activeRuntime = null,
  onOpenRuntime,
  outputTargets,
  proxies,
}: CoreStudioProps) {
  const { t, translateRuntimeMessage } = useI18n();
  const isReadOnly = mode === "readonly";
  const isTaskLive = isReadOnly && Boolean(taskMeta && isActiveTaskStatus(taskMeta.status));
  const workflow = useWorkflowStore((s) => s.workflow);
  const inspectorOpen = useWorkflowStore((s) => s.inspectorOpen);
  const selectedId = useWorkflowStore((s) => s.selectedNodeId);
  const selectedNode = workflow.nodes.find((node) => node.id === selectedId);
  const [dismissedCloakWorkflowId, setDismissedCloakWorkflowId] = useState<string | null>(null);
  const hasEnabledCloakNodes = useMemo(
    () => workflow.nodes.some((node) => node.type.startsWith("cloak.") && !node.disabled),
    [workflow.nodes],
  );
  const showCloakEngineBanner = Boolean(
    !isReadOnly
    && hasEnabledCloakNodes
    && activeRuntime
    && activeRuntime.kind !== "cloakbrowser"
    && dismissedCloakWorkflowId !== workflow.id,
  );
  const centerView = useWorkflowStore((s) => s.centerView);
  const setCenterView = useWorkflowStore((s) => s.setCenterView);
  const autoFollow = useWorkflowStore((s) => s.autoFollow);
  const setAutoFollow = useWorkflowStore((s) => s.setAutoFollow);
  const actuatorOnline = useWorkflowStore((s) => s.actuatorOnline);
  const agentOnline = useWorkflowStore((s) => s.agentOnline);
  const isRunning = useWorkflowStore((s) => s.isRunning);
  const agentEditing = useWorkflowStore(isAgentEditing);
  const canUndo = useWorkflowStore((s) => s.past.length > 0);
  const canRedo = useWorkflowStore((s) => s.future.length > 0);
  const catalog = useNodeCatalog();

  const pendingAutoSave = useRef<GFlowWorkflow | null>(null);
  const saveProgress = useRef({ request: 0, timer: 0, mounted: false });
  const [lastSave, setLastSave] = useState<{ workflowId: string; state: "saving" | "saved" | "error" } | null>(null);
  const saveState = lastSave?.workflowId === workflow.id ? lastSave.state : "idle";
  const saveStatus = {
    idle: "",
    saving: t("正在保存流程"),
    saved: t("流程已保存"),
    error: t("流程保存失败"),
  }[saveState];

  useEffect(() => {
    const progress = saveProgress.current;
    progress.mounted = true;
    return () => {
      progress.mounted = false;
      progress.request += 1;
      window.clearTimeout(progress.timer);
    };
  }, []);

  const persistWorkflow = useCallback(async (draft: GFlowWorkflow) => {
    const progress = saveProgress.current;
    if (!progress.mounted || draft.id !== useWorkflowStore.getState().workflow.id) return onSaveRule(draft);

    const request = ++progress.request;
    window.clearTimeout(progress.timer);
    const startedAt = performance.now();
    setLastSave({ workflowId: draft.id, state: "saving" });
    const saved = await onSaveRule(draft);
    if (request !== progress.request) return saved;

    progress.timer = window.setTimeout(() => {
      if (useWorkflowStore.getState().workflow !== draft) {
        setLastSave(null);
        return;
      }
      setLastSave({ workflowId: draft.id, state: saved ? "saved" : "error" });
      progress.timer = window.setTimeout(() => setLastSave(null), 1300);
    }, Math.max(0, 280 - (performance.now() - startedAt)));
    return saved;
  }, [onSaveRule]);

  useEffect(() => {
    if (isReadOnly || !autoSaveWorkflow) return;
    let timer: number | undefined;
    function flush() {
      const draft = pendingAutoSave.current;
      if (!draft) return;
      pendingAutoSave.current = null;
      void persistWorkflow(draft).then((saved) => {
        if (!saved) onNotice({ state: "error", title: t("流程保存失败，请重试。") });
      });
    }
    const unsubscribe = useWorkflowStore.subscribe((next, previous) => {
      if (next.workflow === previous.workflow || isAgentEditing(next)) return;
      window.clearTimeout(timer);
      if (next.workflow.id !== previous.workflow.id) {
        flush();
        return;
      }
      pendingAutoSave.current = next.workflow;
      timer = window.setTimeout(flush, 420);
    });
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
      flush();
    };
  }, [autoSaveWorkflow, isReadOnly, onNotice, persistWorkflow, t]);

  const [agentOpen, setAgentOpen] = useState(() => readPreference("agent-open") === "true");
  const [agentWidth, setAgentWidth] = useState(() => Number(readPreference("agent-width")) || 350);
  const [workspaceWidth, setWorkspaceWidth] = useState(() => window.innerWidth);
  const [agentFailed, setAgentFailed] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [insertEdgeId, setInsertEdgeId] = useState<string | null>(null);
  const [quickDrop, setQuickDrop] = useState<QuickNodeDrop | null>(null);
  const [focused, setFocused] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [openTaskDetailsId, setOpenTaskDetailsId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(() => matchMedia("(max-width: 740px)").matches);

  const workspace = useRef<HTMLElement>(null);
  const taskDetailsButton = useRef<HTMLButtonElement>(null);
  const agentResize = useRef<{ x: number; width: number } | null>(null);
  const maxAgentWidth = Math.max(236, Math.min(720, workspaceWidth <= 740 ? workspaceWidth - 24 : Math.floor(workspaceWidth * 0.58)));
  const minAgentWidth = Math.min(300, maxAgentWidth);
  const shownAgentWidth = Math.max(minAgentWidth, Math.min(maxAgentWidth, agentWidth));

  const changeAgentWidth = (width: number) => {
    const nextWidth = Math.max(minAgentWidth, Math.min(maxAgentWidth, Math.round(width)));
    setAgentWidth(nextWidth);
    savePreference("agent-width", String(nextWidth));
  };

  const libraryButton = useRef<HTMLButtonElement>(null);
  const showLibrary = useCallback(() => {
    if (isReadOnly) return;
    useWorkflowStore.getState().setCenterView("flow");
    setFocused(false);
    setInsertEdgeId(null);
    setQuickDrop(null);
    setLibraryOpen(true);
  }, [isReadOnly]);

  const hideLibrary = () => {
    setLibraryOpen(false);
    setInsertEdgeId(null);
    setQuickDrop(null);
    libraryButton.current?.focus();
  };

  const taskDetails = isReadOnly && !focused && taskMeta?.runId === openTaskDetailsId ? taskMeta : null;
  const showInspector = centerView === "flow" && Boolean(selectedNode && inspectorOpen) && !focused && !taskDetails;
  const closeTaskDetails = () => {
    setOpenTaskDetailsId(null);
    taskDetailsButton.current?.focus();
  };
  const closeInspector = () => useWorkflowStore.getState().setInspectorOpen(false);
  const showAgent = !isReadOnly && agentOpen && !focused && !(narrow && showInspector);
  const toggleAgent = () => {
    if (isReadOnly) return;
    if (!showAgent && narrow && showInspector) closeInspector();
    setAgentOpen(!showAgent);
    savePreference("agent-open", String(!showAgent));
  };
  const showPalette = !isReadOnly && centerView === "flow" && libraryOpen && !focused;
  const issues = useMemo(() => analyzeWorkflowDiagnostics(workflow), [workflow, catalog]);
  const busy = isRunning || agentEditing || isReadOnly;

  useEffect(() => {
    const query = matchMedia("(max-width: 740px)");
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    update();
    return () => query.removeEventListener("change", update);
  }, []);

  useLayoutEffect(() => {
    const area = workspace.current;
    if (!area) return;
    const observer = new ResizeObserver(() => setWorkspaceWidth(area.clientWidth));
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  const handleDesktopSave = useCallback(async () => {
    const state = useWorkflowStore.getState();
    if (isReadOnly || state.isRunning || isAgentEditing(state)) return;
    if (pendingAutoSave.current === state.workflow) pendingAutoSave.current = null;
    const ok = await persistWorkflow(state.workflow);
    onNotice(ok
      ? { state: "success", title: t("流程已保存") }
      : { state: "error", title: t("流程保存失败"), detail: t("请检查服务状态后重新保存。") });
  }, [isReadOnly, persistWorkflow, onNotice, t]);

  useEffect(() => {
    if (isReadOnly) return;
    const save = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.altKey
        || event.shiftKey || event.key.toLowerCase() !== "s" || useWorkflowStore.getState().centerView !== "flow") return;
      event.preventDefault();
      if (!event.repeat) void handleDesktopSave();
    };
    window.addEventListener("keydown", save);
    return () => window.removeEventListener("keydown", save);
  }, [isReadOnly, handleDesktopSave]);

  const rawLiveProgress = isTaskLive && taskMeta ? taskProgressText(taskMeta) : "";
  const liveProgress = rawLiveProgress ? translateRuntimeMessage(rawLiveProgress) : "";
  const livePaused = Boolean(taskMeta && (taskMeta.status === "paused" || taskMeta.status === "pausing"));
  const taskActionBusy = (action: "pause" | "resume" | "stop") =>
    Boolean(taskMeta && pendingTaskAction?.runId === taskMeta.runId && pendingTaskAction.action === action);

  return (
    <div
      className={`workbench desktop-studio-host${isReadOnly ? " desktop-readonly-host" : ""}`}
      data-task-live={isTaskLive || undefined}
    >
      <header className="workbench-header">
        <div className="workbench-identity">
          <div className="workbench-brand cursor-pointer" onClick={onBack}>
            <span className="brand-mark"><img src={`${import.meta.env.BASE_URL}logo.svg`} alt="" /></span>
            <h1>DsCrawler</h1>
          </div>
          {isReadOnly ? (
            <div className="desktop-replay-identity">
              <strong title={taskMeta?.ruleName || workflow.name}>{taskMeta?.ruleName || workflow.name}</strong>
              {taskMeta ? (
                <>
                  <DesktopTaskStatusBadge task={taskMeta} />
                  {liveProgress && (
                    <span className="desktop-replay-live-progress" data-tooltip={liveProgress}>{liveProgress}</span>
                  )}
                </>
              ) : (
                <span className="desktop-badge desktop-badge-neutral">
                  <Lock size={11} />
                  <span>{t("只读回放")}</span>
                </span>
              )}
            </div>
          ) : (
            <>
              <label className="workflow-name">
                <span className="sr-only">{t("工作流名称")}</span>
                <Input value={workflow.name} disabled={busy} spellCheck={false}
                  onChange={(name) => useWorkflowStore.getState().updateWorkflowMeta({ name })} />
              </label>
              <StudioButton className="studio-button workflow-save-button desktop-workflow-save"
                aria-keyshortcuts="Control+S Meta+S" aria-busy={saveState === "saving"} disabled={busy}
                data-save-state={saveState} title={saveStatus || t("保存流程（Ctrl+S）")} onClick={() => void handleDesktopSave()}>
                {saveState === "saving" ? <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />
                  : saveState === "saved" ? <Check size={14} aria-hidden="true" />
                  : saveState === "error" ? <CircleAlert size={14} aria-hidden="true" />
                  : <Save size={14} aria-hidden="true" />}
                <span>{t("保存流程")}</span>
              </StudioButton>
              <span className="sr-only" aria-live="polite">{saveStatus}</span>
            </>
          )}
        </div>

        {(!isReadOnly || isTaskLive) && (
          <nav className="canvas-view-tabs" aria-label={t("工作区视图")}>
            <StudioButton className="canvas-view-tab" aria-label={t("流程画布")} aria-pressed={centerView === "flow"}
              onClick={() => setCenterView("flow")}><Waypoints size={15} /><span>{t("流程画布")}</span></StudioButton>
            <StudioButton className="canvas-view-tab" aria-label={t("浏览器预览")} aria-pressed={centerView === "browser"}
              onClick={() => setCenterView("browser")}><Monitor size={15} /><span>{isTaskLive ? t("实时浏览器") : t("浏览器预览")}</span></StudioButton>
          </nav>
        )}

        <div className="header-actions">
          {isReadOnly ? (
            <>
              <StudioButton className="studio-button" onClick={onBack} title={t("返回任务中心")}>
                <ArrowLeft size={14} />
                <span>{t("返回任务中心")}</span>
              </StudioButton>
              {isTaskLive && taskMeta && onTaskAction && (
                <>
                  {(taskMeta.status === "running" || livePaused) && (
                    <StudioButton
                      className="studio-button"
                      disabled={pendingTaskAction !== null}
                      onClick={() => onTaskAction(taskMeta, livePaused ? "resume" : "pause")}
                    >
                      {taskActionBusy(livePaused ? "resume" : "pause") ? <LoaderCircle size={13} className="motion-safe:animate-spin" />
                        : livePaused ? <Play size={13} /> : <Pause size={13} />}
                      <span>{livePaused ? t("继续运行") : t("暂停")}</span>
                    </StudioButton>
                  )}
                  <StudioButton
                    className="studio-button run-stop"
                    disabled={pendingTaskAction !== null}
                    onClick={() => onTaskAction(taskMeta, "stop")}
                  >
                    {taskActionBusy("stop") ? <LoaderCircle size={13} className="motion-safe:animate-spin" /> : <Square size={13} />}
                    <span>{taskMeta.status === "queued" ? t("取消排队") : t("中断")}</span>
                  </StudioButton>
                </>
              )}
              {onOpenRuleEdit && (
                <StudioButton className="studio-button new-workflow-button" onClick={onOpenRuleEdit}>
                  <span>{t("编辑此流程")}</span>
                </StudioButton>
              )}
              {taskMeta && (
                <StudioButton ref={taskDetailsButton} className="studio-button desktop-replay-details-toggle"
                  aria-controls={taskDetails ? "desktop-task-details" : undefined} aria-expanded={Boolean(taskDetails)}
                  onClick={() => {
                    if (taskDetails) closeTaskDetails();
                    else {
                      setFocused(false);
                      setOpenTaskDetailsId(taskMeta.runId);
                    }
                  }}>
                  <Info size={14} />
                  <span>{t("查看任务详情")}</span>
                </StudioButton>
              )}
              {!isTaskLive && onTriggerTaskRun && (
                <StudioButton className="studio-button primary-button" onClick={() => void onTriggerTaskRun()}>
                  <Play size={14} />
                  <span>{t("重新运行任务")}</span>
                </StudioButton>
              )}
            </>
          ) : (
            <>
              <StudioButton className="studio-button" onClick={onBack} title={t("返回流程管理")}>
                <ArrowLeft size={14} />
                <span>{t("返回流程管理")}</span>
              </StudioButton>
              {onShareWorkflow && (
                <StudioButton className="studio-button" onClick={() => onShareWorkflow(useWorkflowStore.getState().workflow)}>
                  <Share2 size={15} aria-hidden="true" />
                  <span>{t("分享")}</span>
                </StudioButton>
              )}
              {onOpenScheduleForWorkflow && (
                <StudioButton
                  className="studio-button"
                  disabled={busy}
                  title={t("设置定时或周期执行此流程")}
                  onClick={() => onOpenScheduleForWorkflow(workflow)}
                >
                  <CalendarClock size={14} />
                  <span>{t("计划任务")}</span>
                </StudioButton>
              )}
              <WorkflowRunControls onFeedback={onRunFeedback} />
            </>
          )}
          <StudioButton className="studio-icon-button theme-switch" aria-label={theme === "dark" ? t("切换到亮色模式") : t("切换到深色模式")}
            title={theme === "dark" ? t("切换到亮色模式") : t("切换到深色模式")} onClick={onToggleTheme}>
            {theme === "dark" ? <Sun size={17} /> : <Moon size={17} />}
          </StudioButton>
          <WindowControls />
        </div>
      </header>

      <main ref={workspace} className="studio-workspace" style={{ "--agent-width": `${shownAgentWidth}px` } as CSSProperties}
        data-agent-open={showAgent} data-view={centerView} data-focused={focused} onPointerDownCapture={(event) => {
          if (quickDrop && event.target instanceof Element && !event.target.closest("#workflow-library")) hideLibrary();
        }}>
        {showCloakEngineBanner && (
          <div className="desktop-cloak-engine-banner" role="alert">
            <ShieldAlert size={15} />
            <span className="min-w-0 flex-1">
              {t("此流程使用了 CloakBrowser 专属节点，当前默认运行环境为「{name}」，运行时将被拦截。", {
                name: activeRuntime?.name ? translateRuntimeMessage(activeRuntime.name) : t("未知"),
              })}
            </span>
            {onOpenRuntime && (
              <StudioButton
                type="button"
                className="studio-button"
                onClick={onOpenRuntime}
              >
                {t("前往运行环境切换")}
              </StudioButton>
            )}
            <button
              type="button"
              className="text-[var(--muted)] hover:text-[var(--fg)] p-0.5 rounded bg-transparent border-0 cursor-pointer flex items-center"
              aria-label={t("关闭提示")}
              onClick={() => setDismissedCloakWorkflowId(workflow.id)}
            >
              <X size={13} />
            </button>
          </div>
        )}
        <div className="canvas-view" data-inactive={centerView !== "flow"} inert={centerView !== "flow"}>
          <FlowCanvas editingLocked={busy || centerView !== "flow"} workspace={workspace} inspectorVisible={showInspector} agentVisible={showAgent} theme={theme}
            onInsertEdge={(id) => { if (!isReadOnly) { setQuickDrop(null); setInsertEdgeId(id); setLibraryOpen(true); setFocused(false); } }}
            onDropConnection={(drop) => { if (!isReadOnly) { setInsertEdgeId(null); setQuickDrop(drop); setLibraryOpen(true); setFocused(false); } }} />
        </div>
        {(!isReadOnly || isTaskLive) && centerView === "browser" && <div className="canvas-view browser-workspace"><BrowserPreview /></div>}

        {!isReadOnly && centerView === "flow" && <div className="canvas-tool-rail floating-panel" data-canvas-obstacle aria-label={t("画布工具")}>
          <StudioButton ref={libraryButton} className="studio-icon-button" aria-label={t("节点库")} title={t("节点库（/）")}
            aria-controls="workflow-library" aria-expanded={showPalette} disabled={busy}
            onClick={() => showPalette ? hideLibrary() : showLibrary()}><Plus size={20} /></StudioButton>
          <StudioButton className="studio-icon-button" aria-label={t("撤销")} title={t("撤销")} disabled={busy || !canUndo}
            onClick={() => useWorkflowStore.getState().undo()}><Undo2 size={16} /></StudioButton>
          <StudioButton className="studio-icon-button" aria-label={t("重做")} title={t("重做")} disabled={busy || !canRedo}
            onClick={() => useWorkflowStore.getState().redo()}><Redo2 size={16} /></StudioButton>
          <span className="rail-divider" aria-hidden="true" />
          <StudioButton className="studio-icon-button" aria-label={t("自动排版")} title={t("自动排版")} disabled={busy || !workflow.nodes.length}
            onClick={() => useWorkflowStore.getState().autoLayout()}><LayoutDashboard size={16} /></StudioButton>
          <StudioButton className="studio-icon-button follow-control" aria-label={t("自动跟随")} aria-pressed={autoFollow}
            title={autoFollow ? t("暂停自动跟随") : t("开启自动跟随")} onClick={() => setAutoFollow(!autoFollow)}><ScanLine size={16} /></StudioButton>
        </div>}

        {!isReadOnly && (
          <section id="workflow-library" className="floating-panel library-panel" data-quick={Boolean(quickDrop)}
            style={quickDrop ? {
              left: `clamp(8px, ${quickDrop.menu.x}px, calc(100% - min(285px, 100% - 16px) - 8px))`,
              top: `clamp(8px, ${quickDrop.menu.y}px, calc(100% - min(380px, 100% - 16px) - 8px))`,
            } : undefined} data-canvas-obstacle hidden={!showPalette}
            inert={busy} aria-label={t("节点库")} onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) hideLibrary(); }}>
            <NodePaletteSidebar onInsert={hideLibrary} onSearch={showLibrary} onClose={hideLibrary}
              edgeId={insertEdgeId} quickDrop={quickDrop} />
          </section>
        )}

        {!isReadOnly && (
          <aside id="workflow-agent" className="floating-panel agent-panel" data-collapsed={!showAgent}
            data-canvas-obstacle={showAgent ? "" : undefined} inert={!showAgent} aria-labelledby="agent-panel-title">
            <div className="agent-resize" role="separator" tabIndex={0} aria-label={t("调整 DsCrawler Agent 面板宽度")}
              aria-orientation="vertical" aria-valuemin={minAgentWidth} aria-valuemax={maxAgentWidth} aria-valuenow={shownAgentWidth}
              data-tooltip={t("拖动调整 DsCrawler Agent 宽度")}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                agentResize.current = { x: event.clientX, width: shownAgentWidth };
              }}
              onPointerMove={(event) => {
                const start = agentResize.current;
                if (start) changeAgentWidth(start.width + start.x - event.clientX);
              }}
              onLostPointerCapture={() => { agentResize.current = null; }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                changeAgentWidth(shownAgentWidth + (event.key === "ArrowLeft" ? 24 : -24));
              }} />
            <AgentCopilotPanel
              onCollapse={toggleAgent}
              onFailure={setAgentFailed}
              onWorkflowOperation={(operation) => onWorkflowOperation(operation, workflow.id)}
              onSettingsSaved={() => window.dispatchEvent(new Event("geefox:settings-saved"))}
              renderApiKeyField={({ id, value, disabled, baseUrl, serverKey, onChange }) => (
                <div className="desktop-agent-key-modal">
                  <AgentApiKeyField
                    id={id}
                    value={value}
                    disabled={disabled}
                    placeholder={getAgentKeyPlaceholder(baseUrl.trim(), serverKey)}
                    onChange={onChange}
                  />
                </div>
              )}
            />
          </aside>
        )}

        {(!isReadOnly && !showAgent && !focused) && <StudioButton className="floating-panel panel-launcher agent-launcher"
          data-canvas-obstacle aria-controls="workflow-agent" aria-expanded={false} onClick={toggleAgent}>
          <Sparkles size={17} aria-hidden="true" /> DsCrawler Agent {agentEditing ? <span className="agent-working" aria-label={t("运行中")} />
            : agentFailed && <span className="agent-working" data-failed aria-label={t("上次运行失败")} />}
        </StudioButton>}

        {workflow.templateSetup === true && !isReadOnly && centerView === "flow" && !focused &&
          <TemplateSetupPanel key={workflow.id} workflow={workflow} catalog={catalog} outputTargets={outputTargets} proxies={proxies}
            inspecting={showInspector} coveredByAgent={narrow && showAgent} onShowList={() => {
              if (narrow && showAgent) setAgentOpen(false);
              if (showInspector) closeInspector();
            }} onLocate={(id) => {
              useWorkflowStore.getState().focusNode(id, true, true);
              requestAnimationFrame(() => workspace.current?.querySelector<HTMLElement>(".inspector-panel:not([hidden])")?.focus({ preventScroll: true }));
            }} />}

        {selectedNode && inspectorOpen && <aside className="floating-panel inspector-panel" data-canvas-obstacle
          tabIndex={-1} hidden={!showInspector} aria-label={t("节点检查器")} onFocusCapture={(event) => {
            const state = useWorkflowStore.getState();
            if (state.autoFollow && busy && event.target.matches("input, textarea, select, [contenteditable=true]")) {
              state.setAutoFollow(false);
            }
          }} onKeyDown={(event) => {
            if (event.key === "Escape" && !event.defaultPrevented) closeInspector();
          }}>
          {isReadOnly ? <div className="desktop-replay-inspector">
            <header>
              <div className="min-w-0"><h3>{selectedNode.label || selectedNode.slug}</h3><code>{selectedNode.type}</code></div>
              <StudioButton className="studio-icon-button" aria-label={t("关闭节点检查器")} onClick={closeInspector}><X size={16} /></StudioButton>
            </header>
            <details open><summary>{t("节点参数")}</summary><JsonViewer data={selectedNode.config} compact defaultExpandDepth={2} maxHeight={260} /></details>
            <details><summary>{t("运行策略")}</summary><JsonViewer data={selectedNode.policy ?? {}} compact defaultExpandDepth={2} maxHeight={260} /></details>
          </div> : <NodeInspector onClose={closeInspector} />}
        </aside>}

        {taskDetails && (
          <TaskReplayDetails
            task={taskDetails}
            onClose={closeTaskDetails}
            onOpenBrowser={isTaskLive ? () => { setCenterView("browser"); closeTaskDetails(); } : undefined}
          />
        )}

        {(!isReadOnly || isTaskLive) && <CanvasRunPreview workspace={workspace} suppressed={focused} />}
        <LiveDebugDock
          visible={!focused}
          readOnly={isReadOnly}
          stepScreenshotsEnabled={stepScreenshotsEnabled}
          onOpenScreenshotSettings={onOpenScreenshotSettings}
        />
        <HumanCheckpointOverlay />

        <div className="workspace-tools floating-panel" data-canvas-obstacle>
          <div className="workspace-info" onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setDiagnosticsOpen(false);
          }} onKeyDown={(event) => {
            if (event.key !== "Escape" || !diagnosticsOpen) return;
            setDiagnosticsOpen(false);
            event.currentTarget.querySelector("button")?.focus();
          }}>
            <StudioButton className="workspace-info-trigger" title={t("流程诊断")} aria-label={t("流程诊断")}
              aria-expanded={diagnosticsOpen} aria-controls="workflow-diagnostics"
              onClick={() => setDiagnosticsOpen(!diagnosticsOpen)}>
              <AudioLines size={15} />{issues.length > 0 && <span className="text-amber-300">{issues.length}</span>}
            </StudioButton>
            <section id="workflow-diagnostics" className="floating-panel diagnostic-popover" aria-label={t("流程诊断")}
              data-open={diagnosticsOpen} inert={!diagnosticsOpen}>
              <div className="flex flex-wrap gap-3"><ServiceStatus name="Actuator" online={actuatorOnline} /><ServiceStatus name="DsCrawler Agent" online={agentOnline} /></div>
              <ul>
                {!issues.length && <li>{t("未发现静态问题")}</li>}
                {issues.map((issue, index) => (
                  <li key={index} className={issue.severity === "error" ? "text-rose-300" : "text-amber-300"}>
                    <StudioButton type="button" disabled={!issue.nodeId} onClick={() => {
                      if (issue.nodeId) useWorkflowStore.getState().focusNode(issue.nodeId);
                      setDiagnosticsOpen(false);
                      setFocused(false);
                    }}>{translateRuntimeMessage(issue.message)}</StudioButton>
                  </li>
                ))}
              </ul>
            </section>
          </div>
          <StudioButton className="studio-icon-button" aria-pressed={focused} aria-label={focused ? t("恢复工作区面板") : t("专注画布")}
            title={focused ? t("恢复工作区面板") : t("专注画布")} onClick={() => setFocused(!focused)}>{focused ? <PanelRight size={16} /> : <Focus size={16} />}</StudioButton>
        </div>

      </main>
    </div>
  );
}
