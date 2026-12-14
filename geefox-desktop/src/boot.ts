/**
 * Drive the Electron startup splash screen with real backend stages and smooth fade-out.
 */

import "./i18n/en-US";
import { t } from "@/i18n";
import type { DesktopRuntimeProfile, DesktopTaskStats, DesktopTaskSummary, PendingTaskCheckpoint } from "./DesktopViews";
import type {
  DesktopScheduleRecord,
  DesktopScheduleStats,
  DesktopSchedulerSettings,
  MissedScheduleAlert,
} from "./scheduleTypes";
import type { DataCenterStats, OutputTargetProfile, StorageStatus } from "./dataCenterTypes";
import type { DesktopProxyProfile } from "./proxyTypes";

export interface InitialBootstrapPayload {
  dataDir?: string;
  rules?: unknown[];
  tasks?: DesktopTaskSummary[];
  taskStats?: DesktopTaskStats;
  taskTotal?: number;
  taskMaxParallel?: number;
  taskCaptureStepScreenshots?: boolean;
  skipAgentRunData?: boolean;
  schedulerSettings?: DesktopSchedulerSettings;
  missedSchedules?: MissedScheduleAlert[];
  pendingCheckpoints?: PendingTaskCheckpoint[];
  schedules?: DesktopScheduleRecord[];
  scheduleStats?: DesktopScheduleStats;
  storageStatus?: StorageStatus;
  outputTargets?: OutputTargetProfile[];
  proxies?: DesktopProxyProfile[];
  dataStats?: DataCenterStats;
  runtimes?: DesktopRuntimeProfile[];
  activeRuntime?: unknown;
  fromLive: boolean;
  actuatorOnline?: boolean;
  agentOnline?: boolean;
}

const isDesktopProtocol = window.location.protocol === "dscrawler:";

const BACKEND_STAGE_KEYS: Readonly<Record<string, { pct: number; key: string }>> = {
  waiting: { pct: 22, key: "正在连接桌面服务" },
  starting: { pct: 28, key: "正在启动桌面服务" },
  database: { pct: 40, key: "正在连接数据库" },
  browsers: { pct: 50, key: "正在检查浏览器环境" },
  actuator: { pct: 60, key: "正在初始化 Actuator" },
  listening: { pct: 68, key: "正在等待 Actuator 就绪" },
  ready: { pct: 74, key: "正在读取工作台数据" },
  failed: { pct: 68, key: "桌面服务启动失败" },
};

function getBackendStage(stage?: string): { pct: number; label: string } {
  const entry = BACKEND_STAGE_KEYS[stage ?? "waiting"] ?? BACKEND_STAGE_KEYS.waiting;
  return { pct: entry.pct, label: t(entry.key) };
}

let lastProgress = 14;
let lastText = "";
let shutdownActive = false;
let shutdownPaintedNotified = false;
let lastShutdownProgress = 0;
let fadeTimer: number | null = null;

function setBootProgress(progress: number, text: string) {
  if (shutdownActive || progress < lastProgress || (progress === lastProgress && text === lastText)) return;
  lastProgress = progress;
  lastText = text;

  const fill = document.getElementById("preboot-fill");
  const track = document.getElementById("preboot-track");
  const label = document.getElementById("preboot-status-text");
  if (fill) fill.style.width = progress + "%";
  if (track) track.setAttribute("aria-valuenow", String(progress));
  if (label) label.textContent = text;
}

function syncPrebootTheme() {
  const theme = document.body?.dataset?.theme;
  if (theme === "dark") document.documentElement.dataset.prebootTheme = "dark";
  else if (theme === "light") delete document.documentElement.dataset.prebootTheme;
}

function applyShutdownProgress(rawPct: number, label: string) {
  if (fadeTimer !== null) {
    window.clearTimeout(fadeTimer);
    fadeTimer = null;
  }
  const firstEntry = !shutdownActive;
  shutdownActive = true;
  syncPrebootTheme();

  const progress = Math.max(firstEntry ? 0 : lastShutdownProgress, Math.min(100, Math.round(rawPct)));
  lastShutdownProgress = progress;

  const splash = document.getElementById("preboot-splash");
  const fill = document.getElementById("preboot-fill");
  const track = document.getElementById("preboot-track");
  const statusText = document.getElementById("preboot-status-text");

  if (fill && firstEntry) {
    fill.style.transition = "none";
    fill.style.width = `${progress}%`;
    void fill.offsetWidth;
    fill.style.transition = "";
  } else if (fill) {
    fill.style.width = `${progress}%`;
  }
  if (track) {
    track.setAttribute("aria-label", t("退出进度"));
    track.setAttribute("aria-valuenow", String(progress));
  }
  if (statusText) statusText.textContent = label;

  if (splash) {
    const wasHidden = splash.dataset.hidden === "true";
    splash.dataset.mode = "shutdown";
    if (wasHidden) {
      delete splash.dataset.hidden;
      splash.dataset.fade = "true";
      void splash.offsetWidth;
    }
    delete splash.dataset.fade;
  }

  if (!shutdownPaintedNotified) {
    shutdownPaintedNotified = true;
    void nextFrame().then(() => {
      window.dsCrawlerDesktop?.notifyShutdownPainted?.();
    });
  }
}

