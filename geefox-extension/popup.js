const pillEl = document.getElementById("gf-pill");
const subtitleEl = document.getElementById("gf-subtitle");
const channelEl = document.getElementById("gf-channel");
const tabsEl = document.getElementById("gf-tabs");
const authRowEl = document.getElementById("gf-auth-row");
const authTitleEl = document.getElementById("gf-auth-title");
const btnAuth = document.getElementById("btn-auth");
const btnAction = document.getElementById("btn-action");
const btnForget = document.getElementById("btn-forget");

let currentState = null;

function msg(key, subs, fallback = "") {
  try {
    const value = chrome.i18n?.getMessage?.(key, subs);
    if (value) return value;
  } catch {
    /* ignore */
  }
  return fallback || key;
}

function hydrateStaticI18n() {
  try {
    document.documentElement.lang = chrome.i18n?.getUILanguage?.() || "en";
  } catch {
    /* ignore */
  }
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.getAttribute("data-i18n");
    if (!key) continue;
    const rawArgs = el.getAttribute("data-i18n-args");
    const subs = rawArgs ? [rawArgs] : undefined;
    el.textContent = msg(key, subs, el.textContent || "");
  }
}

function render(state) {
  currentState = state;
  if (!state) return;

  const browserLabel = state.browserName === "edge"
    ? msg("popupSubtitleEdge", undefined, "Edge 真实环境")
    : msg("popupSubtitleChrome", undefined, "Chrome 真实环境");
  subtitleEl.textContent = browserLabel;

  if (state.managedTabCount > 0) {
    pillEl.textContent = msg("statusRunning", undefined, "运行中");
    pillEl.setAttribute("data-state", "running");
  } else if (state.connected) {
    pillEl.textContent = msg("statusConnected", undefined, "已连接");
    pillEl.setAttribute("data-state", "connected");
  } else {
    pillEl.textContent = state.paired
      ? msg("statusOffline", undefined, "未连接")
      : msg("statusUnpaired", undefined, "未配对");
    pillEl.setAttribute("data-state", "offline");
  }

  if (btnForget) btnForget.hidden = !state.paired;

  if (state.connected) {
    channelEl.textContent = `127.0.0.1:${state.port}`;
  } else if (state.paired && state.port) {
    channelEl.textContent = msg("channelWaitingDesktop", [String(state.port)], `等待桌面端 (${state.port})`);
  } else {
    channelEl.textContent = msg("channelWaitingPair", undefined, "等待 DsCrawler 一键配对");
  }

  const countStr = String(state.managedTabCount || 0);
  tabsEl.textContent = msg("managedTabsCount", [countStr], `${countStr} 个`);

  if (state.authorizedTabId !== null) {
    authRowEl.hidden = false;
    authTitleEl.textContent = state.authorizedTabTitle || `#${state.authorizedTabId}`;
  } else {
    authRowEl.hidden = true;
  }

  const isCurrentAuth = state.authorizedTabId !== null && state.authorizedTabId === state.currentTabId;
  const canAuthCurrent = Boolean(state.currentTabId) && /^https?:|^about:blank/i.test(state.currentTabUrl || "");
  btnAuth.disabled = !canAuthCurrent && !isCurrentAuth;
  btnAuth.textContent = isCurrentAuth
    ? msg("btnRevokeTab", undefined, "取消授权当前标签页")
    : msg("btnAuthorizeTab", undefined, "授权接管当前标签页");

  if (state.managedTabCount > 0) {
    btnAction.className = "gf-btn gf-btn-danger";
    btnAction.textContent = msg("btnStopControl", undefined, "停止 DsCrawler 控制");
    btnAction.disabled = false;
  } else {
    btnAction.className = "gf-btn gf-btn-primary";
    btnAction.textContent = state.connected
      ? msg("btnRefreshStatus", undefined, "刷新连接状态")
      : msg("btnReconnect", undefined, "尝试重连桌面端");
    btnAction.disabled = !state.paired;
  }
}

function refresh() {
  chrome.runtime.sendMessage({ type: "popup.get_state" }, (state) => {
    if (!chrome.runtime.lastError && state) {
      render(state);
    }
  });
}

btnAuth.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "popup.toggle_authorize_current_tab" }, () => {
    refresh();
  });
});

if (btnForget) {
  btnForget.addEventListener("click", () => {
    chrome.runtime.sendMessage({ type: "popup.forget_pairing" }, () => {
      refresh();
    });
  });
}

btnAction.addEventListener("click", () => {
  if (currentState?.managedTabCount > 0) {
    chrome.runtime.sendMessage({ type: "popup.stop_control" }, () => {
      refresh();
    });
  } else {
    chrome.runtime.sendMessage({ type: "popup.reconnect" }, () => {
      refresh();
    });
  }
});

hydrateStaticI18n();
refresh();
window.setInterval(refresh, 1500);
