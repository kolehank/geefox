import { Minus, Square, X } from "lucide-react";
import { StudioButton } from "@/components/ui/StudioButton";
import { useI18n, type LanguagePreference } from "@/i18n";
import type { TemplateSharingBridge, TemplateSourcesBridge } from "./templateSharingTypes";

declare global {
  interface Window {
    dsCrawlerDesktop?: {
      isElectron?: boolean;
      platform?: string;
      getBackendPort?: () => number;
      getBackendToken?: () => string;
      confirmAction?: (payload: { title?: string; message?: string; confirmLabel?: string; cancelLabel?: string }) => Promise<boolean>;
      getSystemLocale?: () => string;
      setCloseBehavior?: (behavior: "minimize" | "quit") => void;
      setGpuAcceleration?: (enabled: boolean) => void;
      setLanguage?: (lang: LanguagePreference) => void;
      setLaunchOnStartup?: (enabled: boolean) => Promise<{ ok: true; enabled: boolean } | { error: string }>;
      notifySplashPainted?: () => void;
      notifyShutdownPainted?: () => void;
      onShutdownProgress?: (listener: (payload: { pct: number; label: string }) => void) => () => void;
      minimize?: () => void;
      toggleMaximize?: () => void;
      close?: () => void;
      chooseDataDirectory?: () => Promise<{ id: string } | { error: string } | null>;
      checkDataDirectory?: (id: string) => Promise<{ id: string; source: string; target: string } | { error: string }>;
      migrateDataDirectory?: (id: string) => Promise<{ dataDir: string; warning?: string } | { error: string }>;
      chooseBrowserExecutable?: (defaultPath?: string) => Promise<{ path: string } | { error: string } | null>;
      chooseBrowserProfileDirectory?: (defaultPath?: string) => Promise<{ path: string } | { error: string } | null>;
      openExtensionFolder?: () => Promise<{ ok: true; path: string } | { error: string }>;
      openExternalUrl?: (url: string) => Promise<{ ok: true } | { error: string }>;
      templateSharing?: TemplateSharingBridge;
      templateSources?: TemplateSourcesBridge;
      readTemplateCommunityIndex?: (sourceId?: string) => Promise<string | null>;
      downloadCommunityTemplate?: (id: string, digest: string, sourceId?: string) => Promise<string | null>;
      getUpdateRuntime?: () => Promise<{
        version: string;
        platform: string;
        arch: string;
        targetKey: string;
        installKind: string;
        macosTranslocated: boolean;
        isPackaged: boolean;
      } | null>;
      installUpdate?: (payload: { installerPath: string; installKind?: string }) => Promise<{ ok?: boolean; quitting?: boolean; revealed?: boolean; path?: string; error?: string }>;
      revealFile?: (filePath: string) => Promise<{ ok?: boolean; error?: string }>;
    };
  }
}

function isElectronEnv(): boolean {
  if (typeof window === "undefined") return false;
  if (window.dsCrawlerDesktop?.isElectron) return true;
  if (window.location.protocol === "dscrawler:" || window.location.protocol === "file:") return true;
  return typeof navigator !== "undefined" && navigator.userAgent.includes("Electron");
}

function sendWindowCommand(action: "minimize" | "toggle-maximize" | "close") {
  const bridge = window.dsCrawlerDesktop;
  if (bridge?.isElectron) {
    if (action === "minimize") bridge.minimize?.();
    else if (action === "toggle-maximize") bridge.toggleMaximize?.();
    else if (action === "close") bridge.close?.();
    return;
  }
  window.open(`dscrawler://app/__win__/${action}`);
}

export function WindowControls() {
  const { t } = useI18n();
  if (!isElectronEnv()) return null;

  return (
    <div className="desktop-window-controls" aria-label={t("窗口控制")}>
      <StudioButton
        className="studio-icon-button desktop-win-btn"
        aria-label={t("最小化窗口")}
        title={t("最小化")}
        onClick={() => sendWindowCommand("minimize")}
      >
        <Minus size={15} />
      </StudioButton>
      <StudioButton
        className="studio-icon-button desktop-win-btn"
        aria-label={t("最大化或还原窗口")}
        title={t("最大化 / 还原")}
        onClick={() => sendWindowCommand("toggle-maximize")}
      >
        <Square size={13} />
      </StudioButton>
      <StudioButton
        className="studio-icon-button desktop-win-btn desktop-win-close"
        aria-label={t("关闭窗口")}
        title={t("关闭")}
        onClick={() => sendWindowCommand("close")}
      >
        <X size={16} />
      </StudioButton>
    </div>
  );
}
