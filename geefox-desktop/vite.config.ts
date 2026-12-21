import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import fs from "node:fs";
import path from "node:path";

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
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, "/");
          if (!normalized.includes("/node_modules/")) return;
          if (normalized.includes("/node_modules/@flowgram.ai/")) return "vendor-flowgram";
          if (normalized.includes("/node_modules/@arco-design/")) return "vendor-arco";
          if (normalized.includes("/node_modules/lucide-react/")) return "vendor-lucide";
          if (/\/node_modules\/(react|react-dom|scheduler|use-sync-external-store)\//.test(normalized)) {
            return "vendor-react";
          }
        },
      },
    },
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
