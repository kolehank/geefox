const STORAGE_KEY = "geefox_bridge_pairing_v1";
const DEBUGGER_PROTOCOL_VERSION = "1.3";
const HEARTBEAT_INTERVAL_MS = 18000;
const RECONNECT_ALARM = "geefox-extension-reconnect";

let ws = null;
let connectingPromise = null;
let connectingSocket = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let cachedPairing = null;
let pendingWakeToken = null;
let authorizedTabId = null;

// tabId -> { tabId, targetId, ownedByGeeFox, attached, groupKey, groupTitle }
const managedTabs = new Map();
const pendingPopupTabIds = new Set();

const TASK_GROUP_COLORS = ["blue", "cyan", "purple", "green", "orange", "pink", "yellow", "red"];
// groupKey -> { groupId, title, color, windowId }
const taskGroups = new Map();
const groupLocks = new Map();
let nextGroupColorIndex = 0;

function formatTaskGroupTitle(rawTitle) {
  const clean = String(rawTitle || "").trim().replace(/\s+/g, " ");
  if (!clean) return "";
  return clean.length > 48 ? `${clean.slice(0, 47)}…` : clean;
}

function nextTaskGroupColor() {
  const color = TASK_GROUP_COLORS[nextGroupColorIndex % TASK_GROUP_COLORS.length];
  nextGroupColorIndex += 1;
  return color;
}

async function ensureTabInTaskGroup(tabId, groupKey, groupTitle, preferredWindowId = null) {
  const key = String(groupKey || "").trim();
  const title = formatTaskGroupTitle(groupTitle);
  if (!key || !title || !chrome.tabs?.group || !chrome.tabGroups?.update) return;

  const prevLock = groupLocks.get(key) || Promise.resolve();
  const task = prevLock
    .catch(() => {})
    .then(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (!tab || typeof tab.id !== "number") return;
        const windowId = typeof tab.windowId === "number" ? tab.windowId : preferredWindowId;

        const existing = taskGroups.get(key);
        if (existing && typeof existing.groupId === "number") {
          try {
            const gInfo = await chrome.tabGroups.get(existing.groupId);
            if (gInfo && gInfo.windowId === windowId) {
              await chrome.tabs.group({ groupId: existing.groupId, tabIds: [tab.id] });
              return;
            }
          } catch {
            // Group was removed or moved; recreate below.
          }
        }

        const createProperties = typeof windowId === "number" ? { windowId } : undefined;
        const groupId = await chrome.tabs.group({
          tabIds: [tab.id],
          ...(createProperties ? { createProperties } : {}),
        });
        const color = existing?.color || nextTaskGroupColor();
        await chrome.tabGroups.update(groupId, { title, color });
        taskGroups.set(key, { groupId, title, color, windowId: windowId ?? null });
      } catch {
        /* tab closed or browser restricted tabGroups; do not fail task */
      }
    });

  groupLocks.set(key, task);
  await task;
  if (groupLocks.get(key) === task) {
    groupLocks.delete(key);
  }
}

function msg(key, subs, fallback = "") {
  try {
    const value = chrome.i18n?.getMessage?.(key, subs);
    if (value) return value;
  } catch {
    /* ignore */
  }
  return fallback || key;
}

function detectBrowserMeta() {
  const ua = self.navigator?.userAgent || "";
  const edgeMatch = ua.match(/Edg\/([0-9.]+)/);
  const chromeMatch = ua.match(/Chrome\/([0-9.]+)/);
  if (edgeMatch) {
    return {
      browserName: "edge",
      product: `Edg/${edgeMatch[1]}`,
      userAgent: ua,
    };
  }
  if (chromeMatch) {
    return {
      browserName: "chrome",
      product: `Chrome/${chromeMatch[1]}`,
      userAgent: ua,
    };
  }
  return {
    browserName: "chromium",
    product: "Chrome/136.0.0.0",
    userAgent: ua || "Mozilla/5.0 Chrome/136.0.0.0",
  };
}

async function loadPairing() {
  if (cachedPairing && cachedPairing.port && cachedPairing.pairToken) {
    return cachedPairing;
  }
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const data = stored?.[STORAGE_KEY];
  if (data && Number(data.port) > 0 && typeof data.pairToken === "string" && data.pairToken) {
    cachedPairing = {
      port: Number(data.port),
      pairToken: data.pairToken,
      runtimeId: String(data.runtimeId || "rt_extension_bridge"),
    };
    return cachedPairing;
  }
  return null;
}

