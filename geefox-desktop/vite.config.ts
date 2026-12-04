import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";

// Adapt the shared Core renderer to Desktop's persistence, notices, and duration formatting.
const agentPanel = "/geefox-orchestrator/src/components/agent/AgentCopilotPanel.tsx";
const workflowOperation = "const result = onWorkflowOperation(evt.operation);";
const agentSettingsSaved = "setSettingsDraft(null);\n    } catch (error) {";
const serverKeyState = "const [hasServerKey, setHasServerKey] = useState(false);";
const serverKeyUpdate = "setHasServerKey(Boolean(d.hasApiKey));";
const agentKeyField = /<div>\s*<label htmlFor="llm-key"[\s\S]*?<\/label>\s*<Input\.Password[\s\S]*?\/>\s*<\/div>/;
const durationDisplays = [
  [agentPanel, "${Math.round(report.durationMs)} ms", "${formatDuration(report.durationMs)}"],
  ["/geefox-orchestrator/src/components/canvas/NodeCards.tsx", "`${Math.round(duration)} ms`", "formatDuration(duration)"],
  ["/geefox-orchestrator/src/components/debugger/LiveDebugDock.tsx", 'Math.round(step.durationMs) + " ms"', "formatDuration(step.durationMs)"],
] as const;

const prebootLogoPath = path.resolve(__dirname, "src/assets/preboot-logo.png");
const prebootLogoTag = 'src="./preboot-logo.png"';

export default defineConfig({
  base: "./",
  plugins: [{
    name: "desktop-inline-preboot-logo",
    transformIndexHtml: {
      order: "pre",
      handler(html) {
        if (!html.includes(prebootLogoTag)) {
          throw new Error("Preboot logo tag not found in index.html. Update Desktop's inline plugin.");
        }
        const encoded = fs.readFileSync(prebootLogoPath).toString("base64");
        return html.replace(prebootLogoTag, `src="data:image/png;base64,${encoded}"`);
      },
    },
  }, {
    name: "desktop-agent-workflow-commit",
    enforce: "pre",
    transform(source, id) {
      const sourcePath = id.replaceAll("\\", "/");
      const duration = durationDisplays.find(([suffix]) => sourcePath.endsWith(suffix));
      if (duration) {
        const [, original, replacement] = duration;
        if (!source.includes(original)) this.error("Core duration display changed. Update Desktop's adapter.");
        source = 'import { formatDuration } from "@desktop/formatDuration";\n' + source.replace(original, replacement);
      }
      if (!sourcePath.endsWith(agentPanel)) return duration ? source : undefined;
      if (!source.includes(workflowOperation)) this.error("Core Agent operation callback changed. Update Desktop's adapter.");
      if (!source.replaceAll("\r\n", "\n").includes(agentSettingsSaved)) this.error("Core Agent settings callback changed. Update Desktop's adapter.");
      if (!source.includes(serverKeyState) || source.split(serverKeyUpdate).length !== 3 || !agentKeyField.test(source)) {
        this.error("Core Agent API Key field changed. Update Desktop's adapter.");
      }
      return 'import { AgentApiKeyField, getAgentKeyPlaceholder } from "@desktop/AgentApiKeyField";\n' + source
        .replace(workflowOperation, "const result = await onWorkflowOperation(evt.operation);")
        .replace(/setSettingsDraft\(null\);\r?\n    \} catch \(error\) \{/, 'setSettingsDraft(null);\n      window.dispatchEvent(new Event("dscrawler:settings-saved"));\n    } catch (error) {')
        .replace(serverKeyState, serverKeyState + '\n  const [serverKey, setServerKey] = useState<{ baseUrl: string; apiKeyMasked: string } | null>(null);')
        .replaceAll(serverKeyUpdate, serverKeyUpdate + '\n        setServerKey(d.hasApiKey ? { baseUrl: d.baseUrl, apiKeyMasked: d.apiKeyMasked } : null);')
        .replace(agentKeyField, '<div className="desktop-agent-key-modal">\n'
          + '                <AgentApiKeyField id="llm-key" value={settingsDraft.apiKey} disabled={savingSettings}\n'
          + '                  placeholder={getAgentKeyPlaceholder(settingsDraft.baseUrl.trim(), serverKey)}\n'
          + '                  onChange={(apiKey) => setSettingsDraft({ ...settingsDraft, apiKey })} />\n'
          + '              </div>');
    },
  }, react(), tailwindcss()],
  publicDir: path.resolve(__dirname, "../geefox-orchestrator/public"),
  resolve: {
    dedupe: [
      "react",
      "react-dom",
      "zustand",
      "@arco-design/web-react",
      "lucide-react",
      "@flowgram.ai/free-layout-editor",
      "@flowgram.ai/free-container-plugin",
      "@flowgram.ai/minimap-plugin",
    ],
    alias: {
      "@": path.resolve(__dirname, "../geefox-orchestrator/src"),
      "@protocol": path.resolve(__dirname, "../protocol"),
      "@desktop": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    outDir: "dist-web",
    emptyOutDir: true,
  },
  server: {
    port: 5174,
    fs: {
      allow: [".."],
    },
    proxy: {
      "/api/actuator": {
        target: `http://127.0.0.1:${process.env.DSCRAWLER_DESKTOP_PORT || 8785}`,
        changeOrigin: true,
      },
      "/artifacts": {
        target: `http://127.0.0.1:${process.env.DSCRAWLER_DESKTOP_PORT || 8785}`,
        changeOrigin: true,
      },
      "/ws/actuator": {
        target: `ws://127.0.0.1:${process.env.DSCRAWLER_DESKTOP_PORT || 8785}`,
        ws: true,
      },
      "/api/agent": {
        target: `http://127.0.0.1:${process.env.DSCRAWLER_DESKTOP_PORT || 8785}`,
        changeOrigin: true,
      },
    },
  },
});