window.dsCrawlerDesktop?.onShutdownProgress?.((payload) => {
  if (payload && typeof payload.label === "string") {
    applyShutdownProgress(Number(payload.pct) || 18, payload.label);
  }
});

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeServiceHealth(service: "actuator" | "agent", timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(`/api/${service}/health`, {
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok && (await response.json()).service === `dscrawler-${service}`;
  } catch {
    return false;
  }
}

interface LiveBootstrapResult {
  payload: InitialBootstrapPayload | null;
  actuatorOnline: boolean;
}

async function waitForLiveBootstrap(
  maxWaitMs: number,
  onBackendStage: (pct: number, text: string) => void,
): Promise<LiveBootstrapResult> {
  const deadline = performance.now() + maxWaitMs;
  let lastPayload: InitialBootstrapPayload | null = null;
  while (performance.now() < deadline) {
    if (isDesktopProtocol) {
      try {
        const response = await fetch("/__boot__/backend-status", {
          cache: "no-store",
          signal: AbortSignal.timeout(450),
        });
        if (response.ok) {
          const { stage } = (await response.json()) as { stage?: string };
          const mapped = getBackendStage(stage);
          onBackendStage(mapped.pct, mapped.label);
        }
      } catch {
        const mapped = getBackendStage("waiting");
        onBackendStage(mapped.pct, mapped.label);
      }
    }
    try {
      const response = await fetch("/api/actuator/desktop/bootstrap", {
        cache: "no-store",
        signal: AbortSignal.timeout(2200),
      });
      if (response.ok) {
        const fromCache = response.headers.get("X-Geefox-Source") === "cache";
        const json = await response.json();
        lastPayload = { ...json, fromLive: !fromCache };
        if (!fromCache && (await probeServiceHealth("actuator", 1500))) {
          return { payload: lastPayload, actuatorOnline: true };
        }
      }
    } catch {
      /* Backend may still be starting. */
    }
    await sleep(120);
  }
  return { payload: lastPayload, actuatorOnline: false };
}

async function waitForAgentReady(
  maxWaitMs: number,
  onStage: (pct: number, text: string) => void,
): Promise<boolean> {
  if (!isDesktopProtocol) {
    return await probeServiceHealth("agent", 800);
  }
  const deadline = performance.now() + maxWaitMs;
  while (performance.now() < deadline) {
    try {
      const response = await fetch("/__boot__/backend-status", {
        cache: "no-store",
        signal: AbortSignal.timeout(450),
      });
      if (response.ok) {
        const { agentStage } = (await response.json()) as { agentStage?: string };
        if (agentStage === "failed") return false;
        if (agentStage === "listening") {
          onStage(90, t("正在等待 Agent 就绪"));
          if (await probeServiceHealth("agent", 2000)) return true;
        } else {
          onStage(82, t("正在启动 Agent 服务"));
        }
      }
    } catch {
      onStage(82, t("正在启动 Agent 服务"));
    }
    await sleep(150);
  }
  return false;
}

async function runBootSequence() {
  const isElectron = isDesktopProtocol ||
    window.location.protocol === "file:" ||
    navigator.userAgent.includes("Electron");
  if (!isElectron) {
    const winbar = document.getElementById("preboot-winbar");
    if (winbar) winbar.style.display = "none";
  }

  // Wait for Frame #1 of #preboot-splash to paint, then wait until mainWindow.show() completes
  // before importing heavy workbench chunks or spawning sidecars.
  await nextFrame();
  window.dsCrawlerDesktop?.notifySplashPainted?.();

  if (isDesktopProtocol) {
    await fetch("/__boot__/wait-shown", {
      cache: "no-store",
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
    void fetch("/__boot__/start-backend", { method: "POST" }).catch(() => {});
  } else {
    setBootProgress(28, getBackendStage("waiting").label);
  }

  // Load the workbench bundle and wait for all desktop services concurrently.
  const mainPromise = import("./main");
  const bootstrapResult = await waitForLiveBootstrap(isDesktopProtocol ? 18000 : 12000, (pct, text) => {
    setBootProgress(pct, text);
  });

  const agentOnline = bootstrapResult.actuatorOnline
    ? await waitForAgentReady(isDesktopProtocol ? 25000 : 800, (pct, text) => {
        setBootProgress(pct, text);
      })
    : false;

  const appModule = await mainPromise;
  if (bootstrapResult.actuatorOnline) {
    await Promise.race([appModule.warmNodeCatalog(), sleep(1500)]);
  }

  setBootProgress(95, t("正在渲染工作台"));

  const finalBootstrap: InitialBootstrapPayload | null = bootstrapResult.payload
    ? {
        ...bootstrapResult.payload,
        actuatorOnline: bootstrapResult.actuatorOnline,
        agentOnline,
      }
    : null;

  const rootEl = document.getElementById("root");
  if (rootEl) appModule.mountDesktopApp(rootEl, finalBootstrap);

  await nextFrame();
  setBootProgress(100, t("加载完成 即将启动"));

  await sleep(160);
  if (shutdownActive) return;
  if (isDesktopProtocol) {
    void fetch("/__boot__/ui-ready", { method: "POST" }).catch(() => {});
  }
  const splash = document.getElementById("preboot-splash");
  if (splash) {
    splash.dataset.fade = "true";
    fadeTimer = window.setTimeout(() => {
      fadeTimer = null;
      if (!shutdownActive) splash.dataset.hidden = "true";
    }, 280);
  }
}

void runBootSequence().catch((error: unknown) => {
  console.error("Workbench startup failed", error);
  setBootProgress(100, t("工作台加载失败"));
});