async function savePairing(pairing) {
  cachedPairing = {
    port: Number(pairing.port),
    pairToken: String(pairing.pairToken),
    runtimeId: String(pairing.runtimeId || "rt_extension_bridge"),
  };
  await chrome.storage.local.set({ [STORAGE_KEY]: cachedPairing });
}

function sendWsMessage(payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(payload));
  return true;
}

async function updateBadge() {
  try {
    if (managedTabs.size > 0) {
      await chrome.action.setBadgeText({ text: String(managedTabs.size) });
      await chrome.action.setBadgeBackgroundColor({ color: "#2459e8" });
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      await chrome.action.setBadgeText({ text: "ON" });
      await chrome.action.setBadgeBackgroundColor({ color: "#22724f" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch {
    /* ignore badge errors */
  }
}

function stopHeartbeat() {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    sendWsMessage({ type: "ping", ts: Date.now() });
  }, HEARTBEAT_INTERVAL_MS);
}

function scheduleReconnect(delayMs = 3000) {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void ensureWebSocketConnected(false);
  }, delayMs);
}

function disconnectWebSocket(clearPairing = false) {
  stopHeartbeat();
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  connectingPromise = null;
  if (connectingSocket) {
    try {
      connectingSocket.onopen = null;
      connectingSocket.onmessage = null;
      connectingSocket.onerror = null;
      connectingSocket.onclose = null;
      connectingSocket.close();
    } catch {
      /* ignore */
    }
    connectingSocket = null;
  }
  if (ws) {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      ws.close();
    } catch {
      /* ignore */
    }
    ws = null;
  }
  if (clearPairing) {
    cachedPairing = null;
    void chrome.storage.local.remove(STORAGE_KEY);
  }
  void updateBadge();
}

async function detachAllManagedTabs({ closeOwned = false } = {}) {
  const entries = Array.from(managedTabs.values());
  managedTabs.clear();
  taskGroups.clear();
  groupLocks.clear();
  for (const entry of entries) {
    try {
      if (entry.attached) {
        await chrome.debugger.detach({ tabId: entry.tabId });
      }
    } catch {
      /* already detached */
    }
    if (closeOwned && entry.ownedByGeeFox) {
      try {
        await chrome.tabs.remove(entry.tabId);
      } catch {
        /* already closed */
      }
    }
  }
  await updateBadge();
}

function targetIdForTab(tabId) {
  return `geefox_tab_${tabId}`;
}

async function attachManagedTab(tabId, { ownedByGeeFox, url = "about:blank", title = "", windowId = 1, groupKey = "", groupTitle = "" }) {
  const existing = managedTabs.get(tabId);
  if (existing && existing.attached) {
    if (groupKey) existing.groupKey = groupKey;
    if (groupTitle) existing.groupTitle = groupTitle;
    return {
      tabId,
      targetId: existing.targetId,
      url,
      title,
      windowId,
      ownedByGeeFox: existing.ownedByGeeFox,
    };
  }
  try {
    await chrome.debugger.attach({ tabId }, DEBUGGER_PROTOCOL_VERSION);
  } catch (err) {
    const msg = err?.message || String(err);
    if (msg.includes("Another debugger")) {
      throw new Error("目标标签页已打开开发者工具，无法附加 DsCrawler 控制。请先关闭该标签页的 F12 调试器。");
    }
    throw new Error(`无法附加调试器至标签页 #${tabId}: ${msg}`);
  }
  let targetId = targetIdForTab(tabId);
  try {
    const ti = await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo", {});
    if (ti?.targetInfo?.targetId) {
      targetId = String(ti.targetInfo.targetId);
    }
  } catch {
    try {
      const ft = await chrome.debugger.sendCommand({ tabId }, "Page.getFrameTree", {});
      if (ft?.frameTree?.frame?.id) {
        targetId = String(ft.frameTree.frame.id);
      }
    } catch {
      /* keep fallback targetId */
    }
  }
  let tabInfo = null;
  try {
    tabInfo = await chrome.tabs.get(tabId);
  } catch {
    tabInfo = null;
  }
  managedTabs.set(tabId, {
    tabId,
    targetId,
    ownedByGeeFox: Boolean(ownedByGeeFox),
    attached: true,
    groupKey: String(groupKey || "").trim(),
    groupTitle: String(groupTitle || "").trim(),
    url: String(tabInfo?.url || url || "about:blank"),
    title: String(tabInfo?.title || title || ""),
  });
  await updateBadge();
  return {
    tabId,
    targetId,
    url: tabInfo?.url || url || "about:blank",
    title: tabInfo?.title || title || "",
    windowId: tabInfo?.windowId ?? windowId,
    ownedByGeeFox: Boolean(ownedByGeeFox),
  };
}

