import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, net as electronNet, protocol, safeStorage, screen, shell, Tray } from "electron";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, promisify } from "node:util";
import { createTemplateSharing, shareErrorCode, shareErrorContext } from "./template-github.mjs";
import { createTemplateHistory } from "./template-history.mjs";
import { createTemplateSourceStore, inspectCommunityRepository, sourceUrls } from "./template-sources.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const resourcesRoot = app.isPackaged ? process.resourcesPath : repoRoot;
function preferredPort(value, fallback) {
  const port = value?.trim() ? Number(value) : NaN;
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : fallback;
}
const backendPreferredPort = preferredPort(process.env.DSCRAWLER_DESKTOP_PORT, 8785);
const agentPreferredPort = preferredPort(process.env.DSCRAWLER_DESKTOP_AGENT_PORT, 8786);
const localOrigin = (port) => `http://127.0.0.1:${port}`;
const desktopShutdownToken = process.env.DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN || randomUUID().replaceAll("-", "");
const agentShutdownToken = desktopShutdownToken;
const requestedUserData = app.commandLine.getSwitchValue("user-data-dir");
if (requestedUserData && path.isAbsolute(requestedUserData)) {
  fs.mkdirSync(requestedUserData, { recursive: true });
  app.setPath("userData", path.resolve(requestedUserData));
}
const bootStatusPath = path.join(app.getPath("userData"), `boot-stage-${process.pid}.txt`);
const agentStatusPath = bootStatusPath + ".agent";
const closeBehaviorPath = path.join(app.getPath("userData"), "window-close-behavior.txt");
const themePreferencePath = path.join(app.getPath("userData"), "window-theme.txt");
const languagePreferencePath = path.join(app.getPath("userData"), "window-language.txt");
const gpuAccelerationPath = path.join(app.getPath("userData"), "gpu-acceleration.txt");
const launchOnStartupPath = path.join(app.getPath("userData"), "launch-on-startup.txt");
const launchedHidden = process.argv.includes("--autostart-hidden");
const isDev = !app.isPackaged && (process.argv.includes("--dev") || process.env.DSCRAWLER_DESKTOP_DEV === "1");
// Packaged builds require this per-install token on every sidecar HTTP/WS call.
// Dev mode (Vite proxy) intentionally leaves the token unset; the origin guard
// still blocks cross-site pages in that mode.
const desktopApiToken = process.env.DSCRAWLER_DESKTOP_API_TOKEN?.trim()
  || (isDev ? "" : randomUUID().replaceAll("-", ""));
const UI_DEV_URL = process.env.DSCRAWLER_UI_URL || "http://127.0.0.1:5174";
const iconFileName = process.platform === "win32" ? "icon.ico" : "icon.png";
const windowIconPath = app.isPackaged
  ? path.join(resourcesRoot, iconFileName)
  : path.join(__dirname, "build", iconFileName);

app.setAppUserModelId("com.dscrawler.desktop");

