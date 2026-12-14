import { useState } from "react";
import { Modal } from "@arco-design/web-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  ExternalLink,
  FolderOpen,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { formatDate, useI18n } from "@/i18n";
import {
  formatBytes,
  type DesktopUpdaterState,
  type DesktopUpdateRuntimeInfo,
  type UpdateNetworkMode,
} from "./updatePreferences";

interface UpdateModalProps {
  visible: boolean;
  state: DesktopUpdaterState;
  runtime: DesktopUpdateRuntimeInfo;
  installing: boolean;
  onClose: () => void;
  onCheck: (overrideNetwork?: UpdateNetworkMode) => void;
  onDownload: () => void;
  onCancelDownload: () => void;
  onInstall: () => void;
  onSkipVersion: (version: string) => void;
  onSwitchNetworkAndRetry: () => void;
  onOpenExternal: (url: string) => void;
  onRevealInstaller: (filePath: string) => void;
}

export function UpdateModal({
  visible,
  state,
  runtime,
  installing,
  onClose,
  onCheck,
  onDownload,
  onCancelDownload,
  onInstall,
  onSkipVersion,
  onSwitchNetworkAndRetry,
  onOpenExternal,
  onRevealInstaller,
}: UpdateModalProps) {
  const { t, locale, translateRuntimeMessage } = useI18n();
  const [showErrorDetail, setShowErrorDetail] = useState(false);

  const isChecking = state.status === "checking";
  const isDownloading = state.status === "downloading";
  const isVerifying = state.status === "verifying";
  const isReady = state.status === "ready";
  const isAvailable = state.status === "available";
  const isUpToDate = state.status === "up_to_date";
  const isError = state.status === "error";
  const latest = state.latest;
  const currentVersion = runtime.version || state.currentVersion;
  const otherModeLabel = state.networkMode === "system" ? t("直连") : t("跟随系统代理");

  const title = isError
    ? t("检查更新失败")
    : isDownloading || isVerifying
      ? t("正在下载新版本")
      : isReady
        ? t("新版本已准备就绪")
        : isUpToDate
          ? t("当前已是最新版本")
          : t("发现 DsCrawler Desktop 新版本");

  const notesBody = locale === "en-US"
    ? (latest?.notesEn || latest?.notesZh || "")
    : (latest?.notesZh || latest?.notesEn || "");
  const formattedDate = latest?.publishedAt ? formatDate(latest.publishedAt) : "";
  const translatedError = state.error ? t(state.error) : "";
  const errorMessage = state.error
    ? (translatedError !== state.error ? translatedError : translateRuntimeMessage(state.error))
    : "";
  // Match both raw backend check errors ("检查更新") and localized English error messages.
  const isCheckError = Boolean(
    state.error && (
      state.error.includes("\u68c0\u67e5\u66f4\u65b0") ||
      /update\s+check|check(?:ing)?(?:\s+for)?\s+updates?/i.test(errorMessage)
    ),
  );

  const footer = (() => {
    if (isDownloading || isVerifying) {
      return (
        <div className="desktop-update-footer">
          <StudioButton className="studio-button" disabled={isVerifying} onClick={onCancelDownload}>
            <span>{t("取消下载")}</span>
          </StudioButton>
          <StudioButton className="studio-button primary-button" onClick={onClose}>
            <span>{t("后台下载")}</span>
          </StudioButton>
        </div>
      );
    }
    if (isReady && state.installerPath) {
      return (
        <div className="desktop-update-footer">
          <StudioButton className="studio-button" onClick={() => onRevealInstaller(state.installerPath!)}>
            <FolderOpen size={14} aria-hidden="true" />
            <span>{t("打开所在目录")}</span>
          </StudioButton>
          <div className="flex items-center gap-2">
            <StudioButton className="studio-button" disabled={installing} onClick={onClose}>
              <span>{t("稍后")}</span>
            </StudioButton>
            <StudioButton className="studio-button primary-button" disabled={installing} onClick={onInstall}>
              {installing && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
              <span>{installing ? t("正在准备…") : t("立即更新")}</span>
            </StudioButton>
          </div>
        </div>
      );
    }
    if (isError) {
      return (
        <div className="desktop-update-footer">
          <StudioButton
            className="studio-button"
            onClick={() => onOpenExternal(latest?.releaseUrl || "https://github.com/kolehank/geefox/releases")}
          >
            <ExternalLink size={14} aria-hidden="true" />
            <span>{t("前往 GitHub Releases")}</span>
          </StudioButton>
          <div className="flex items-center gap-2">
            <StudioButton className="studio-button" onClick={onSwitchNetworkAndRetry}>
              <span>{t("改用{mode}重试", { mode: otherModeLabel })}</span>
            </StudioButton>
            <StudioButton
              className="studio-button primary-button"
              onClick={() => (latest && !isCheckError ? onDownload() : onCheck())}
            >
              <RefreshCw size={14} aria-hidden="true" />
              <span>{t("重试")}</span>
            </StudioButton>
          </div>
        </div>
      );
    }
    if (isAvailable && latest) {
      return (
        <div className="desktop-update-footer">
          <StudioButton className="studio-button" onClick={() => onSkipVersion(latest.version)}>
            <span>{t("跳过此版本")}</span>
          </StudioButton>
          <div className="flex items-center gap-2">
            <StudioButton className="studio-button" onClick={onClose}>
              <span>{t("稍后提醒")}</span>
            </StudioButton>
            <StudioButton className="studio-button primary-button" onClick={onDownload}>
              <Download size={14} aria-hidden="true" />
              <span>{t("立即下载")}</span>
            </StudioButton>
          </div>
        </div>
      );
    }
    return (
      <div className="desktop-update-footer">
        <StudioButton
          className="studio-button"
          onClick={() => onOpenExternal("https://github.com/kolehank/geefox/releases")}
        >
          <ExternalLink size={14} aria-hidden="true" />
          <span>{t("查看全部版本")}</span>
        </StudioButton>
        <div className="flex items-center gap-2">
          <StudioButton className="studio-button" disabled={isChecking} onClick={() => onCheck()}>
            {isChecking && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
            <span>{isChecking ? t("检查中…") : t("重新检查")}</span>
          </StudioButton>
          <StudioButton className="studio-button primary-button" onClick={onClose}>
            <span>{t("关闭")}</span>
          </StudioButton>
        </div>
      </div>
    );
  })();

  return (
    <Modal
      visible={visible}
      alignCenter
      className="workbench-modal desktop-update-modal"
      title={title}
      onCancel={onClose}
      focusLock
      autoFocus
      footer={footer}
    >
      <div className="desktop-update-body">
        {latest ? (
          <div className="desktop-update-hero">
            <div className="desktop-update-versions">
              <span className="desktop-badge desktop-badge-neutral tabular-nums">v{currentVersion}</span>
              <ArrowRight size={14} className="text-[var(--muted)]" aria-hidden="true" />
              <span className="desktop-badge desktop-badge-accent tabular-nums">
                <Sparkles size={12} aria-hidden="true" />
                <span>v{latest.version}</span>
              </span>
              {formattedDate && <span className="text-xs text-[var(--muted)]">{formattedDate}</span>}
            </div>
            <div className="desktop-update-meta-line">
              <span className="truncate" title={latest.asset.file}>{latest.asset.file}</span>
              {latest.asset.size > 0 && (
                <span className="shrink-0 tabular-nums">{formatBytes(latest.asset.size)}</span>
              )}
            </div>
          </div>
        ) : (
          <div className="desktop-update-hero">
            <div className="desktop-update-versions">
              <span className="desktop-badge desktop-badge-neutral tabular-nums">{t("当前版本 v{version}", { version: currentVersion })}</span>
              <span className="text-xs text-[var(--muted)]">{t("目标平台：{targetKey}", { targetKey: runtime.targetKey })}</span>
            </div>
          </div>
        )}

        {isChecking && (
          <div className="desktop-update-status-card">
            <LoaderCircle size={16} className="motion-safe:animate-spin text-[var(--accent)]" aria-hidden="true" />
            <span>{t("正在连接 GitHub Releases 检查最新版本（{mode}）…", { mode: state.networkMode === "direct" ? t("直连") : t("跟随系统代理") })}</span>
          </div>
        )}

        {isUpToDate && (
          <div className="desktop-update-status-card" data-tone="success">
            <CheckCircle2 size={16} className="text-[var(--ok)] shrink-0" aria-hidden="true" />
            <span>{t("当前运行的 v{version} 已是最新正式版本。", { version: currentVersion })}</span>
          </div>
        )}

        {isError && state.error && (
          <div className="desktop-update-error-card" role="alert">
            <div className="flex items-start gap-2">
              <AlertTriangle size={16} className="text-[var(--danger)] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-semibold text-[var(--fg)]">{errorMessage}</div>
                <div className="text-xs text-[var(--muted)]">
                  {t("当前网络策略：{currentMode}；可尝试切换为「{otherMode}」或前往 GitHub Releases 手动下载。", {
                    currentMode: state.networkMode === "system" ? t("跟随系统代理") : t("直连"),
                    otherMode: otherModeLabel,
                  })}
                </div>
                {state.errorDetail && (
                  <div>
                    <button
                      type="button"
                      className="text-xs text-[var(--accent)] underline cursor-pointer bg-transparent border-0 p-0"
                      onClick={() => setShowErrorDetail((v) => !v)}
                    >
                      {showErrorDetail ? t("收起错误详情") : t("查看错误详情")}
                    </button>
                    {showErrorDetail && (
                      <pre className="desktop-update-error-detail">{state.errorDetail}</pre>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {(isDownloading || isVerifying) && (
          <div className="desktop-update-progress-card">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-[var(--fg)]">
                {isVerifying
                  ? t("正在校验安装包 SHA-256 完整性…")
                  : state.retryAttempt > 0
                    ? t("网络波动，正在进行第 {attempt}/{total} 次断点续传…", {
                        attempt: state.retryAttempt,
                        total: state.retryTotal,
                      })
                    : t("正在从 GitHub 下载安装包…")}
              </span>
              <span className="tabular-nums font-semibold text-[var(--accent)]">{state.percent}%</span>
            </div>
            <div
              className="desktop-update-progress-track"
              role="progressbar"
              aria-label={t("更新下载进度")}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={state.percent}
            >
              <div className="desktop-update-progress-fill" style={{ width: `${state.percent}%` }} />
            </div>
            <div className="flex items-center justify-between text-xs text-[var(--muted)] tabular-nums">
              <span>
                {formatBytes(state.downloadedBytes)} / {formatBytes(state.totalBytes || latest?.asset.size || 0)}
              </span>
              <span>{state.speedBytesPerSec > 0 ? `${formatBytes(state.speedBytesPerSec)}/s` : t("准备中…")}</span>
            </div>
          </div>
        )}

        {isReady && (
          <div className="desktop-update-status-card" data-tone="success">
            <CheckCircle2 size={16} className="text-[var(--ok)] shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 text-xs">
              <div className="font-semibold text-[var(--fg)]">
                {t("安装包已下载并校验通过，点击「立即更新」将优雅退出当前应用并直接启动安装程序。")}
              </div>
              {runtime.macosTranslocated && (
                <div className="text-[var(--warning)]">
                  {t("检测到当前正从临时只读目录运行（AppTranslocation），打开磁盘映像后请拖动覆盖「应用程序」目录后再启动。")}
                </div>
              )}
              {runtime.platform === "linux" && runtime.installKind === "deb" && (
                <div className="text-[var(--muted)]">
                  {t("Linux `.deb` 安装包需要系统提权安装，点击后将打开安装包所在目录，可执行 `sudo apt install ./{file}` 完成升级。", {
                    file: latest?.asset.file ?? "",
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {notesBody && (
          <div className="desktop-update-notes">
            <div className="desktop-update-notes-label">{t("更新说明")}</div>
            <div className="desktop-update-notes-content">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{notesBody}</ReactMarkdown>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

interface UpdateActiveTasksModalProps {
  visible: boolean;
  activeTaskCount: number;
  stoppingTasks: boolean;
  onCancel: () => void;
  onConfirmStopAndUpdate: () => void;
}

export function UpdateActiveTasksModal({
  visible,
  activeTaskCount,
  stoppingTasks,
  onCancel,
  onConfirmStopAndUpdate,
}: UpdateActiveTasksModalProps) {
  const { t } = useI18n();
  return (
    <Modal
      visible={visible}
      alignCenter
      className="workbench-modal desktop-update-confirm-modal"
      title={t("确认继续更新")}
      closable={!stoppingTasks}
      maskClosable={!stoppingTasks}
      escToExit={!stoppingTasks}
      focusLock
      autoFocus
      onCancel={() => {
        if (!stoppingTasks) onCancel();
      }}
      footer={
        <div className="workflow-delete-actions">
          <StudioButton className="studio-button" disabled={stoppingTasks} onClick={onCancel}>
            <span>{t("取消")}</span>
          </StudioButton>
          <StudioButton className="studio-button primary-button" disabled={stoppingTasks} onClick={onConfirmStopAndUpdate}>
            {stoppingTasks && <LoaderCircle size={14} className="motion-safe:animate-spin" aria-hidden="true" />}
            <span>{stoppingTasks ? t("正在结束任务…") : t("更新")}</span>
          </StudioButton>
        </div>
      }
    >
      <div className="space-y-2">
        <p className="m-0 font-semibold text-[var(--fg)]">
          {t("当前有进行中的任务，是否结束任务继续更新？")}
        </p>
        <p className="m-0 text-xs text-[var(--muted)]">
          {activeTaskCount === 1
            ? t("当前仍有 1 个运行中、排队中或已暂停的任务。点击「更新」将先中止这些任务并安全关闭后台浏览器进程，随后启动新版本安装包；点击「取消」将继续保留任务运行。")
            : t("当前仍有 {count} 个运行中、排队中或已暂停的任务。点击「更新」将先中止这些任务并安全关闭后台浏览器进程，随后启动新版本安装包；点击「取消」将继续保留任务运行。", { count: activeTaskCount })}
        </p>
      </div>
    </Modal>
  );
}

interface UpdateReadyToastProps {
  version: string;
  onLater: () => void;
  onInstallNow: () => void;
}

export function UpdateReadyToast({ version, onLater, onInstallNow }: UpdateReadyToastProps) {
  const { t } = useI18n();
  return (
    <div className="desktop-update-toast" role="status" aria-live="polite">
      <div className="desktop-update-toast-icon">
        <Sparkles size={15} aria-hidden="true" />
      </div>
      <div className="desktop-update-toast-copy">
        <strong>{t("v{version} 新版本已就绪", { version })}</strong>
        <span>{t("点击即可退出并启动更新安装包")}</span>
      </div>
      <div className="desktop-update-toast-actions">
        <StudioButton className="studio-button" onClick={onLater}>
          <span>{t("稍后")}</span>
        </StudioButton>
        <StudioButton className="studio-button primary-button" onClick={onInstallNow}>
          <span>{t("立即更新")}</span>
        </StudioButton>
      </div>
      <StudioButton className="studio-icon-button" aria-label={t("暂不提醒")} onClick={onLater}>
        <X size={14} />
      </StudioButton>
    </div>
  );
}

interface VersionJumpModalProps {
  visible: boolean;
  previousVersion: string;
  currentVersion: string;
  onClose: () => void;
  onOpenReleases: () => void;
}

export function VersionJumpModal({
  visible,
  previousVersion,
  currentVersion,
  onClose,
  onOpenReleases,
}: VersionJumpModalProps) {
  const { t } = useI18n();
  const jumpMessage = t(
    "DsCrawler Desktop 已从 v{previousVersion} 升级到 v{currentVersion}，所有工作流、任务历史与代理配置均已保留。",
    { previousVersion: "\u00001\u0000", currentVersion: "\u00002\u0000" },
  );
  const [beforePrev, rest = ""] = jumpMessage.split("v\u00001\u0000");
  const [betweenVersions, afterCurr = ""] = rest.split("v\u00002\u0000");
  return (
    <Modal
      visible={visible}
      alignCenter
      className="workbench-modal"
      title={t("已成功更新至 v{version}", { version: currentVersion })}
      onCancel={onClose}
      footer={
        <div className="workflow-delete-actions">
          <StudioButton className="studio-button" onClick={onOpenReleases}>
            <ExternalLink size={14} aria-hidden="true" />
            <span>{t("查看发布说明")}</span>
          </StudioButton>
          <StudioButton className="studio-button primary-button" onClick={onClose}>
            <span>{t("开始使用")}</span>
          </StudioButton>
        </div>
      }
    >
      <p className="m-0 text-sm text-[var(--fg)]">
        {beforePrev}
        <strong>v{previousVersion}</strong>
        {betweenVersions}
        <strong>v{currentVersion}</strong>
        {afterCurr}
      </p>
    </Modal>
  );
}