function normalizeSameSiteFromChrome(raw) {
  if (raw === "no_restriction") return "None";
  if (raw === "lax") return "Lax";
  if (raw === "strict") return "Strict";
  return undefined;
}

function normalizeSameSiteToChrome(raw) {
  if (raw === "None") return "no_restriction";
  if (raw === "Strict") return "strict";
  if (raw === "Lax") return "lax";
  return "unspecified";
}

function isExtensionPageSender(sender) {
  return Boolean(
    sender
    && sender.id === chrome.runtime.id
    && typeof sender.url === "string"
    && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`)
  );
}

function isWakePageSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id || typeof sender.url !== "string") return false;
  try {
    const url = new URL(sender.url);
    return (url.protocol === "http:")
      && (url.hostname === "127.0.0.1" || url.hostname === "localhost")
      && url.pathname.startsWith("/desktop/extension/wake");
  } catch {
    return false;
  }
}

async function allowedManagedHosts(params) {
  const ids = [];
  if (params && params.tabId !== undefined && params.tabId !== null) {
    const tid = Number(params.tabId);
    if (managedTabs.has(tid)) ids.push(tid);
  } else {
    ids.push(...managedTabs.keys());
  }
  const hosts = new Set();
  for (const tabId of ids) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const url = new URL(String(tab?.url || ""));
      if (url.protocol === "http:" || url.protocol === "https:") {
        hosts.add(url.hostname.toLowerCase());
      }
    } catch {
      /* tab closed or not http(s) */
    }
  }
  return hosts;
}

function hostAllowedByHosts(host, allowedHosts) {
  const clean = String(host || "").replace(/^\./, "").toLowerCase();
  if (!clean || !allowedHosts) return false;
  for (const allowed of allowedHosts) {
    if (clean === allowed || clean.endsWith("." + allowed) || allowed.endsWith("." + clean)) {
      return true;
    }
  }
  return false;
}

async function handleBridgeRpc(method, params) {
  switch (method) {
    case "get_browser_info": {
      return {
        protocolVersion: DEBUGGER_PROTOCOL_VERSION,
        ...detectBrowserMeta(),
        extensionVersion: chrome.runtime.getManifest().version,
        authorizedTabId,
      };
    }

    case "create_tab": {
      const targetUrl = typeof params?.url === "string" && params.url ? params.url : "about:blank";
      const active = Boolean(params?.active);
      const reuseAuthorized = Boolean(params?.reuseAuthorized);
      const groupKey = typeof params?.groupKey === "string" ? params.groupKey.trim() : "";
      const groupTitle = typeof params?.groupTitle === "string" ? params.groupTitle.trim() : "";

      if (reuseAuthorized && authorizedTabId !== null) {
        try {
          const authTab = await chrome.tabs.get(authorizedTabId);
          if (authTab && typeof authTab.id === "number") {
            const attached = await attachManagedTab(authTab.id, {
              ownedByGeeFox: false,
              url: authTab.url || "about:blank",
              title: authTab.title || "",
              windowId: authTab.windowId || 1,
              groupKey,
              groupTitle,
            });
            if (targetUrl && targetUrl !== "about:blank" && authTab.url !== targetUrl) {
              await chrome.tabs.update(authTab.id, { url: targetUrl });
            }
            if (groupKey && groupTitle) {
              await ensureTabInTaskGroup(attached.tabId, groupKey, groupTitle, attached.windowId);
            }
            return attached;
          }
        } catch {
          authorizedTabId = null;
        }
      }

      let tab = null;
      let lastTabErr = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          tab = await chrome.tabs.create({ url: targetUrl, active });
        } catch (err) {
          lastTabErr = err;
          try {
            const win = await chrome.windows.create({ url: targetUrl, focused: active });
            tab = win?.tabs?.[0] || null;
          } catch (winErr) {
            lastTabErr = winErr || err;
          }
        }
        if (tab && typeof tab.id === "number") {
          break;
        }
        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      if (!tab || typeof tab.id !== "number") {
        throw new Error(lastTabErr?.message || msg("errCreateTabFailed", undefined, "浏览器未成功创建受控标签页。"));
      }
      const attached = await attachManagedTab(tab.id, {
        ownedByGeeFox: true,
        url: tab.url || targetUrl,
        title: tab.title || "",
        windowId: tab.windowId || 1,
        groupKey,
        groupTitle,
      });
      if (groupKey && groupTitle) {
        await ensureTabInTaskGroup(attached.tabId, groupKey, groupTitle, attached.windowId);
      }
      return attached;
    }

    case "release_task_group": {
      const groupKey = typeof params?.groupKey === "string" ? params.groupKey.trim() : "";
      if (groupKey) {
        taskGroups.delete(groupKey);
        groupLocks.delete(groupKey);
      }
      return { ok: true };
    }

    case "close_tab": {
      const tabId = Number(params?.tabId);
      const entry = managedTabs.get(tabId);
      managedTabs.delete(tabId);
      if (entry?.attached) {
        try {
          await chrome.debugger.detach({ tabId });
        } catch {
          /* ignore */
        }
      }
      const shouldRemove = entry ? entry.ownedByGeeFox : Boolean(params?.forceRemove);
      if (shouldRemove) {
        try {
          const allTabs = await chrome.tabs.query({});
          if (allTabs.length > 1) {
            await chrome.tabs.remove(tabId);
          } else {
            await chrome.tabs.update(tabId, { url: "about:blank" });
          }
        } catch {
          /* already removed */
        }
      }
      await updateBadge();
      return { success: true };
    }

    case "cdp_send": {
      const tabId = Number(params?.tabId);
      if (!managedTabs.has(tabId)) {
        throw new Error(
          msg(
            "errTabNotManaged",
            [String(tabId), String(params?.method || "")],
            `标签页 #${tabId} 不在 DsCrawler 受控白名单内，拒绝执行命令 ${params?.method}。`,
          ),
        );
      }
      const cdpMethod = String(params?.method || "");
      const cdpParams = params?.params || {};
      const childSessionId = params?.childSessionId ? String(params.childSessionId) : null;
      const target = childSessionId ? { tabId, sessionId: childSessionId } : { tabId };

      try {
        const res = await chrome.debugger.sendCommand(target, cdpMethod, cdpParams);
        return res || {};
      } catch (err) {
        const msg = err?.message || String(err);
        if (cdpMethod === "Runtime.runIfWaitingForDebugger" && msg.includes("Not waiting")) {
          return {};
        }
        if (cdpMethod === "Target.setAutoAttach" && msg.includes("waitForDebuggerOnStart")) {
          const fallback = { ...cdpParams, waitForDebuggerOnStart: false };
          return (await chrome.debugger.sendCommand(target, cdpMethod, fallback)) || {};
        }
        throw new Error(msg);
      }
    }

    case "get_window_for_tab": {
      const tabId = Number(params?.tabId);
      try {
        const tab = await chrome.tabs.get(tabId);
        const win = await chrome.windows.get(tab.windowId);
        return {
          windowId: win.id || 1,
          bounds: {
            left: win.left ?? 0,
            top: win.top ?? 0,
            width: win.width ?? 1280,
            height: win.height ?? 800,
            windowState: win.state || "normal",
          },
        };
      } catch {
        return {
          windowId: 1,
          bounds: { left: 0, top: 0, width: 1280, height: 800, windowState: "normal" },
        };
      }
    }

    case "set_window_bounds": {
      const windowId = Number(params?.windowId);
      const bounds = params?.bounds || {};
      const updateInfo = {};
      if (typeof bounds.left === "number") updateInfo.left = Math.round(bounds.left);
      if (typeof bounds.top === "number") updateInfo.top = Math.round(bounds.top);
      if (typeof bounds.width === "number") updateInfo.width = Math.round(bounds.width);
      if (typeof bounds.height === "number") updateInfo.height = Math.round(bounds.height);
      if (typeof bounds.windowState === "string") updateInfo.state = bounds.windowState;
      if (Object.keys(updateInfo).length > 0 && windowId > 0) {
        try {
          await chrome.windows.update(windowId, updateInfo);
        } catch {
          /* ignore */
        }
      }
      return {};
    }

    case "get_cookies": {
      // Only cookies for the controlled tab origin(s) may leave the browser.
      const allowedHosts = await allowedManagedHosts(params);
      if (!allowedHosts.size) return { cookies: [] };
      const seen = new Set();
      const cookies = [];
      for (const host of allowedHosts) {
        for (const scheme of ["https", "http"]) {
          let all = [];
          try {
            all = await chrome.cookies.getAll({ url: `${scheme}://${host}/` });
          } catch {
            all = [];
          }
          for (const c of all) {
            const key = `${c.storeId}|${c.domain}|${c.path}|${c.name}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const mapped = {
              name: c.name,
              value: c.value,
              domain: c.domain,
              path: c.path,
              expires: c.session || typeof c.expirationDate !== "number" ? -1 : c.expirationDate,
              size: c.name.length + c.value.length,
              httpOnly: Boolean(c.httpOnly),
              secure: Boolean(c.secure),
              session: Boolean(c.session),
              priority: "Medium",
            };
            const ss = normalizeSameSiteFromChrome(c.sameSite);
            if (ss) mapped.sameSite = ss;
            cookies.push(mapped);
          }
        }
      }
      return { cookies };
    }

    case "set_cookies": {
      const items = Array.isArray(params?.cookies) ? params.cookies : [];
      const allowedHosts = await allowedManagedHosts(params);
      if (!allowedHosts.size) return {};
      for (const item of items) {
        if (!item?.name) continue;
        const domain = String(item.domain || "").replace(/^\./, "");
        const scheme = item.secure ? "https" : "http";
        const cookieUrl = item.url || (domain ? `${scheme}://${domain}${item.path || "/"}` : "");
        if (!cookieUrl) continue;
        let targetHost = "";
        try {
          targetHost = new URL(cookieUrl).hostname;
        } catch {
          targetHost = domain;
        }
        const effectiveHost = domain || targetHost;
        if (!hostAllowedByHosts(effectiveHost, allowedHosts) || !hostAllowedByHosts(targetHost, allowedHosts)) {
          continue;
        }
        const details = {
          url: cookieUrl,
          name: String(item.name),
          value: String(item.value ?? ""),
          path: item.path || "/",
          secure: Boolean(item.secure),
          httpOnly: Boolean(item.httpOnly),
          sameSite: normalizeSameSiteToChrome(item.sameSite),
        };
        if (item.domain && String(item.domain).startsWith(".")) {
          details.domain = String(item.domain);
        }
        if (typeof item.expires === "number" && item.expires > 0) {
          details.expirationDate = item.expires;
        }
        try {
          await chrome.cookies.set(details);
        } catch {
          /* skip invalid cookie */
        }
      }
      return {};
    }

    case "clear_cookies": {
      const allowedHosts = await allowedManagedHosts(params);
      if (!allowedHosts.size) return {};
      for (const allowedHost of allowedHosts) {
        for (const scheme of ["https", "http"]) {
          let all = [];
          try {
            all = await chrome.cookies.getAll({ url: `${scheme}://${allowedHost}/` });
          } catch {
            all = [];
          }
          for (const c of all) {
            const host = String(c.domain || "").replace(/^\./, "");
            if (!host || !hostAllowedByHosts(host, new Set([allowedHost]))) continue;
            try {
              await chrome.cookies.remove({
                url: `${scheme}://${host}${c.path || "/"}`,
                name: c.name,
                storeId: c.storeId,
              });
            } catch {
              /* ignore */
            }
          }
        }
      }
      return {};
    }

    case "disconnect_all": {
      await detachAllManagedTabs({ closeOwned: Boolean(params?.closeOwned) });
      return { ok: true };
    }

    default:
      throw new Error(msg("errUnknownBridgeCommand", [String(method || "")], `未知的扩展桥接指令: ${method}`));
  }
}