// The workbench only reaches the bundled sidecars. Skip OS proxy discovery for it.
app.commandLine.appendSwitch("no-proxy-server");
if (process.platform === "win32") {
  // Consolidate Chromium helper processes on Windows where each 192 MB EXE spawn incurs synchronous inspection.
  app.commandLine.appendSwitch("in-process-gpu");
  app.commandLine.appendSwitch("enable-features", "NetworkServiceInProcess,NetworkServiceInProcess2");
  app.commandLine.appendSwitch("no-sandbox");
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "dscrawler",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let tray = null;
let closeBehavior = "minimize";
let quitRequested = false;
let quitInProgress = false;
let quitReady = false;
let shutdownPainted = false;
let shutdownUiShown = false;
let shutdownPaintedWaiters = [];
let windowShown = false;
let windowShownWaiters = [];
let readyToShow = false;
let splashPainted = false;
let onSplashPainted = () => {};
let uiReady = false;
let allowAgentStart = false;
let backendStarting = false;
let backendReady = false;
let backendPort = 0;
let backendProcess = null;
let backendRetryAfter = 0;
let backendFailures = 0;
let sidecarsClosing = false;
let agentProcess = null;
let agentActuatorPort = 0;
let agentFailures = 0;
let agentReadyLogged = false;
let readinessTimer = null;
let lastPythonEnv = null;
const sidecars = [];
let selectedDataDirectory = null;
let dataMigrationRunning = false;

try {
  if (fs.readFileSync(closeBehaviorPath, "utf8").trim() === "quit") closeBehavior = "quit";
} catch { /* An unset preference uses the default. */ }

let gpuAcceleration = true;
try {
  if (fs.readFileSync(gpuAccelerationPath, "utf8").trim() === "false") gpuAcceleration = false;
} catch { /* An unset preference defaults to enabled. */ }
if (!gpuAcceleration) {
  app.disableHardwareAcceleration();
}

let launchOnStartup = false;
try {
  if (fs.readFileSync(launchOnStartupPath, "utf8").trim() === "true") launchOnStartup = true;
} catch { /* An unset preference defaults to disabled. */ }

function recordBootBench(label) {
  const benchLog = process.env.DSCRAWLER_BOOT_BENCH_LOG;
  const benchT0 = process.env.DSCRAWLER_BOOT_T0;
  if (!benchLog || !benchT0) return;
  const t0 = Number(benchT0);
  if (!Number.isFinite(t0)) return;
  try {
    fs.appendFileSync(benchLog, `${label}=${Date.now() - t0}\n`, "utf8");
  } catch {
    /* ignore */
  }
}
recordBootBench("MAIN_START_MS");

function readSavedThemePreference() {
  try {
    const value = fs.readFileSync(themePreferencePath, "utf8").trim();
    if (value === "dark" || value === "light" || value === "system") return value;
  } catch {
    /* Unset preference falls back to system. */
  }
  return "system";
}

function readSavedLanguagePreference() {
  try {
    const value = fs.readFileSync(languagePreferencePath, "utf8").trim();
    if (value === "zh-CN" || value === "en-US" || value === "system") return value;
  } catch {
    /* Unset preference falls back to system. */
  }
  return "system";
}

function getSystemLanguageTag() {
  try {
    const preferred = app.getPreferredSystemLanguages?.();
    if (Array.isArray(preferred) && preferred[0]) return String(preferred[0]).trim();
  } catch {
    /* Fallback to app.getLocale(). */
  }
  try {
    return String(app.getLocale?.() || "").trim();
  } catch {
    return "";
  }
}

function resolveMainLocale(savedLang = readSavedLanguagePreference()) {
  if (savedLang === "zh-CN" || savedLang === "en-US") return savedLang;
  const tag = getSystemLanguageTag().toLowerCase();
  if (!tag || tag.startsWith("zh")) return "zh-CN";
  return "en-US";
}

const MAIN_I18N = {
  "zh-CN": {
    showMainWindow: "显示主界面",
    quit: "退出",
    dataDirUnavailable: "已配置的数据目录不可用。",
    backendUnavailable: "桌面服务暂不可用，请稍后重试。",
    otherDataDir: "运行中的桌面服务使用了其他数据目录。",
    stopBackendFailed: "无法安全关闭当前桌面服务。",
    stopAgentFailed: "无法安全关闭 DsCrawler Agent。",
    sidecarsTimeout: "后台服务未能及时关闭，数据目录保持原样。",
    invalidInstallerPath: "无效的安装包路径。",
    installerMustBeAbsolute: "安装包路径必须为绝对路径。",
    installerOutsideUpdates: "仅允许启动更新缓存目录中的安装包。",
    unsupportedInstallerFormat: "不支持的安装包文件格式。",
    installerMissing: "安装包文件不存在或已被移除。",
    preparingUpdate: "正在准备更新",
    preparingExit: "正在准备退出",
    updStopAgent: "正在准备更新 · 关闭 Agent 服务",
    stopAgent: "正在关闭 Agent 服务",
    updStopBackend: "正在准备更新 · 关闭桌面服务与浏览器进程",
    stopBackend: "正在关闭桌面服务与浏览器进程",
    updWaitBoth: "正在准备更新 · 等待桌面服务与 Agent 退出",
    waitBoth: "正在等待桌面服务与 Agent 退出",
    updWaitAgent: "正在准备更新 · 等待 Agent 服务退出",
    waitAgent: "正在等待 Agent 服务退出",
    updWaitChildren: "正在准备更新 · 等待子进程退出",
    waitChildren: "正在等待子进程退出",
    updCleanupChildren: "正在准备更新 · 清理后台子进程",
    cleanupChildren: "正在清理后台子进程",
    updLaunching: "正在准备更新 · 即将启动安装包",
    cleanupDone: "正在完成退出清理",
    exitingApp: "正在退出 DsCrawler Desktop",
    migratingWait: "正在迁移数据，请稍候。",
    bootingWait: "DsCrawler 后台服务正在启动中，请稍候重试。",
    invalidStartupParam: "无效的开机自启动参数。",
    startupUpdateFailed: "无法修改开机自启动设置。",
    cannotPickBrowserExe: "当前无法选择浏览器可执行文件。",
    pickBrowserExeTitle: "选择浏览器可执行文件",
    exeFilterName: "可执行文件",
    allFilesFilterName: "所有文件",
    cannotPickBrowserDir: "当前无法选择浏览器数据目录。",
    pickBrowserDirTitle: "选择浏览器数据目录",
    cannotOpenExternal: "无权打开外部链接。",
    invalidExternalUrl: "无效的下载链接。",
    httpsOnlyUrl: "仅允许打开 HTTPS 官方链接。",
    cannotPickDataDir: "当前无法选择数据目录。",
    pickDataDirTitle: "选择新的数据目录",
    reselectMigrationDir: "请重新选择迁移目录。",
    migrationDirChanged: "迁移目录已变化，请重新选择。",
    reconfirmMigrationDir: "请重新选择并确认迁移目录。",
    cannotLaunchUpdater: "当前无法启动更新安装包。",
    cannotRevealFile: "无权打开本地目录。",
  },
  "en-US": {
    showMainWindow: "Show Main Window",
    quit: "Quit",
    dataDirUnavailable: "The configured data directory is unavailable.",
    backendUnavailable: "Desktop service is temporarily unavailable. Please try again later.",
    otherDataDir: "The running desktop service is using another data directory.",
    stopBackendFailed: "Unable to safely stop the active desktop service.",
    stopAgentFailed: "Unable to safely stop DsCrawler Agent.",
    sidecarsTimeout: "Background services did not stop in time; the data directory remains unchanged.",
    invalidInstallerPath: "Invalid installer path.",
    installerMustBeAbsolute: "Installer path must be absolute.",
    installerOutsideUpdates: "Only installers inside the updates cache directory may be launched.",
    unsupportedInstallerFormat: "Unsupported installer file format.",
    installerMissing: "Installer file does not exist or has been removed.",
    preparingUpdate: "Preparing update",
    preparingExit: "Preparing to exit",
    updStopAgent: "Preparing update · Stopping Agent service",
    stopAgent: "Stopping Agent service",
    updStopBackend: "Preparing update · Stopping desktop service and browser processes",
    stopBackend: "Stopping desktop service and browser processes",
    updWaitBoth: "Preparing update · Waiting for desktop service and Agent to exit",
    waitBoth: "Waiting for desktop service and Agent to exit",
    updWaitAgent: "Preparing update · Waiting for Agent service to exit",
    waitAgent: "Waiting for Agent service to exit",
    updWaitChildren: "Preparing update · Waiting for child processes to exit",
    waitChildren: "Waiting for child processes to exit",
    updCleanupChildren: "Preparing update · Cleaning up background workers",
    cleanupChildren: "Cleaning up background workers",
    updLaunching: "Preparing update · Launching installer",
    cleanupDone: "Finalizing exit cleanup",
    exitingApp: "Exiting DsCrawler Desktop",
    migratingWait: "Migrating data, please wait.",
    bootingWait: "DsCrawler backend service is starting up, please try again shortly.",
    invalidStartupParam: "Invalid launch-on-startup parameter.",
    startupUpdateFailed: "Unable to update launch-on-startup setting.",
    cannotPickBrowserExe: "Cannot select a browser executable right now.",
    pickBrowserExeTitle: "Select Browser Executable",
    exeFilterName: "Executable Files",
    allFilesFilterName: "All Files",
    cannotPickBrowserDir: "Cannot select a browser profile directory right now.",
    pickBrowserDirTitle: "Select Browser Profile Directory",
    cannotOpenExternal: "Not permitted to open external links.",
    invalidExternalUrl: "Invalid download URL.",
    httpsOnlyUrl: "Only official HTTPS URLs are allowed.",
    cannotPickDataDir: "Cannot select a data directory right now.",
    pickDataDirTitle: "Select New Data Directory",
    reselectMigrationDir: "Please select the migration directory again.",
    migrationDirChanged: "Selected migration directory changed; please choose again.",
    reconfirmMigrationDir: "Please select and confirm the migration directory again.",
    cannotLaunchUpdater: "Cannot launch the update installer right now.",
    cannotRevealFile: "Not permitted to open local directories.",
  },
};

function mt(key) {
  const loc = resolveMainLocale();
  return MAIN_I18N[loc]?.[key] ?? MAIN_I18N["zh-CN"][key] ?? key;
}

let cachedTrayMenu = null;

function rebuildSystemTrayMenu() {
  if (!tray || tray.isDestroyed?.()) return;
  cachedTrayMenu = Menu.buildFromTemplate([
    { label: mt("showMainWindow"), click: showMainWindow },
    { label: mt("quit"), click: () => void requestQuit() },
  ]);
}

function resolveInitialDarkTheme(savedTheme = readSavedThemePreference()) {
  if (savedTheme === "dark") return true;
  if (savedTheme === "light") return false;
  return nativeTheme.shouldUseDarkColors;
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed() || (quitInProgress && !shutdownUiShown)) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function setupSystemTray() {
  if (process.platform !== "win32") return;
  try {
    tray = new Tray(windowIconPath);
    tray.setToolTip("DsCrawler Desktop");
    rebuildSystemTrayMenu();
    tray.on("right-click", () => {
      rebuildSystemTrayMenu();
      const menu = cachedTrayMenu;
      if (!menu) return;
      const cursor = screen.getCursorScreenPoint();
      const { workArea } = screen.getDisplayNearestPoint(cursor);
      // Leave room above the click for the two native menu rows.
      const menuHeight = 72;
      const gap = 4;
      const x = Math.min(cursor.x + gap, workArea.x + workArea.width - 1);
      const y = Math.max(workArea.y, Math.min(cursor.y, workArea.y + workArea.height) - menuHeight);
      // Electron 35 uses the registered menu for explicit Windows coordinates.
      tray.setContextMenu(menu);
      try {
        tray.popUpContextMenu(menu, { x, y });
      } finally {
        tray.setContextMenu(null);
      }
    });
    tray.on("double-click", showMainWindow);
  } catch (error) {
    console.error("Could not create the Windows tray icon:", error.message);
  }
}

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

function getBootstrapCachePath() {
  return path.join(app.getPath("userData"), "bootstrap-cache.json");
}

function readCachedBootstrapJson() {
  try {
    const cached = fs.readFileSync(getBootstrapCachePath(), "utf8");
    if (Array.isArray(JSON.parse(cached)?.rules)) return cached;
  } catch {
    /* ignore */
  }
  return JSON.stringify({ rules: [], tasks: [], runtimes: [], activeRuntime: null });
}

function writeCachedBootstrapJson(rawText) {
  const target = getBootstrapCachePath();
  const temporary = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporary, rawText, "utf8");
    fs.renameSync(temporary, target);
  } catch {
    /* ignore */
  }
}

