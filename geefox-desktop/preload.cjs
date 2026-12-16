const { contextBridge, ipcRenderer } = require("electron");

let latestShutdownProgress = null;
const shutdownListeners = new Set();

ipcRenderer.on("dscrawler:shutdown-progress", (_event, payload) => {
  latestShutdownProgress = payload;
  for (const listener of shutdownListeners) {
    listener(payload);
  }
});

contextBridge.exposeInMainWorld("dsCrawlerDesktop", {
  isElectron: true,
  platform: process.platform,
  getBackendPort: () => ipcRenderer.sendSync("dscrawler:backend-port"),
  getBackendToken: () => ipcRenderer.sendSync("dscrawler:backend-token"),
  confirmAction: (payload) => ipcRenderer.invoke("dscrawler:confirm-dialog", payload),
  getSystemLocale: () => ipcRenderer.sendSync("dscrawler:system-locale"),
  setCloseBehavior: (behavior) => ipcRenderer.send("dscrawler:close-behavior", behavior),
  setGpuAcceleration: (enabled) => ipcRenderer.send("dscrawler:gpu-acceleration", enabled),
  setLanguage: (lang) => ipcRenderer.send("dscrawler:language", lang),
  setLaunchOnStartup: (enabled) => ipcRenderer.invoke("dscrawler:set-launch-on-startup", enabled),
  notifySplashPainted: () => ipcRenderer.send("dscrawler:splash-painted"),
  notifyShutdownPainted: () => ipcRenderer.send("dscrawler:shutdown-painted"),
  onShutdownProgress: (listener) => {
    if (typeof listener !== "function") return () => {};
    shutdownListeners.add(listener);
    if (latestShutdownProgress) listener(latestShutdownProgress);
    return () => {
      shutdownListeners.delete(listener);
    };
  },
  minimize: () => ipcRenderer.send("dscrawler:window-minimize"),
  toggleMaximize: () => ipcRenderer.send("dscrawler:window-toggle-maximize"),
  close: () => ipcRenderer.send("dscrawler:window-close"),
  chooseDataDirectory: () => ipcRenderer.invoke("dscrawler:choose-data-directory"),
  checkDataDirectory: (id) => ipcRenderer.invoke("dscrawler:check-data-directory", id),
  migrateDataDirectory: (id) => ipcRenderer.invoke("dscrawler:migrate-data-directory", id),
  chooseBrowserExecutable: (defaultPath) => ipcRenderer.invoke("dscrawler:choose-browser-executable", defaultPath),
  chooseBrowserProfileDirectory: (defaultPath) => ipcRenderer.invoke("dscrawler:choose-browser-profile-dir", defaultPath),
  openExternalUrl: (url) => ipcRenderer.invoke("dscrawler:open-external-url", url),
  readTemplateCommunityIndex: () => ipcRenderer.invoke("dscrawler:template-community-index"),
  downloadCommunityTemplate: (id, digest) => ipcRenderer.invoke("dscrawler:template-community-download", id, digest),
  templateSharing: {
    status: () => ipcRenderer.invoke("dscrawler:template-share-status"),
    history: () => ipcRenderer.invoke("dscrawler:template-share-history"),
    refreshHistory: () => ipcRenderer.invoke("dscrawler:template-share-refreshHistory"),
    updateTargets: (workflow) => ipcRenderer.invoke("dscrawler:template-share-updateTargets", workflow),
    loadUpdate: (id) => ipcRenderer.invoke("dscrawler:template-share-loadUpdate", id),
    authorize: (zh) => ipcRenderer.invoke("dscrawler:template-share-authorize", zh),
    cancelAuthorization: () => ipcRenderer.invoke("dscrawler:template-share-cancelAuthorization"),
    disconnect: () => ipcRenderer.invoke("dscrawler:template-share-disconnect"),
    prepare: (draft) => ipcRenderer.invoke("dscrawler:template-share-prepare", draft),
    submit: (id, login) => ipcRenderer.invoke("dscrawler:template-share-submit", id, login),
    discard: (id) => ipcRenderer.invoke("dscrawler:template-share-discard", id),
  },
  getUpdateRuntime: () => ipcRenderer.invoke("dscrawler:get-update-runtime"),
  installUpdate: (payload) => ipcRenderer.invoke("dscrawler:install-update", payload),
  revealFile: (filePath) => ipcRenderer.invoke("dscrawler:reveal-file", filePath),
  openExtensionFolder: () => ipcRenderer.invoke("dscrawler:open-extension-folder"),

});