async function ensureWebSocketConnected(forceReconnect = false) {
  if (forceReconnect) {
    disconnectWebSocket(false);
  }
  if (ws && ws.readyState === WebSocket.OPEN) {
    return true;
  }
  if (connectingPromise) {
    return await connectingPromise;
  }

  const runConnect = (async () => {
    await Promise.resolve();
    const pairing = await loadPairing();
    if (!pairing) {
      await updateBadge();
      if (connectingPromise === runConnect) {
        connectingPromise = null;
      }
      return false;
    }

    return await new Promise((resolve) => {
      const wsUrl = `ws://127.0.0.1:${pairing.port}/desktop/ws/extension`;
      let settled = false;
      let socket = null;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          if (connectingSocket === socket) {
            connectingSocket = null;
          }
          if (connectingPromise === runConnect) {
            connectingPromise = null;
          }
          resolve(ok);
        }
      };

      try {
        // Send the pairing token as a subprotocol so it never lands in URL logs.
        socket = new WebSocket(wsUrl, ["dscrawler-pair", `pair.${pairing.pairToken}`]);
        connectingSocket = socket;
      } catch {
        finish(false);
        return;
      }

      const timeout = setTimeout(() => {
        if (!settled) {
          try {
            socket.close();
          } catch {
            /* ignore */
          }
          finish(false);
        }
      }, 5000);

      socket.onopen = () => {
        clearTimeout(timeout);
        if (connectingPromise !== runConnect) {
          try {
            socket.close();
          } catch {
            /* ignore */
          }
          finish(false);
          return;
        }
        if (ws && ws !== socket) {
          try {
            ws.onopen = null;
            ws.onmessage = null;
            ws.onerror = null;
            ws.onclose = null;
            ws.close();
          } catch {
            /* ignore */
          }
        }
        ws = socket;
        const meta = detectBrowserMeta();
        const wakeToken = pendingWakeToken;
        pendingWakeToken = null;
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            type: "hello",
            ...meta,
            instanceId: `${chrome.runtime.id}:${meta.browserName}`,
            extensionVersion: chrome.runtime.getManifest().version,
            runtimeId: pairing.runtimeId || "rt_extension_bridge",
            wakeToken,
            authorizedTabId,
            managedTabCount: managedTabs.size,
          }));
        }
        startHeartbeat();
        void updateBadge();
        finish(true);
      };

      socket.onmessage = async (event) => {
        if (ws !== socket) return;
        let msg = null;
        try {
          msg = JSON.parse(String(event.data || ""));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "pong") return;
        if (msg.type === "rpc_request") {
          const rpcId = msg.id;
          const replyOnSocket = (payload) => {
            if (ws === socket && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify(payload));
            }
          };
          try {
            const result = await handleBridgeRpc(msg.method, msg.params || {});
            replyOnSocket({ type: "rpc_response", id: rpcId, result });
          } catch (err) {
            replyOnSocket({
              type: "rpc_response",
              id: rpcId,
              error: err?.message || String(err),
            });
          }
        }
      };

      socket.onerror = () => {
        /* onclose will run cleanly */
      };

      socket.onclose = () => {
        clearTimeout(timeout);
        if (ws === socket) {
          ws = null;
          stopHeartbeat();
          void detachAllManagedTabs({ closeOwned: false });
          void updateBadge();
          scheduleReconnect(3000);
        }
        finish(false);
      };
    });
  })();

  connectingPromise = runConnect;
  return await runConnect;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!source || typeof source.tabId !== "number") return;
  if (!managedTabs.has(source.tabId)) return;
  sendWsMessage({
    type: "cdp_event",
    tabId: source.tabId,
    childSessionId: source.sessionId || null,
    method,
    params: params || {},
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source?.tabId;
  if (typeof tabId !== "number") return;
  const existed = managedTabs.delete(tabId);
  if (existed) {
    sendWsMessage({
      type: "tab_detached",
      tabId,
      reason: reason || "detached",
    });
    void updateBadge();
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const entry = managedTabs.get(tabId);
  if (!entry) return;
  if (typeof changeInfo?.url === "string" && changeInfo.url) entry.url = changeInfo.url;
  if (typeof tab?.url === "string" && tab.url) entry.url = tab.url;
  if (typeof tab?.title === "string" && tab.title) entry.title = tab.title;
});

chrome.tabGroups?.onRemoved?.addListener((group) => {
  if (!group || typeof group.id !== "number") return;
  for (const [key, entry] of taskGroups.entries()) {
    if (entry.groupId === group.id) {
      taskGroups.delete(key);
    }
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (authorizedTabId === tabId) {
    authorizedTabId = null;
  }
  const existed = managedTabs.delete(tabId);
  if (existed) {
    sendWsMessage({
      type: "tab_detached",
      tabId,
      reason: "tab_closed",
    });
    void updateBadge();
  }
});

function sameOriginOrBlank(openerUrl, targetUrl) {
  if (!targetUrl || targetUrl === "about:blank") return true;
  try {
    return new URL(openerUrl).origin === new URL(targetUrl).origin;
  } catch {
    return false;
  }
}

async function maybeAttachPopupTab(tabId, sourceTabId, url = "about:blank") {
  if (!managedTabs.has(sourceTabId) || managedTabs.has(tabId) || pendingPopupTabIds.has(tabId)) {
    return;
  }
  // Only keep popups that stay on the controlled tab's origin; cross-site
  // popups (ads, OAuth, trackers) must not be silently attached.
  let openerUrl = "";
  try {
    const openerTab = await chrome.tabs.get(sourceTabId);
    openerUrl = String(openerTab?.url || "");
  } catch {
    openerUrl = "";
  }
  if (!openerUrl || !sameOriginOrBlank(openerUrl, String(url || "about:blank"))) return;
  const sourceEntry = managedTabs.get(sourceTabId);
  const groupKey = sourceEntry?.groupKey || "";
  const groupTitle = sourceEntry?.groupTitle || "";
  pendingPopupTabIds.add(tabId);
  try {
    const info = await attachManagedTab(tabId, {
      ownedByGeeFox: true,
      url,
      title: "",
      windowId: 1,
      groupKey,
      groupTitle,
    });
    if (groupKey && groupTitle) {
      await ensureTabInTaskGroup(tabId, groupKey, groupTitle, info.windowId);
    }
    sendWsMessage({
      type: "popup_attached",
      tabId,
      targetId: info.targetId,
      openerTabId: sourceTabId,
      openerTargetId: managedTabs.get(sourceTabId)?.targetId || targetIdForTab(sourceTabId),
      url: info.url,
      title: info.title,
    });
  } catch {
    /* ignore popup race */
  } finally {
    pendingPopupTabIds.delete(tabId);
  }
}

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  if (typeof details?.tabId === "number" && typeof details?.sourceTabId === "number") {
    void maybeAttachPopupTab(details.tabId, details.sourceTabId, details.url || "about:blank");
  }
});

