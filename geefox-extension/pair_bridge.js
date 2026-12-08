(() => {
  const meta = document.querySelector('meta[name="geefox-extension-wake"]');
  if (!meta) return;

  let payload = null;
  try {
    payload = JSON.parse(meta.getAttribute("content") || "null");
  } catch {
    return;
  }
  if (!payload || !payload.port || !payload.pairToken) return;

  function msg(key, subs, fallback = "") {
    try {
      const value = chrome.i18n?.getMessage?.(key, subs);
      if (value) return value;
    } catch {
      /* ignore */
    }
    return fallback || key;
  }

  const statusEl = document.getElementById("geefox-wake-status");
  if (statusEl) {
    statusEl.textContent = msg("wakeDetected", undefined, "已检测到 DsCrawler 扩展，正在完成一键配对…");
    statusEl.setAttribute("data-state", "pairing");
  }

  const MAX_ATTEMPTS = 8;
  const RETRY_DELAY_MS = 600;
  let attempt = 0;

  function sendWakePair() {
    attempt += 1;
    chrome.runtime.sendMessage(
      {
        type: "geefox.wake_pair",
        port: Number(payload.port),
        pairToken: String(payload.pairToken),
        wakeToken: String(payload.wakeToken || ""),
        runtimeId: String(payload.runtimeId || "rt_extension_bridge"),
      },
      (response) => {
        const lastErr = chrome.runtime.lastError?.message || "";
        if (lastErr || !response?.ok) {
          if (attempt < MAX_ATTEMPTS) {
            setTimeout(sendWakePair, RETRY_DELAY_MS);
            return;
          }
          if (statusEl) {
            statusEl.textContent = response?.error
              ? msg("wakeErrorWithDetail", [String(response.error)], `连接 DsCrawler 失败：${response.error}`)
              : msg("wakeErrorGeneric", undefined, "配对通讯失败，请确认 DsCrawler Desktop 正在运行。");
            statusEl.setAttribute("data-state", "error");
          }
          return;
        }
        if (statusEl) {
          statusEl.textContent = response?.autoClose === false
            ? msg("wakeConnectedKeepOpen", undefined, "配对成功！DsCrawler 扩展已连接，正在等待任务执行（请保持浏览器窗口开启）。")
            : msg("wakeConnectedAutoClose", undefined, "配对成功！即将自动关闭此提示页…");
          statusEl.setAttribute("data-state", "connected");
        }
      }
    );
  }

  sendWakePair();
})();
