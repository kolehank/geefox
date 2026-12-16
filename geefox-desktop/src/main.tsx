import "./i18n/en-US";
import { createRoot } from "react-dom/client";
import { ConfigProvider } from "@arco-design/web-react";
import zhCN from "@arco-design/web-react/es/locale/zh-CN";
import enUS from "@arco-design/web-react/es/locale/en-US";
import "@arco-design/web-react/es/Button/style/css.js";
import "@arco-design/web-react/es/Card/style/css.js";
import "@arco-design/web-react/es/DatePicker/style/css.js";
import "@arco-design/web-react/es/Image/style/css.js";
import "@arco-design/web-react/es/Input/style/css.js";
import "@arco-design/web-react/es/InputNumber/style/css.js";
import "@arco-design/web-react/es/Modal/style/css.js";
import "@arco-design/web-react/es/ResizeBox/style/css.js";
import "@arco-design/web-react/es/Select/style/css.js";
import "@arco-design/web-react/es/Switch/style/css.js";
import "@arco-design/web-react/es/Table/style/css.js";
import "@arco-design/web-react/es/Tabs/style/css.js";
import "@arco-design/web-react/es/Tag/style/css.js";
import "@arco-design/web-react/es/TimePicker/style/css.js";
import "@flowgram.ai/free-layout-editor/index.css";
import "./desktop.css";
import { DesktopApp } from "./DesktopApp";
import { refreshNodeCatalog } from "@/engine/nodePackages";
import { useWorkflowStore } from "@/store/useWorkflowStore";
import { syncLocaleFromEnvironment, useLocale } from "@/i18n";
import type { InitialBootstrapPayload } from "./boot";

// Resolve the owned Actuator port per connection, including when the service restarts.
if (typeof window !== "undefined" && (window.location.protocol === "dscrawler:" || window.location.protocol === "file:")) {
  const OriginalWebSocket = window.WebSocket;
  class ProxiedWebSocket extends OriginalWebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
      const raw = String(url);
      let rewritten = raw;
      const token = window.dsCrawlerDesktop?.getBackendToken?.() ?? "";
      const withToken = (value: string) => {
        if (!token) return value;
        return `${value}${value.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`;
      };
      if (raw.includes("/ws/actuator/")) {
        const port = window.dsCrawlerDesktop?.getBackendPort?.() ?? 0;
        rewritten = withToken(`ws://127.0.0.1:${port}/ws/${raw.split("/ws/actuator/")[1]}`);
      } else if (raw.includes("/ws/preview/")) {
        const port = window.dsCrawlerDesktop?.getBackendPort?.() ?? 0;
        rewritten = withToken(`ws://127.0.0.1:${port}/ws/preview/${raw.split("/ws/preview/")[1]}`);
      }
      super(rewritten, protocols);
    }
  }
  window.WebSocket = ProxiedWebSocket as typeof WebSocket;
}

export async function warmNodeCatalog() {
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1500);
    try {
      await refreshNodeCatalog(controller.signal);
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    /* Non-fatal: DesktopApp refreshes the node catalog again in background. */
  }
}

function LocalizedDesktopRoot({ initialBootstrap }: { initialBootstrap?: InitialBootstrapPayload | null }) {
  const locale = useLocale();
  return (
    <ConfigProvider locale={locale === "en-US" ? enUS : zhCN} size="small">
      <DesktopApp initialBootstrap={initialBootstrap} />
    </ConfigProvider>
  );
}

// Match geefox-orchestrator/src/main.tsx: omit React.StrictMode because FlowGram registers
// renderer and pointer/drag services during editor initialization.
export function mountDesktopApp(rootEl: HTMLElement, initialBootstrap?: InitialBootstrapPayload | null) {
  syncLocaleFromEnvironment();
  if (initialBootstrap) {
    const act = initialBootstrap.actuatorOnline ?? Boolean(initialBootstrap.fromLive);
    const ag = Boolean(initialBootstrap.agentOnline);
    if (act || ag) {
      useWorkflowStore.getState().setServiceHealth(act, ag);
    }
  }
  createRoot(rootEl).render(<LocalizedDesktopRoot initialBootstrap={initialBootstrap} />);
}