chrome.tabs.onCreated.addListener((tab) => {
  if (typeof tab?.id === "number" && typeof tab?.openerTabId === "number") {
    void maybeAttachPopupTab(tab.id, tab.openerTabId, tab.pendingUrl || tab.url || "about:blank");
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  const fromExtensionPage = isExtensionPageSender(sender);

  if (type === "geefox.wake_pair") {
    // Only the wake page injected by this extension may pair; other messages
    // must come from the extension's own popup/options pages.
    if (!isWakePageSender(sender)) {
      sendResponse({ ok: false, error: msg("errInvalidSender", undefined, "拒绝来自非配对页面的配对请求") });
      return false;
    }
    (async () => {
      try {
        const nextPort = Number(message.port);
        const nextToken = String(message.pairToken || "");
        const nextRuntimeId = String(message.runtimeId || "rt_extension_bridge");
        const senderPort = Number(new URL(sender.url).port || 80);
        const wakeToken = String(message.wakeToken || "");
        if (!Number.isInteger(nextPort) || nextPort < 1 || nextPort > 65535 || nextPort !== senderPort) {
          sendResponse({ ok: false, error: msg("errInvalidPairing", undefined, "配对端口与页面来源不一致") });
          return;
        }
        if (!/^[A-Za-z0-9_-]{8,256}$/.test(nextToken) || !wakeToken || wakeToken.length > 64) {
          sendResponse({ ok: false, error: msg("errInvalidPairing", undefined, "配对凭据格式无效") });
          return;
        }
        const prevPairing = await loadPairing();
        const samePairing = Boolean(
          prevPairing
          && prevPairing.port === nextPort
          && prevPairing.pairToken === nextToken
          && prevPairing.runtimeId === nextRuntimeId
        );
        if (prevPairing && prevPairing.pairToken !== nextToken) {
          sendResponse({
            ok: false,
            error: msg("errPairingTokenChanged", undefined, "配对凭据与已保存的不一致；如更换了桌面端数据目录，请先在扩展弹窗中点「清除配对」。"),
          });
          return;
        }
        if (!samePairing && prevPairing && ws && ws.readyState === WebSocket.OPEN) {
          sendResponse({
            ok: false,
            error: msg("errAlreadyPaired", undefined, "扩展已连接到另一个桌面服务，请在扩展弹窗中断开后重试。"),
          });
          return;
        }
        if (!samePairing) {
          await savePairing({
            port: nextPort,
            pairToken: nextToken,
            runtimeId: nextRuntimeId,
          });
        }
        pendingWakeToken = message.wakeToken || null;
        let ok = false;
        if (samePairing && ws && ws.readyState === WebSocket.OPEN) {
          const meta = detectBrowserMeta();
          const wakeToken = pendingWakeToken;
          pendingWakeToken = null;
          sendWsMessage({
            type: "hello",
            ...meta,
            instanceId: `${chrome.runtime.id}:${meta.browserName}`,
            extensionVersion: chrome.runtime.getManifest().version,
            runtimeId: nextRuntimeId,
            wakeToken,
            authorizedTabId,
            managedTabCount: managedTabs.size,
          });
          ok = true;
        } else {
          ok = await ensureWebSocketConnected(!samePairing);
        }
        if (!ok) {
          sendResponse({ ok: false, error: msg("errWsConnectFailed", undefined, "未能连接桌面端 WebSocket") });
          return;
        }
        const wakeTabId = sender?.tab?.id;
        let shouldCloseWakeTab = false;
        if (typeof wakeTabId === "number") {
          try {
            const allTabs = await chrome.tabs.query({});
            shouldCloseWakeTab = allTabs.length > 1;
          } catch {
            shouldCloseWakeTab = false;
          }
        }
        sendResponse({ ok: true, autoClose: shouldCloseWakeTab });
        if (typeof wakeTabId === "number" && shouldCloseWakeTab) {
          setTimeout(async () => {
            try {
              const currentTabs = await chrome.tabs.query({});
              if (currentTabs.length > 1) {
                await chrome.tabs.remove(wakeTabId);
              }
            } catch {
              /* ignore */
            }
          }, 450);
        }
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (type.startsWith("popup.") && !fromExtensionPage) return false;

  if (type === "popup.get_state") {
    (async () => {
      try {
        const pairing = await loadPairing();
        let [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!activeTab) {
          [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        }
        let authTabTitle = null;
        if (authorizedTabId !== null) {
          try {
            const authTab = await chrome.tabs.get(authorizedTabId);
            authTabTitle = authTab?.title || authTab?.url || `#${authorizedTabId}`;
          } catch {
            authorizedTabId = null;
          }
        }
        sendResponse({
          paired: Boolean(pairing),
          connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
          port: pairing?.port || null,
          browserName: detectBrowserMeta().browserName,
          managedTabCount: managedTabs.size,
          authorizedTabId,
          authorizedTabTitle: authTabTitle,
          currentTabId: typeof activeTab?.id === "number" ? activeTab.id : null,
          currentTabUrl: activeTab?.url || "",
          currentTabTitle: activeTab?.title || "",
        });
      } catch (err) {
        sendResponse({
          paired: false,
          connected: false,
          port: null,
          browserName: detectBrowserMeta().browserName,
          managedTabCount: managedTabs.size,
          authorizedTabId: null,
          authorizedTabTitle: null,
          currentTabId: null,
          currentTabUrl: "",
          currentTabTitle: "",
          error: err?.message || String(err),
        });
      }
    })();
    return true;
  }

  if (type === "popup.toggle_authorize_current_tab") {
    (async () => {
      try {
        let [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (!activeTab) {
          [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        }
        const tid = activeTab?.id;
        if (typeof tid !== "number") {
          sendResponse({ ok: false });
          return;
        }
        if (authorizedTabId === tid) {
          authorizedTabId = null;
        } else {
          authorizedTabId = tid;
        }
        sendWsMessage({
          type: "authorized_tab_changed",
          authorizedTabId,
        });
        sendResponse({ ok: true, authorizedTabId });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (type === "popup.stop_control") {
    (async () => {
      try {
        await detachAllManagedTabs({ closeOwned: false });
        sendWsMessage({ type: "user_stopped_control" });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (type === "popup.forget_pairing") {
    (async () => {
      try {
        await detachAllManagedTabs({ closeOwned: false });
        pendingWakeToken = null;
        disconnectWebSocket(true);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  if (type === "popup.reconnect") {
    (async () => {
      try {
        const ok = await ensureWebSocketConnected(true);
        sendResponse({ ok });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
    })();
    return true;
  }

  return false;
});

async function setupAlarms() {
  try {
    await chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 1 });
  } catch {
    /* ignore */
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === RECONNECT_ALARM) {
    void ensureWebSocketConnected(false);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void setupAlarms();
  void ensureWebSocketConnected(false);
});

chrome.runtime.onStartup.addListener(() => {
  void setupAlarms();
  void ensureWebSocketConnected(false);
});

void setupAlarms();
void ensureWebSocketConnected(false);