function resolveBundledPythonBin() {
  if (process.platform === "win32") {
    return path.join(resourcesRoot, "python", "python.exe");
  }
  const unixCandidates = [
    path.join(resourcesRoot, "python", "bin", "python3"),
    path.join(resourcesRoot, "python", "bin", "python"),
  ];
  return unixCandidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

function isBundledPython(pythonBin) {
  const bundledRoot = path.resolve(resourcesRoot, "python");
  const resolved = path.resolve(pythonBin);
  return resolved === bundledRoot || resolved.startsWith(`${bundledRoot}${path.sep}`);
}

function resolvePythonBin() {
  if (app.isPackaged) {
    if (process.platform === "win32") {
      return path.join(resourcesRoot, "python", "python.exe");
    }
    const bundled = resolveBundledPythonBin();
    if (bundled) return bundled;
  }
  if (process.env.DSCRAWLER_PYTHON_PATH && fs.existsSync(process.env.DSCRAWLER_PYTHON_PATH)) {
    return process.env.DSCRAWLER_PYTHON_PATH;
  }
  const candidates = [
    path.join(resourcesRoot, "python", "python.exe"),
    path.join(resourcesRoot, "python", "bin", "python3"),
    path.join(resourcesRoot, "python", "bin", "python"),
    path.join(resourcesRoot, ".venv", "Scripts", "python.exe"),
    path.join(resourcesRoot, ".venv", "bin", "python"),
    path.join(repoRoot, ".venv", "Scripts", "python.exe"),
    path.join(repoRoot, ".venv", "bin", "python"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function buildBackendPythonPath(backendParent) {
  return [
    backendParent,
    path.join(resourcesRoot, "python_src"),
    path.join(repoRoot, "geefox-actuator", "src"),
    path.join(repoRoot, "geefox-agent", "src"),
    process.env.PYTHONPATH || "",
  ]
    .filter((entry) => entry && fs.existsSync(entry))
    .join(path.delimiter);
}

function buildCleanPythonEnv(pythonBin, extraEnv = {}) {
  const env = { ...process.env };
  delete env.PYTHONHOME;
  delete env.VIRTUAL_ENV;
  delete env.CHROME_CRASHPAD_PIPE_NAME;
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith("ELECTRON_")) {
      delete env[key];
    }
  }
  if (isBundledPython(pythonBin)) {
    env.PYTHONNOUSERSITE = "1";
  }
  return {
    ...env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    ...extraEnv,
  };
}

function resolveUnpackedBackendDir() {
  const unpacked = path.join(resourcesRoot, "app.asar.unpacked", "backend");
  if (fs.existsSync(unpacked)) return unpacked;
  const extraBackend = path.join(resourcesRoot, "backend");
  if (fs.existsSync(extraBackend)) return extraBackend;
  return path.join(__dirname, "backend");
}

function resolveDesktopDataDirectory() {
  const userData = app.getPath("userData");
  let location;
  try {
    location = fs.readFileSync(path.join(userData, "data-directory.txt"), "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return path.join(userData, "data");
  }
  if (!path.isAbsolute(location) || !fs.existsSync(path.join(location, "desktop.db"))) {
    throw new Error(mt("dataDirUnavailable"));
  }
  return location;
}

async function dataMigrationCommand(operation, target, source) {
  const python = resolvePythonBin();
  const backendDir = resolveUnpackedBackendDir();
  const backendParent = path.dirname(backendDir);
  const pyPath = buildBackendPythonPath(backendParent);
  const { stdout } = await execFileAsync(python, [
    "-X", "utf8", "-B", "-m", "backend.data_migration", operation, app.getPath("userData"), target,
    ...(source ? ["--source", source] : []),
  ], {
    cwd: backendParent,
    env: buildCleanPythonEnv(python, pyPath ? { PYTHONPATH: pyPath } : {}),
    windowsHide: true,
  });
  const result = JSON.parse(stdout);
  if (result.error) throw new Error(result.error);
  return result;
}

async function stopSidecarsForDataMigration(expectedSource) {
  if (!(await isDesktopBackendAlive())) throw new Error(mt("backendUnavailable"));
  const port = backendPort;
  const agentPort = readAgentPort();
  const bootstrap = await fetch(`${localOrigin(port)}/desktop/bootstrap`, {
    headers: desktopApiToken ? { "x-dscrawler-desktop-token": desktopApiToken } : undefined,
    signal: AbortSignal.timeout(4000),
  });
  if (!bootstrap.ok) throw new Error(mt("backendUnavailable"));
  const { dataDir } = await bootstrap.json();
  if (typeof dataDir !== "string" || fs.realpathSync(dataDir) !== fs.realpathSync(expectedSource)) {
    throw new Error(mt("otherDataDir"));
  }
  const backendPid = readBackendBootStage()?.pid;
  const response = await fetch(`${localOrigin(port)}/desktop/shutdown`, {
    method: "POST", headers: { "X-Dscrawler-Desktop-Shutdown": desktopShutdownToken, ...(desktopApiToken ? { "x-dscrawler-desktop-token": desktopApiToken } : {}) }, signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error(mt("stopBackendFailed"));

  const agent = await shutdownOwnedAgent(800).catch(() => null);
  if (agent && !agent.ok) throw new Error(mt("stopAgentFailed"));
  // An Agent still starting has not exposed a shutdown route yet.
  if (!agent && agentProcess) agentProcess.kill();
  const deadline = Date.now() + 18000;
  while (Date.now() < deadline) {
    const [backendOpen, agentOpen] = await Promise.all([isTcpPortOpen(port), isTcpPortOpen(agentPort)]);
    if (!backendOpen && !agentOpen && sidecars.length === 0 && !backendStarting && !agentProcess && !isProcessRunning(backendPid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 180));
  }
  throw new Error(mt("sidecarsTimeout"));
}

function isTcpPortOpen(port, host = "127.0.0.1", timeoutMs = 180) {
  if (!port) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

let backendCheckPromise = null;
let backendReadyLogged = false;
let backendProbeTimeouts = 0;
let verifiedBackendPid = 0;
let lastHealthError = "";
async function isDesktopBackendAlive() {
  const status = readBackendBootStage();
  if (status?.stage !== "listening" || !status.port || !status.pid) {
    backendReady = false;
    return false;
  }
  if (backendCheckPromise) return backendCheckPromise;
  const check = (async () => {
    try {
      const challenge = randomUUID().replaceAll("-", "");
      const proof = createHmac("sha256", desktopShutdownToken).update(`dscrawler-desktop:${challenge}`).digest("hex");
      const resp = await fetch(`${localOrigin(status.port)}/desktop/ready`, {
        headers: { "X-Dscrawler-Desktop-Challenge": challenge }, redirect: "error", signal: AbortSignal.timeout(900),
      });
      const info = resp.ok ? await resp.json() : null;
      backendProbeTimeouts = 0;
      const current = readBackendBootStage();
      backendReady = info?.service === "dscrawler-desktop" && info.proof === proof &&
        current?.stage === "listening" && current.pid === status.pid && current.port === status.port;
      if (backendReady) {
        verifiedBackendPid = status.pid;
        backendPort = status.port;
        lastHealthError = "";
        if (!backendReadyLogged) {
          backendReadyLogged = true;
          recordBootBench("BACKEND_READY_MS");
        }
        if (allowAgentStart) startAgentSidecarOnce();
      }
      return backendReady;
    } catch (error) {
      // Retry one missed deadline promptly while the same verified child is still running.
      // Callers requiring a fresh ownership check still receive false.
      if (error?.name !== "TimeoutError" || status.pid !== verifiedBackendPid ||
          !backendProcess || !workerIsRunning(backendProcess) ||
          backendPort !== status.port || ++backendProbeTimeouts >= 2) backendReady = false;
      const msg = error instanceof Error ? error.message : String(error);
      if (msg !== lastHealthError) {
        lastHealthError = msg;
        console.error("Desktop backend health check failed:", msg);
      }
      return false;
    }
  })();
  backendCheckPromise = check;
  check.finally(() => {
    if (backendCheckPromise === check) backendCheckPromise = null;
  });
  return check;
}

const BACKEND_BOOT_STAGES = new Set(["starting", "database", "browsers", "actuator", "listening", "failed"]);

function isProcessRunning(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

const sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

function workerIsRunning(proc) {
  return Boolean(proc.pid && proc.exitCode === null && proc.signalCode === null);
}

async function stopRemainingWorkers() {
  if (process.platform === "win32") {
    try {
      const python = lastPythonEnv?.pythonBin || resolvePythonBin();
      const script = path.join(resolveUnpackedBackendDir(), "windows_sidecars.py");
      await execFileAsync(python, ["-X", "utf8", "-B", script], {
        env: { ...process.env, DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN: desktopShutdownToken },
        windowsHide: true, timeout: 8000,
      });
    } catch (error) {
      console.error("Windows sidecar cleanup:", error.message);
    }
  }
  const remaining = sidecars.filter(workerIsRunning);
  await Promise.allSettled(remaining.map(async (proc) => {
    if (process.platform === "win32") {
      const taskkill = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      await execFileAsync(taskkill, ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true, timeout: 4500 }).catch(() => {});
    }
    if (workerIsRunning(proc)) proc.kill();
  }));
  const deadline = Date.now() + 1500;
  while (remaining.some(workerIsRunning) && Date.now() < deadline) await sleep(80);
  if (process.platform !== "win32") {
    for (const proc of remaining) {
      if (workerIsRunning(proc)) {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
  }
}

function flushShutdownPaintedWaiters() {
  const waiters = shutdownPaintedWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function waitForShutdownOverlayPainted(timeoutMs = 300) {
  if (shutdownPainted || !mainWindow || mainWindow.isDestroyed()) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    shutdownPaintedWaiters.push(done);
  });
}

function revealWindowForShutdown() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return { visible: false, wasHidden: false };
  }
  const wasHidden = !mainWindow.isVisible() || mainWindow.isMinimized();
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.moveTop?.();
  mainWindow.focus();
  return { visible: true, wasHidden };
}

function emitShutdownProgress(pct, label) {
  if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.webContents || mainWindow.webContents.isDestroyed()) {
    return;
  }
  mainWindow.webContents.send("dscrawler:shutdown-progress", { pct, label });
}

function getDesktopUpdateRuntime() {
  const platform = process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  let installKind = "nsis";
  let targetKey = `${platform}-${arch}`;
  if (platform === "win32") {
    installKind = "nsis";
    targetKey = `win32-${arch}`;
  } else if (platform === "darwin") {
    installKind = "dmg";
    targetKey = `darwin-${arch}`;
  } else if (platform === "linux") {
    installKind = process.env.APPIMAGE ? "appimage" : "deb";
    targetKey = `linux-${arch}-${installKind}`;
  }
  const macosTranslocated = platform === "darwin" && process.execPath.includes("AppTranslocation");
  return {
    version: app.getVersion(),
    platform,
    arch,
    targetKey,
    installKind,
    macosTranslocated,
    isPackaged: app.isPackaged,
  };
}

function validateUpdateInstallerPath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    throw new Error(mt("invalidInstallerPath"));
  }
  const resolved = path.resolve(rawPath);
  if (!path.isAbsolute(resolved)) {
    throw new Error(mt("installerMustBeAbsolute"));
  }
  const updatesDirName = path.basename(path.dirname(path.dirname(resolved))).toLowerCase();
  if (updatesDirName !== "updates") {
    throw new Error(mt("installerOutsideUpdates"));
  }
  const ext = path.extname(resolved).toLowerCase();
  if (![".exe", ".dmg", ".appimage", ".deb"].includes(ext)) {
    throw new Error(mt("unsupportedInstallerFormat"));
  }
  if (!fs.statSync(resolved).isFile()) {
    throw new Error(mt("installerMissing"));
  }
  return resolved;
}

async function launchDownloadedInstaller(installerPath, installKind) {
  const kind = installKind || getDesktopUpdateRuntime().installKind;
  if (process.platform === "win32" || kind === "nsis") {
    const child = spawn(installerPath, [], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return;
  }
  if (process.platform === "darwin" || kind === "dmg") {
    await shell.openPath(installerPath);
    return;
  }
  if (process.platform === "linux" && kind === "appimage") {
    fs.chmodSync(installerPath, 0o755);
    const currentAppImage = process.env.APPIMAGE;
    if (currentAppImage && path.isAbsolute(currentAppImage)) {
      const helperScript = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; cp -f "$2" "$3" && chmod +x "$3" && nohup "$3" >/dev/null 2>&1 &';
      const child = spawn("/bin/sh", ["-c", helperScript, "dscrawler-updater", String(process.pid), installerPath, currentAppImage], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } else {
      shell.showItemInFolder(installerPath);
    }
    return;
  }
  shell.showItemInFolder(installerPath);
}

async function requestQuit(options = {}) {
  const isUpdateMode = options?.mode === "update" && typeof options?.installerPath === "string";
  const installerPath = isUpdateMode ? options.installerPath : null;
  const installKind = isUpdateMode ? options.installKind : null;
  if (quitInProgress) {
    if (shutdownUiShown) revealWindowForShutdown();
    return;
  }
  quitRequested = true;
  if (dataMigrationRunning) return;
  quitInProgress = true;
  sidecarsClosing = true;
  shutdownPainted = false;
  const showShutdownUi = uiReady;
  shutdownUiShown = showShutdownUi;
  if (readinessTimer) clearTimeout(readinessTimer);
  readinessTimer = null;

  if (!showShutdownUi) {
    mainWindow?.hide();
  } else {
    const { visible, wasHidden } = revealWindowForShutdown();
    emitShutdownProgress(16, mt(isUpdateMode ? "preparingUpdate" : "preparingExit"));
    if (visible) {
      await waitForShutdownOverlayPainted(300);
      if (wasHidden) await sleep(100);
    }
  }

  const emitStage = (pct, label) => {
    if (showShutdownUi) emitShutdownProgress(pct, label);
  };

  try {
    const hasAgent = Boolean((agentProcess && workerIsRunning(agentProcess)) || readAgentPort() > 0);
    if (hasAgent) emitStage(28, mt(isUpdateMode ? "updStopAgent" : "stopAgent"));
    emitStage(hasAgent ? 44 : 32, mt(isUpdateMode ? "updStopBackend" : "stopBackend"));

    await Promise.allSettled([
      isDesktopBackendAlive().then((alive) => alive
        ? fetch(`${localOrigin(backendPort)}/desktop/shutdown`, {
            method: "POST", headers: { "X-Dscrawler-Desktop-Shutdown": desktopShutdownToken, ...(desktopApiToken ? { "x-dscrawler-desktop-token": desktopApiToken } : {}) },
            redirect: "error", signal: AbortSignal.timeout(1000),
          }) : null),
      shutdownOwnedAgent(800),
    ]);

    const deadline = Date.now() + 4500;
    let lastStage = "";
    while (sidecars.some(workerIsRunning) && Date.now() < deadline) {
      const backendRunning = Boolean(backendProcess && workerIsRunning(backendProcess));
      const agentRunning = Boolean(agentProcess && workerIsRunning(agentProcess));
      const stage = backendRunning && agentRunning
        ? "both"
        : backendRunning
          ? "backend"
          : agentRunning
            ? "agent"
            : "other";
      if (stage !== lastStage) {
        lastStage = stage;
        if (stage === "both") emitStage(58, mt(isUpdateMode ? "updWaitBoth" : "waitBoth"));
        else if (stage === "backend") emitStage(65, mt(isUpdateMode ? "updStopBackend" : "stopBackend"));
        else if (stage === "agent") emitStage(65, mt(isUpdateMode ? "updWaitAgent" : "waitAgent"));
        else emitStage(70, mt(isUpdateMode ? "updWaitChildren" : "waitChildren"));
      }
      await sleep(120);
    }
    if (sidecars.length || lastPythonEnv) {
      emitStage(82, mt(isUpdateMode ? "updCleanupChildren" : "cleanupChildren"));
      await stopRemainingWorkers();
    }
  } finally {
    emitStage(96, mt(isUpdateMode ? "updLaunching" : "cleanupDone"));
    tray?.destroy();
    tray = null;
    if (isUpdateMode && installerPath) {
      try {
        await launchDownloadedInstaller(installerPath, installKind);
      } catch (err) {
        console.error("[updater] Failed to launch installer:", err);
      }
    }
    emitStage(100, mt(isUpdateMode ? "preparingUpdate" : "exitingApp"));
    if (showShutdownUi && mainWindow && !mainWindow.isDestroyed()) await sleep(90);
    flushShutdownPaintedWaiters();
    quitReady = true;
    app.quit();
  }
}

function readBootStatus(filename) {
  try {
    const [stage, pidText, portText] = fs.readFileSync(filename, "utf8").trim().split("|");
    const pid = Number(pidText);
    if (!BACKEND_BOOT_STAGES.has(stage)) return null;
    return { stage, pid, port: preferredPort(portText, 0) };
  } catch {
    return null;
  }
}

function readBackendBootStage() {
  const state = readBootStatus(bootStatusPath);
  return state?.pid && !isProcessRunning(state.pid) ? { ...state, stage: "failed" } : state;
}

function readAgentPort() {
  const state = readBootStatus(agentStatusPath);
  if (state?.stage !== "listening" || !state.pid || !agentProcess || !workerIsRunning(agentProcess)) return 0;
  // On Windows a venv launcher stays alive while its child interpreter owns the port.
  // This is a candidate only; verifyAgentPort authenticates it before any request.
  if (state.pid !== agentProcess.pid && (process.platform !== "win32" || !isProcessRunning(state.pid))) return 0;
  return state.port;
}

function readAgentBootStage() {
  if (readAgentPort() > 0) {
    agentFailures = 0;
    return "listening";
  }
  if (agentProcess && workerIsRunning(agentProcess)) return "starting";
  if (agentFailures >= 2) return "failed";
  return "waiting";
}

async function verifyAgentPort(signal) {
  const worker = agentProcess;
  const port = readAgentPort();
  if (!port) return 0;
  const challenge = randomUUID().replaceAll("-", "");
  const proof = createHmac("sha256", agentShutdownToken).update(`dscrawler-desktop-agent:${challenge}`).digest("hex");
  const health = await fetch(`${localOrigin(port)}/__desktop__/health`, {
    headers: { "X-Dscrawler-Agent-Challenge": challenge }, redirect: "error", signal,
  });
  return health.ok && (await health.json()).proof === proof && worker === agentProcess && readAgentPort() === port ? port : 0;
}

async function shutdownOwnedAgent(timeoutMs) {
  const port = await verifyAgentPort(AbortSignal.timeout(timeoutMs));
  if (!port) return null;
  return fetch(`${localOrigin(port)}/__desktop__/shutdown`, {
    method: "POST", headers: { "X-Dscrawler-Agent-Shutdown": agentShutdownToken },
    redirect: "error", signal: AbortSignal.timeout(timeoutMs),
  });
}

function writeBackendBootStage(stage, pid = 0) {
  try {
    fs.writeFileSync(bootStatusPath, `${stage}|${pid}`, "utf8");
  } catch {
    // Startup can still proceed and use the backend health check.
  }
}

function startAgentSidecarOnce() {
  if (agentProcess || !backendReady || !lastPythonEnv || sidecarsClosing) return;
  const { pythonBin, userDataDir, baseEnv } = lastPythonEnv;
  try {
    agentReadyLogged = false;
    fs.rmSync(agentStatusPath, { force: true });
    const agentLogFd = openSidecarLogFd("agent.log");
    const agentProc = spawn(
      pythonBin,
      ["-X", "utf8", "-B", "-m", "backend.agent_server", "--port", String(agentPreferredPort), "--actuator-url", localOrigin(backendPort)],
      {
        cwd: userDataDir,
        env: { ...baseEnv, DSCRAWLER_DESKTOP_AGENT_SHUTDOWN_TOKEN: agentShutdownToken, DSCRAWLER_AGENT_BOOT_STATUS: agentStatusPath,
          DSCRAWLER_DESKTOP_API_TOKEN: desktopApiToken,
          DSCRAWLER_DESKTOP_OWNER_PID: String(process.pid) },
        stdio: agentLogFd !== null ? ["ignore", agentLogFd, agentLogFd] : "ignore",
        windowsHide: true,
      },
    );
    if (agentLogFd !== null) {
      try {
        fs.closeSync(agentLogFd);
      } catch {
        /* ignore */
      }
    }
    agentProcess = agentProc;
    agentActuatorPort = backendPort;
    const onAgentExit = () => {
      if (agentProcess !== agentProc) return;
      agentProcess = null;
      agentActuatorPort = 0;
      agentReadyLogged = false;
      const index = sidecars.indexOf(agentProc);
      if (index >= 0) sidecars.splice(index, 1);
      if (!sidecarsClosing) {
        agentFailures += 1;
        if (readAgentPort() === 0) scheduleReadinessPoll(600);
      }
    };
    agentProc.once("error", onAgentExit);
    agentProc.once("exit", onAgentExit);
    sidecars.push(agentProc);
  } catch { /* The readiness poll will retry Agent startup. */ }
}

function scheduleReadinessPoll(delayMs = 200) {
  if (sidecarsClosing) return;
  if (readinessTimer) clearTimeout(readinessTimer);
  readinessTimer = setTimeout(async () => {
    const alive = await isDesktopBackendAlive();
    if (sidecarsClosing) return;
    if (!alive && !backendProcess && !backendStarting && Date.now() >= backendRetryAfter) {
      await startBackendSidecars();
    }
    if (alive) {
      backendFailures = 0;
      if (agentProcess && agentActuatorPort !== backendPort) agentProcess.kill();
      if (allowAgentStart) startAgentSidecarOnce();
    }
    scheduleReadinessPoll(alive ? 5000 : 600);
  }, delayMs);
}

function openSidecarLogFd(filename) {
  try {
    const dir = app.getPath("userData");
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, filename);
    const fd = fs.openSync(logPath, "a");
    fs.writeSync(fd, `\n--- [${new Date().toISOString()}] starting ${filename} ---\n`);
    return fd;
  } catch {
    return null;
  }
}

async function startBackendSidecars() {
  if (backendStarting || backendProcess || sidecarsClosing || Date.now() < backendRetryAfter) return;
  backendStarting = true;
  try {
    await startBackendSidecar();
  } catch {
    markBackendFailed();
  } finally {
    backendStarting = false;
    scheduleReadinessPoll(200);
  }
}

function markBackendFailed() {
  backendReady = false;
  backendReadyLogged = false;
  backendRetryAfter = Date.now() + 800 * 2 ** Math.min(backendFailures++, 4);
  writeBackendBootStage("failed");
}

async function startBackendSidecar() {
  const pythonBin = resolvePythonBin();
  const backendDir = resolveUnpackedBackendDir();
  const backendParent = path.dirname(backendDir);
  const pyPath = buildBackendPythonPath(backendParent);

  const userDataDir = resolveDesktopDataDirectory();
  fs.mkdirSync(userDataDir, { recursive: true });
  const serverScript = path.join(backendDir, "server.py");
  const baseEnv = buildCleanPythonEnv(pythonBin, pyPath ? { PYTHONPATH: pyPath } : {});
  lastPythonEnv = { pythonBin, userDataDir, baseEnv };

  if (await isDesktopBackendAlive() || sidecarsClosing) return;

  writeBackendBootStage("starting");
  const backendLogFd = openSidecarLogFd("backend.log");
  const backendProc = spawn(
    pythonBin,
    ["-X", "utf8", "-B", serverScript, "--port", String(backendPreferredPort), "--data-dir", userDataDir],
    {
      cwd: backendParent,
      env: { ...baseEnv, DSCRAWLER_BACKEND_BOOT_STATUS: bootStatusPath, DSCRAWLER_DESKTOP_SHUTDOWN_TOKEN: desktopShutdownToken,
        DSCRAWLER_DESKTOP_API_TOKEN: desktopApiToken,
        DSCRAWLER_DESKTOP_OWNER_PID: String(process.pid) },
      stdio: backendLogFd !== null ? ["ignore", backendLogFd, backendLogFd] : "ignore",
      windowsHide: true,
    },
  );
  if (backendLogFd !== null) {
    try {
      fs.closeSync(backendLogFd);
    } catch {
      /* ignore */
    }
  }
  backendProcess = backendProc;
  const onBackendExit = () => {
    if (backendProcess !== backendProc) return;
    backendProcess = null;
    const index = sidecars.indexOf(backendProc);
    if (index >= 0) sidecars.splice(index, 1);
    if (!sidecarsClosing) {
      markBackendFailed();
      scheduleReadinessPoll(backendRetryAfter - Date.now());
    }
  };
  backendProc.once("error", onBackendExit);
  backendProc.once("exit", onBackendExit);
  sidecars.push(backendProc);
}

const SAFE_REQUEST_HEADERS = new Set([
  "accept",
  "accept-language",
  "authorization",
  "cache-control",
  "content-type",
  "last-event-id",
  "pragma",
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

function buildForwardHeaders(reqHeaders) {
  const out = {};
  reqHeaders.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (SAFE_REQUEST_HEADERS.has(lower) || lower.startsWith("x-")) {
      out[key] = value;
    }
  });
  if (desktopApiToken) out["x-dscrawler-desktop-token"] = desktopApiToken;
  return out;
}

function buildCleanResponseHeaders(respHeaders) {
  const out = new Headers();
  respHeaders.forEach((value, key) => {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      out.append(key, value);
    }
  });
  return out;
}

let warmProtocolAssets = () => {};

function registerGeefoxProtocol() {
  const distDir = path.join(__dirname, "dist-web");

  // Synchronously preload index.html and the tiny boot entry script for instant first paint;
  // warm remaining heavy chunks asynchronously after the splash window is visible.
  const ramAssets = new Map();
  let warmed = false;
  try {
    const indexPath = path.join(distDir, "index.html");
    if (fs.existsSync(indexPath)) {
      const indexBuf = fs.readFileSync(indexPath);
      ramAssets.set("index.html", {
        bytes: new Uint8Array(indexBuf),
        contentType: MIME_TYPES[".html"],
      });
      const entryRel = indexBuf.toString("utf8").match(/<script[^>]*\ssrc=["']\.?\/?(assets\/[^"']+\.js)["']/i)?.[1];
      if (entryRel) {
        const entryPath = path.join(distDir, entryRel);
        if (fs.existsSync(entryPath)) {
          ramAssets.set(entryRel, {
            bytes: new Uint8Array(fs.readFileSync(entryPath)),
            contentType: MIME_TYPES[".js"],
          });
        }
      }
    }
  } catch {
    /* ignore */
  }

  warmProtocolAssets = () => {
    if (warmed) return;
    warmed = true;
    const warmDir = async (relPrefix) => {
      const absDir = relPrefix ? path.join(distDir, relPrefix) : distDir;
      let entries;
      try {
        entries = await fs.promises.readdir(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      await Promise.all(entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const key = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (ramAssets.has(key)) return;
        try {
          const buf = await fs.promises.readFile(path.join(absDir, entry.name));
          const ext = path.extname(entry.name).toLowerCase();
          ramAssets.set(key, {
            bytes: new Uint8Array(buf),
            contentType: MIME_TYPES[ext] || "application/octet-stream",
          });
        } catch {
          /* ignore */
        }
      }));
    };
    void Promise.all([warmDir(""), warmDir("assets")]);
  };

  protocol.handle("dscrawler", async (request) => {
    const u = new URL(request.url);
    if (u.hostname !== "app") return new Response("Not found", { status: 404 });
    const reqPath = u.pathname || "/";
    if (reqPath === "/__win__/theme" && request.method === "POST") {
      const theme = u.searchParams.get("value");
      if (theme !== "dark" && theme !== "light" && theme !== "system") return new Response(null, { status: 400 });
      try {
        fs.writeFileSync(themePreferencePath, theme, "utf8");
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (reqPath === "/__win__/language" && request.method === "POST") {
      const lang = u.searchParams.get("value");
      if (lang !== "zh-CN" && lang !== "en-US" && lang !== "system") return new Response(null, { status: 400 });
      try {
        fs.writeFileSync(languagePreferencePath, lang, "utf8");
        rebuildSystemTrayMenu();
        return new Response(null, { status: 204 });
      } catch {
        return new Response(null, { status: 503 });
      }
    }

    if (reqPath === "/__boot__/start-backend") {
      void startBackendSidecars();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    if (reqPath === "/__boot__/splash-painted" && request.method === "POST") {
      onSplashPainted();
      return Response.json({ ok: true });
    }

    if (reqPath === "/__boot__/wait-shown") {
      if (!windowShown) {
        await Promise.race([
          new Promise((resolve) => windowShownWaiters.push(resolve)),
          sleep(5000),
        ]);
      }
      return Response.json({ shown: windowShown }, { headers: { "Cache-Control": "no-store" } });
    }

    if (reqPath === "/__boot__/backend-status") {
      if (!backendReady && readBackendBootStage()?.stage === "listening") {
        await Promise.race([isDesktopBackendAlive(), sleep(200)]);
      }
      const stage = backendReady ? "ready" : (readBackendBootStage()?.stage ?? "waiting");
      const agentStage = readAgentBootStage();
      return Response.json({ stage, backendReady, agentStage }, { headers: { "Cache-Control": "no-store" } });
    }

    if (reqPath === "/__boot__/ui-ready" && request.method === "POST") {
      if (!uiReady) {
        uiReady = true;
        allowAgentStart = true;
        recordBootBench("UI_READY_MS");
        if (backendReady) startAgentSidecarOnce();
      }
      return Response.json({ ok: true });
    }

    if (reqPath.startsWith("/api/") || reqPath.startsWith("/desktop/") || reqPath.startsWith("/artifacts/")) {
      if (dataMigrationRunning) {
        return Response.json({ detail: mt("migratingWait") }, { status: 503 });
      }
      if (reqPath === "/api/agent/health" && request.method === "GET") {
        try {
          const signal = AbortSignal.timeout(2500);
          const port = await verifyAgentPort(signal);
          if (port) {
            const resp = await fetch(`${localOrigin(port)}/health`, {
              headers: desktopApiToken ? { "x-dscrawler-desktop-token": desktopApiToken } : undefined,
              redirect: "error", signal,
            });
            const data = await resp.json();
            if (resp.ok && data.service === "dscrawler-agent" && !agentReadyLogged) {
              agentReadyLogged = true;
              recordBootBench("AGENT_READY_MS");
            }
            return Response.json(data, { status: resp.status });
          }
        } catch { /* The Agent check is independent of the desktop backend. */ }
        return Response.json({ status: "offline" }, { status: 503 });
      }
      const isBootstrapGet = reqPath.endsWith("/desktop/bootstrap") && request.method === "GET";
      const isHealthGet = reqPath === "/api/actuator/health" && request.method === "GET";

      // Fast <1ms short-circuit while Python sidecar is still cold-starting (avoids Windows loopback ECONNREFUSED stalls)
      if (!backendReady) {
        if (isBootstrapGet) {
          return new Response(readCachedBootstrapJson(), {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "X-Dscrawler-Source": "cache",
            },
          });
        }
        if (isHealthGet) {
          return new Response(JSON.stringify({ status: "booting" }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
        // For interactive user actions, double-check once in case backend just finished starting
        const aliveNow = await isDesktopBackendAlive();
        if (!aliveNow) {
          return new Response(JSON.stringify({ status: "booting", detail: mt("bootingWait") }), {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          });
        }
      }

      try {
        const target = `${localOrigin(backendPort)}${reqPath}${u.search || ""}`;
        const init = {
          method: request.method,
          headers: buildForwardHeaders(request.headers),
        };
        if (isHealthGet) {
          init.signal = AbortSignal.timeout(2500);
        } else if (isBootstrapGet) {
          init.signal = AbortSignal.timeout(3000);
        } else if (request.signal) {
          init.signal = request.signal;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          const buf = await request.arrayBuffer();
          if (buf.byteLength > 0) {
            init.body = Buffer.from(buf);
          }
        }
        const resp = await fetch(target, init);
        if (resp.ok && isBootstrapGet) {
          const text = await resp.text();
          writeCachedBootstrapJson(text);
          return new Response(text, {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "X-Dscrawler-Source": "live",
            },
          });
        }
        const outHeaders = buildCleanResponseHeaders(resp.headers);
        if ((resp.headers.get("content-type") || "").toLowerCase().includes("text/event-stream")) {
          outHeaders.set("Cache-Control", "no-cache, no-transform");
          outHeaders.set("X-Content-Type-Options", "nosniff");
        }
        return new Response(resp.body, {
          status: resp.status,
          statusText: resp.statusText,
          headers: outHeaders,
        });
      } catch (err) {
        if (isBootstrapGet) {
          return new Response(readCachedBootstrapJson(), {
            status: 200,
            headers: {
              "Content-Type": "application/json; charset=utf-8",
              "X-Dscrawler-Source": "cache",
            },
          });
        }
        return new Response(
          JSON.stringify({ status: "unavailable", detail: err instanceof Error ? err.message : "Backend request failed" }),
          {
            status: 503,
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
        );
      }
    }

    const relPath = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
    const cachedRam = ramAssets.get(relPath);
    if (cachedRam) {
      return new Response(cachedRam.bytes, {
        status: 200,
        headers: {
          "Content-Type": cachedRam.contentType,
          "Content-Length": String(cachedRam.bytes.byteLength),
          "Cache-Control": "no-cache",
        },
      });
    }

    const filePath = path.resolve(distDir, relPath);
    const relative = path.relative(distDir, filePath);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return new Response("Not found", { status: 404 });
    }
    try {
      const info = await fs.promises.stat(filePath);
      if (!info.isFile()) return new Response("Not found", { status: 404 });
      const ext = path.extname(filePath).toLowerCase();
      const data = await fs.promises.readFile(filePath);
      const bytes = new Uint8Array(data);
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      ramAssets.set(relPath, { bytes, contentType });
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": contentType,
          "Content-Length": String(bytes.byteLength),
          "Cache-Control": "no-cache",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

function readTemplateOAuthConfig() {
  const clientId = process.env.DSCRAWLER_GITHUB_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.DSCRAWLER_GITHUB_OAUTH_CLIENT_SECRET?.trim();
  if (clientId && clientSecret) return { clientId, clientSecret };
  if (app.isPackaged) {
    try {
      const config = JSON.parse(fs.readFileSync(path.join(process.resourcesPath, "github-oauth.json"), "utf8"));
      if (typeof config.clientId === "string" && config.clientId && typeof config.clientSecret === "string" && config.clientSecret) return config;
    } catch {
      // Installers built without OAuth configuration can still be used locally.
    }
  } else {
    try {
      const local = parseEnv(fs.readFileSync(path.join(__dirname, ".env.github-oauth.local"), "utf8"));
      const localId = local.DSCRAWLER_GITHUB_OAUTH_CLIENT_ID?.trim();
      const localSecret = local.DSCRAWLER_GITHUB_OAUTH_CLIENT_SECRET?.trim();
      if (localId && localSecret) return { clientId: localId, clientSecret: localSecret };
    } catch {
      // Local development can use the process environment instead.
    }
  }
  return null;
}

function setupTemplateSharing(sourceStore) {
  const sessionPath = path.join(app.getPath("userData"), "github-template-session");
  const canEncrypt = () => safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text");
  const iconPath = app.isPackaged ? path.join(process.resourcesPath, "icon.png") : path.join(__dirname, "build", "icon.png");
  let logo;
  try {
    logo = "data:image/png;base64," + fs.readFileSync(iconPath, "base64");
  } catch {
    // The callback page can display the GeeFox name if the icon is unavailable.
  }
  return createTemplateSharing({
    config: readTemplateOAuthConfig(),
    historyStore: createTemplateHistory(path.join(app.getPath("userData"), "template-shares.json")),
    sourceStore,
    appVersion: app.getVersion(),
    logo,
    fetch: (url, options) => electronNet.fetch(url, { ...options, credentials: "omit" }),
    fetchDirect: globalThis.fetch,
    openExternal: (url) => shell.openExternal(url),
    async readSession() {
      if (!canEncrypt()) return null;
      const encrypted = await fs.promises.readFile(sessionPath);
      return JSON.parse(safeStorage.decryptString(encrypted));
    },
    async writeSession(session) {
      if (!session) {
        await fs.promises.rm(sessionPath, { force: true });
        return;
      }
      if (!canEncrypt()) return;
      const temporaryPath = sessionPath + ".tmp";
      await fs.promises.writeFile(temporaryPath, safeStorage.encryptString(JSON.stringify(session)), { mode: 0o600 });
      await fs.promises.rename(temporaryPath, sessionPath);
    },
  });
}

function setupWindowIpc() {
  ipcMain.on("dscrawler:window-minimize", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.minimize();
  });
  ipcMain.on("dscrawler:window-toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("dscrawler:window-close", (event) => {
    BrowserWindow.fromWebContents(event.sender)?.close();
  });
  const isDesktopMainFrame = (event) => {
    if (event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) return false;
    const url = new URL(event.senderFrame.url);
    return isDev ? url.origin === new URL(UI_DEV_URL).origin : url.protocol === "dscrawler:" && url.hostname === "app";
  };
  const templateSourceStore = createTemplateSourceStore(path.join(app.getPath("userData"), "template-communities.json"));
  const templateSharing = setupTemplateSharing(templateSourceStore);
  for (const action of ["status", "history", "refreshHistory", "updateTargets", "loadUpdate", "repoCapabilities", "authorize", "cancelAuthorization", "disconnect", "prepare", "submit", "discard"]) {
    ipcMain.handle(`dscrawler:template-share-${action}`, async (event, ...args) => {
      if (!isDesktopMainFrame(event)) return { error: "not_available" };
      try {
        return await templateSharing[action](...args);
      } catch (error) {
        return { error: shareErrorCode(error), ...shareErrorContext(error) };
      }
    });
  }
  ipcMain.handle("dscrawler:template-sources-list", async (event) => {
    if (!isDesktopMainFrame(event)) return { error: "not_available" };
    try { return await templateSourceStore.list(); } catch (error) { return { error: shareErrorCode(error) }; }
  });
  ipcMain.handle("dscrawler:template-sources-set-active", async (event, sourceId) => {
    if (!isDesktopMainFrame(event)) return { error: "not_available" };
    try { return await templateSourceStore.setActive(sourceId); } catch (error) { return { error: shareErrorCode(error) }; }
  });
  ipcMain.handle("dscrawler:template-sources-save", async (event, input) => {
    if (!isDesktopMainFrame(event)) return { error: "not_available" };
    try { return await templateSourceStore.save(input); } catch (error) { return { error: shareErrorCode(error) }; }
  });
  ipcMain.handle("dscrawler:template-sources-remove", async (event, sourceId) => {
    if (!isDesktopMainFrame(event)) return { error: "not_available" };
    try { return await templateSourceStore.remove(sourceId); } catch (error) { return { error: shareErrorCode(error) }; }
  });
  ipcMain.handle("dscrawler:template-sources-inspect", async (event, repoInput, branch) => {
    if (!isDesktopMainFrame(event)) return { error: "not_available" };
    try {
      const token = await templateSharing.currentAccessToken?.().catch(() => null);
      return await inspectCommunityRepository({
        fetch: (url, options) => electronNet.fetch(url, { ...options, credentials: "omit" }),
        fetchDirect: globalThis.fetch,
        repoInput,
        branch,
        token,
      });
    } catch (error) {
      return { error: shareErrorCode(error), ...shareErrorContext(error) };
    }
  });
  templateSharing.resumePending();
  app.once("will-quit", () => templateSharing.dispose());
  ipcMain.handle("dscrawler:template-community-index", async (event, sourceId) => {
    if (!isDesktopMainFrame(event)) return null;
    try {
      const source = await templateSourceStore.get(sourceId);
      const { pagesIndex } = sourceUrls(source);
      const response = await electronNet.fetch(pagesIndex, {
        credentials: "omit", redirect: "error", cache: "no-cache", signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) return null;
      return await response.text();
    } catch {
      return null;
    }
  });
  ipcMain.handle("dscrawler:template-community-download", async (event, id, digest, sourceId) => {
    if (!isDesktopMainFrame(event) || typeof id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,95}$/i.test(id) ||
        typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) return null;
    try {
      const source = await templateSourceStore.get(sourceId);
      if (!source.isOfficial) return null;
      const tag = `community-${id}--${digest}`;
      const response = await electronNet.fetch(
        `https://github.com/${source.owner}/${source.repo}/releases/download/${tag}/workflow.gflow.json`,
        { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(10_000) },
      );
      const maxSize = 2 * 1024 * 1024;
      if (!response.ok || Number(response.headers.get("content-length")) > maxSize) return null;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > maxSize || createHash("sha256").update(bytes).digest("hex") !== digest) return null;
      return bytes.toString("utf8");
    } catch {
      return null;
    }
  });
  ipcMain.on("dscrawler:backend-port", (event) => {
    event.returnValue = isDesktopMainFrame(event) && backendReady ? backendPort : 0;
  });
  ipcMain.on("dscrawler:backend-token", (event) => {
    event.returnValue = isDesktopMainFrame(event) ? desktopApiToken : "";
  });
  ipcMain.handle("dscrawler:confirm-dialog", async (event, payload) => {
    if (!isDesktopMainFrame(event) || !mainWindow || mainWindow.isDestroyed()) return false;
    const clean = (value, limit) => (typeof value === "string" ? value.trim().slice(0, limit) : "");
    const title = clean(payload?.title, 120);
    const message = clean(payload?.message, 500);
    const confirmLabel = clean(payload?.confirmLabel, 40) || mt("confirm");
    const cancelLabel = clean(payload?.cancelLabel, 40) || mt("cancel");
    const result = dialog.showMessageBoxSync(mainWindow, {
      type: "warning",
      buttons: [cancelLabel, confirmLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      title: title || "DsCrawler",
      message: message || title || "DsCrawler",
    });
    return result === 1;
  });
  ipcMain.on("dscrawler:system-locale", (event) => {
    event.returnValue = isDesktopMainFrame(event) ? getSystemLanguageTag() : "";
  });
  ipcMain.on("dscrawler:language", (event, lang) => {
    if (!isDesktopMainFrame(event) || (lang !== "zh-CN" && lang !== "en-US" && lang !== "system")) return;
    try {
      fs.writeFileSync(languagePreferencePath, lang, "utf8");
    } catch (error) {
      console.error("Could not persist the UI language:", error.message);
    }
    rebuildSystemTrayMenu();
  });
  ipcMain.on("dscrawler:splash-painted", (event) => {
    if (!isDesktopMainFrame(event)) return;
    onSplashPainted();
  });
  ipcMain.on("dscrawler:shutdown-painted", (event) => {
    if (!isDesktopMainFrame(event)) return;
    shutdownPainted = true;
    flushShutdownPaintedWaiters();
  });
  ipcMain.on("dscrawler:close-behavior", (event, behavior) => {
    if (!isDesktopMainFrame(event) || (behavior !== "minimize" && behavior !== "quit")) return;
    if (closeBehavior === behavior) return;
    closeBehavior = behavior;
    try {
      fs.writeFileSync(closeBehaviorPath, behavior, "utf8");
    } catch (error) {
      console.error("Could not persist the window close behavior:", error.message);
    }
  });
  ipcMain.on("dscrawler:gpu-acceleration", (event, enabled) => {
    if (!isDesktopMainFrame(event) || typeof enabled !== "boolean") return;
    if (gpuAcceleration === enabled) return;
    gpuAcceleration = enabled;
    try {
      fs.writeFileSync(gpuAccelerationPath, enabled ? "true" : "false", "utf8");
    } catch (error) {
      console.error("Could not persist the GPU acceleration preference:", error.message);
    }
  });
  ipcMain.handle("dscrawler:set-launch-on-startup", (event, enabled) => {
    if (!isDesktopMainFrame(event) || typeof enabled !== "boolean") {
      return { error: mt("invalidStartupParam") };
    }
    try {
      if (app.isPackaged) {
        app.setLoginItemSettings({
          openAtLogin: enabled,
          path: process.execPath,
          args: ["--autostart-hidden"],
        });
      }
      launchOnStartup = enabled;
      fs.writeFileSync(launchOnStartupPath, enabled ? "true" : "false", "utf8");
      return { ok: true, enabled };
    } catch (error) {
      return { error: error.message || mt("startupUpdateFailed") };
    }
  });
  const resolveExistingDialogPath = (rawPath) => {
    if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
    const resolved = path.resolve(rawPath.trim());
    if (fs.existsSync(resolved)) return resolved;
    const parent = path.dirname(resolved);
    return parent && fs.existsSync(parent) ? parent : undefined;
  };
  ipcMain.handle("dscrawler:choose-browser-executable", async (event, defaultPath) => {
    if (!isDesktopMainFrame(event) || !mainWindow || mainWindow.isDestroyed()) {
      return { error: mt("cannotPickBrowserExe") };
    }
    try {
      const choice = await dialog.showOpenDialog(mainWindow, {
        title: mt("pickBrowserExeTitle"),
        defaultPath: resolveExistingDialogPath(defaultPath),
        properties: ["openFile"],
        filters: process.platform === "win32"
          ? [{ name: mt("exeFilterName"), extensions: ["exe"] }, { name: mt("allFilesFilterName"), extensions: ["*"] }]
          : undefined,
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      return { path: choice.filePaths[0] };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:choose-browser-profile-dir", async (event, defaultPath) => {
    if (!isDesktopMainFrame(event) || !mainWindow || mainWindow.isDestroyed()) {
      return { error: mt("cannotPickBrowserDir") };
    }
    try {
      const choice = await dialog.showOpenDialog(mainWindow, {
        title: mt("pickBrowserDirTitle"),
        defaultPath: resolveExistingDialogPath(defaultPath),
        properties: ["openDirectory", "createDirectory"],
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      return { path: choice.filePaths[0] };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:open-external-url", async (event, rawUrl) => {
    if (!isDesktopMainFrame(event)) return { error: mt("cannotOpenExternal") };
    try {
      if (typeof rawUrl !== "string") throw new Error(mt("invalidExternalUrl"));
      const url = new URL(rawUrl);
      if (url.protocol !== "https:") throw new Error(mt("httpsOnlyUrl"));
      await shell.openExternal(url.href);
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:choose-data-directory", async (event) => {
    if (!isDesktopMainFrame(event) || dataMigrationRunning) return { error: mt("cannotPickDataDir") };
    selectedDataDirectory = null;
    try {
      const choice = await dialog.showOpenDialog(mainWindow, {
        title: mt("pickDataDirTitle"), properties: ["openDirectory", "createDirectory"],
      });
      if (choice.canceled || !choice.filePaths[0]) return null;
      selectedDataDirectory = { target: choice.filePaths[0], id: randomUUID() };
      return { id: selectedDataDirectory.id };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:check-data-directory", async (event, id) => {
    const selection = selectedDataDirectory;
    if (!isDesktopMainFrame(event) || dataMigrationRunning || !selection || selection.id !== id) {
      return { error: mt("reselectMigrationDir") };
    }
    try {
      const checked = await dataMigrationCommand("check", selection.target);
      if (selection !== selectedDataDirectory) return { error: mt("migrationDirChanged") };
      selectedDataDirectory = { id, ...checked };
      return selectedDataDirectory;
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:migrate-data-directory", async (event, id) => {
    if (!isDesktopMainFrame(event) || dataMigrationRunning || !selectedDataDirectory?.source || selectedDataDirectory.id !== id) {
      return { error: mt("reconfirmMigrationDir") };
    }
    const selection = selectedDataDirectory;
    dataMigrationRunning = true;
    sidecarsClosing = true;
    if (readinessTimer) {
      clearTimeout(readinessTimer);
      readinessTimer = null;
    }
    try {
      await dataMigrationCommand("check", selection.target);
      await stopSidecarsForDataMigration(selection.source);
      const result = await dataMigrationCommand("move", selection.target, selection.source);
      selectedDataDirectory = null;
      await fs.promises.rm(getBootstrapCachePath(), { force: true }).catch(() => {});
      return result;
    } catch (error) {
      return { error: error.message };
    } finally {
      backendReady = false;
      backendReadyLogged = false;
      agentFailures = 0;
      agentReadyLogged = false;
      backendRetryAfter = 0;
      sidecarsClosing = false;
      dataMigrationRunning = false;
      if (quitRequested) void requestQuit();
      else if (backendStarting || backendProcess) scheduleReadinessPoll(0);
      else await startBackendSidecars();
    }
  });
  ipcMain.handle("dscrawler:get-update-runtime", (event) => {
    if (!isDesktopMainFrame(event)) return null;
    return getDesktopUpdateRuntime();
  });
  ipcMain.handle("dscrawler:install-update", (event, payload) => {
    if (!isDesktopMainFrame(event) || dataMigrationRunning) {
      return { error: mt("cannotLaunchUpdater") };
    }
    try {
      const validPath = validateUpdateInstallerPath(payload?.installerPath);
      const kind = typeof payload?.installKind === "string" && payload.installKind
        ? payload.installKind
        : getDesktopUpdateRuntime().installKind;
      if (process.platform === "linux" && kind === "deb") {
        shell.showItemInFolder(validPath);
        return { ok: true, revealed: true, path: validPath };
      }
      void requestQuit({ mode: "update", installerPath: validPath, installKind: kind });
      return { ok: true, quitting: true };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:reveal-file", (event, filePath) => {
    if (!isDesktopMainFrame(event)) return { error: mt("cannotRevealFile") };
    try {
      const validPath = validateUpdateInstallerPath(filePath);
      shell.showItemInFolder(validPath);
      return { ok: true };
    } catch (error) {
      return { error: error.message };
    }
  });
  ipcMain.handle("dscrawler:open-extension-folder", async (event) => {
    if (!isDesktopMainFrame(event)) return { error: mt("cannotRevealFile") };
    if (app.isPackaged && (process.platform === "darwin" || (process.platform === "linux" && process.env.APPIMAGE))) {
      if (!await isDesktopBackendAlive()) return { error: mt("backendUnavailable") };
      try {
        const response = await fetch(`${localOrigin(backendPort)}/desktop/extension/open-folder`, {
          method: "POST",
          headers: desktopApiToken ? { "x-dscrawler-desktop-token": desktopApiToken } : undefined,
          redirect: "error", signal: AbortSignal.timeout(10000),
        });
        const result = await response.json();
        return response.ok ? result : { error: result.detail || mt("cannotRevealFile") };
      } catch {
        return { error: mt("cannotRevealFile") };
      }
    }
    const extDir = path.join(resourcesRoot, app.isPackaged ? "extension" : "geefox-extension");
    if (!fs.existsSync(extDir)) {
      return { error: mt("cannotRevealFile") };
    }
    const errText = await shell.openPath(extDir);
    if (errText) return { error: errText };
    return { ok: true, path: extDir };
  });
}

function flushWindowShownWaiters() {
  const waiters = windowShownWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

function createMainWindow() {
  windowShown = false;
  flushWindowShownWaiters();
  readyToShow = false;
  splashPainted = false;
  uiReady = false;

  const savedTheme = readSavedThemePreference();
  const isDark = resolveInitialDarkTheme(savedTheme);
  const { workArea } = screen.getPrimaryDisplay();
  const width = Math.min(1440, Math.max(800, workArea.width - 24));
  const height = Math.min(900, Math.max(600, workArea.height - 24));
  const x = workArea.x + Math.round((workArea.width - width) / 2);
  const y = workArea.y + Math.round((workArea.height - height) / 2);

  mainWindow = new BrowserWindow({
    title: "DsCrawler Desktop",
    icon: windowIconPath,
    x,
    y,
    width,
    height,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: isDark ? "#191e29" : "#f6f8fc",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: process.platform !== "win32",
      contextIsolation: true,
      spellcheck: false,
      v8CacheOptions: "code",
      backgroundThrottling: false,
      paintWhenInitiallyHidden: true,
    },
  });

  let revealTimer = null;
  let emergencyRevealTimer = null;
  const revealMainWindow = () => {
    if (windowShown) return;
    windowShown = true;
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    if (emergencyRevealTimer) {
      clearTimeout(emergencyRevealTimer);
      emergencyRevealTimer = null;
    }
    if (!mainWindow || mainWindow.isDestroyed() || quitInProgress) return;
    if (!(launchedHidden && process.platform === "win32")) {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
      recordBootBench("FIRST_PAINT_MS");
    }
    flushWindowShownWaiters();
    allowAgentStart = true;
    // Start background work only after Frame #1 is painted so Chromium initializes unobstructed.
    void startBackendSidecars();
    if (backendReady) startAgentSidecarOnce();
    warmProtocolAssets();
    setImmediate(() => {
      if (!tray && !quitInProgress) setupSystemTray();
    });
  };

  const tryRevealWindow = () => {
    if (windowShown) return;
    if (readyToShow && splashPainted) {
      revealMainWindow();
    } else if (splashPainted && !revealTimer) {
      revealTimer = setTimeout(revealMainWindow, 250);
    } else if (readyToShow && !revealTimer) {
      revealTimer = setTimeout(revealMainWindow, 800);
    }
  };

  onSplashPainted = () => {
    if (splashPainted) return;
    splashPainted = true;
    recordBootBench("SPLASH_PAINTED_MS");
    tryRevealWindow();
  };
  mainWindow.once("ready-to-show", () => {
    readyToShow = true;
    recordBootBench("READY_TO_SHOW_MS");
    tryRevealWindow();
  });
  mainWindow.webContents.once("did-fail-load", () => revealMainWindow());
  emergencyRevealTimer = setTimeout(revealMainWindow, 30000);

  mainWindow.on("close", (event) => {
    if (quitReady) return;
    event.preventDefault();
    if (dataMigrationRunning || quitInProgress) return;
    if (!uiReady || closeBehavior === "quit") void requestQuit();
    else if (tray) mainWindow.hide();
    else mainWindow.minimize();
  });
  mainWindow.on("closed", () => {
    if (revealTimer) {
      clearTimeout(revealTimer);
      revealTimer = null;
    }
    if (emergencyRevealTimer) {
      clearTimeout(emergencyRevealTimer);
      emergencyRevealTimer = null;
    }
    onSplashPainted = () => {};
    flushWindowShownWaiters();
    flushShutdownPaintedWaiters();
    mainWindow = null;
  });

  const devOrigin = isDev ? new URL(UI_DEV_URL).origin : null;
  const openWebLink = (url) => {
    if (url.protocol === "https:" || url.protocol === "http:") void shell.openExternal(url.href).catch(() => {});
  };
  mainWindow.webContents.on("will-navigate", (event, rawUrl) => {
    const url = new URL(event.url ?? rawUrl);
    if ((url.protocol === "dscrawler:" && url.hostname === "app" && ["/", "/index.html"].includes(url.pathname))
      || (devOrigin !== null && url.origin === devOrigin)) return;
    event.preventDefault();
    openWebLink(url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    const command = target.protocol === "dscrawler:" && target.hostname === "app" ? target.pathname : "";
    if (command === "/__win__/minimize") {
      mainWindow?.minimize();
      return { action: "deny" };
    }
    if (command === "/__win__/toggle-maximize") {
      if (mainWindow?.isMaximized()) mainWindow.unmaximize();
      else mainWindow?.maximize();
      return { action: "deny" };
    }
    if (command === "/__win__/close") {
      mainWindow?.close();
      return { action: "deny" };
    }
    openWebLink(target);
    return { action: "deny" };
  });

  const params = new URLSearchParams();
  if (savedTheme !== "system") params.set("theme", savedTheme);
  const sysLocaleTag = getSystemLanguageTag();
  if (sysLocaleTag) params.set("sysLocale", sysLocaleTag);
  const savedLang = readSavedLanguagePreference();
  if (savedLang !== "system") params.set("lang", savedLang);
  const query = params.size ? `?${params}` : "";
  const targetUrl = isDev ? `${UI_DEV_URL}${query}` : `dscrawler://app/index.html${query}`;
  void mainWindow.loadURL(targetUrl);
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on("second-instance", showMainWindow);

  app.whenReady().then(() => {
    recordBootBench("APP_READY_MS");
    setupWindowIpc();
    registerGeefoxProtocol();
    createMainWindow();

    app.on("activate", () => {
      if (quitInProgress) return;
      if (mainWindow) showMainWindow();
      else {
        sidecarsClosing = false;
        createMainWindow();
        void startBackendSidecars();
      }
    });
  });
}

app.on("before-quit", (event) => {
  if (!gotSingleLock || quitReady) return;
  event.preventDefault();
  void requestQuit();
});

app.on("window-all-closed", () => {
  if (!quitReady && process.platform !== "darwin") void requestQuit();
});

app.on("will-quit", () => {
  if (!gotSingleLock || !/^boot-stage-(?:[0-9a-f]{32}|\d+)\.txt$/i.test(path.basename(bootStatusPath))) return;
  if (path.resolve(path.dirname(bootStatusPath)).toLowerCase() !== path.resolve(app.getPath("userData")).toLowerCase()) return;
  try {
    fs.rmSync(bootStatusPath, { force: true });
    fs.rmSync(agentStatusPath, { force: true });
  } catch {
    /* A shutdown-stage update can briefly hold the file open on Windows. */
  }
});
