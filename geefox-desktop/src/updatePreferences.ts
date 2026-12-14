import { readPreference, savePreference } from "@/engine/appearance";

export type UpdateNetworkMode = "system" | "direct";
export type UpdateCheckStatus =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "error";

export interface UpdateAssetInfo {
  file: string;
  url: string;
  size: number;
  sha256?: string | null;
}

export interface UpdateReleaseInfo {
  version: string;
  tag: string;
  publishedAt: string;
  releaseUrl: string;
  notesZh: string;
  notesEn: string;
  asset: UpdateAssetInfo;
}

export interface DesktopUpdaterState {
  status: UpdateCheckStatus;
  source: "auto" | "manual" | null;
  currentVersion: string;
  targetKey: string;
  networkMode: UpdateNetworkMode;
  latest: UpdateReleaseInfo | null;
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  retryAttempt: number;
  retryTotal: number;
  installerPath: string | null;
  error: string | null;
  errorDetail: string | null;
  checkedAt: string | null;
  activeTaskCount?: number;
}

export interface DesktopUpdateRuntimeInfo {
  version: string;
  platform: string;
  arch: string;
  targetKey: string;
  installKind: string;
  macosTranslocated: boolean;
  isPackaged: boolean;
}

export interface DesktopUpdatePreferences {
  autoCheck: boolean;
  networkMode: UpdateNetworkMode;
  lastCheckAt: string | null;
  skippedVersion: string | null;
  lastRunVersion: string | null;
}

const UPDATE_PREFS_KEY = "desktop.updater";

export const DEFAULT_UPDATE_PREFERENCES: DesktopUpdatePreferences = {
  autoCheck: true,
  networkMode: "system",
  lastCheckAt: null,
  skippedVersion: null,
  lastRunVersion: null,
};

export function readDesktopUpdatePreferences(): DesktopUpdatePreferences {
  let saved: Partial<DesktopUpdatePreferences> | null = null;
  try {
    saved = JSON.parse(readPreference(UPDATE_PREFS_KEY) ?? "null");
  } catch {
    // Corrupted JSON falls back cleanly to defaults.
  }
  return {
    autoCheck: saved?.autoCheck !== false,
    networkMode: saved?.networkMode === "direct" ? "direct" : "system",
    lastCheckAt: typeof saved?.lastCheckAt === "string" ? saved.lastCheckAt : null,
    skippedVersion: typeof saved?.skippedVersion === "string" && saved.skippedVersion.trim() ? saved.skippedVersion.trim() : null,
    lastRunVersion: typeof saved?.lastRunVersion === "string" && saved.lastRunVersion.trim() ? saved.lastRunVersion.trim() : null,
  };
}

export function saveDesktopUpdatePreferences(prefs: DesktopUpdatePreferences): boolean {
  const encoded = JSON.stringify(prefs);
  savePreference(UPDATE_PREFS_KEY, encoded);
  return readPreference(UPDATE_PREFS_KEY) === encoded;
}

export function shouldAutoCheckUpdates(prefs: DesktopUpdatePreferences): boolean {
  return Boolean(prefs.autoCheck);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

export function compareVersions(a: string, b: string): number {
  const clean = (raw: string) =>
    raw.trim().replace(/^v/i, "").split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pa = clean(a);
  const pb = clean(b);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  return 0;
}

export function getFallbackUpdateRuntime(): DesktopUpdateRuntimeInfo {
  return {
    version: "0.0.6",
    platform: typeof window !== "undefined" && window.dsCrawlerDesktop?.platform ? window.dsCrawlerDesktop.platform : "win32",
    arch: "x64",
    targetKey: "win32-x64",
    installKind: "nsis",
    macosTranslocated: false,
    isPackaged: false,
  };
}
