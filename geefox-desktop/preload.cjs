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
  readTemplateCommunityIndex: (sourceId) => ipcRenderer.invoke("dscrawler:template-community-index", sourceId),
  downloadCommunityTemplate: (id, digest, sourceId) => ipcRenderer.invoke("dscrawler:template-community-download", id, digest, sourceId),
  templateSources: {
    list: () => ipcRenderer.invoke("dscrawler:template-sources-list"),
    setActive: (sourceId) => ipcRenderer.invoke("dscrawler:template-sources-set-active", sourceId),
    save: (input) => ipcRenderer.invoke("dscrawler:template-sources-save", input),
    remove: (sourceId) => ipcRenderer.invoke("dscrawler:template-sources-remove", sourceId),
    inspect: (repoInput, branch) => ipcRenderer.invoke("dscrawler:template-sources-inspect", repoInput, branch),
  },
  templateSharing: {
    status: () => ipcRenderer.invoke("dscrawler:template-share-status"),
    history: (sourceId) => ipcRenderer.invoke("dscrawler:template-share-history", sourceId),
    refreshHistory: (sourceId) => ipcRenderer.invoke("dscrawler:template-share-refreshHistory", sourceId),
    updateTargets: (workflow, sourceId) => ipcRenderer.invoke("dscrawler:template-share-updateTargets", workflow, sourceId),
    loadUpdate: (id, sourceId) => ipcRenderer.invoke("dscrawler:template-share-loadUpdate", id, sourceId),
    repoCapabilities: (sourceId) => ipcRenderer.invoke("dscrawler:template-share-repoCapabilities", sourceId),
    authorize: (zh) => ipcRenderer.invoke("dscrawler:template-share-authorize", zh),
    cancelAuthorization: () => ipcRenderer.invoke("dscrawler:template-share-cancelAuthorization"),
    disconnect: () => ipcRenderer.invoke("dscrawler:template-share-disconnect"),
    prepare: (draft) => ipcRenderer.invoke("dscrawler:template-share-prepare", draft),
    submit: (id, login, options) => ipcRenderer.invoke("dscrawler:template-share-submit", id, login, options),
    discard: (id) => ipcRenderer.invoke("dscrawler:template-share-discard", id),
  },
  getUpdateRuntime: () => ipcRenderer.invoke("dscrawler:get-update-runtime"),
  installUpdate: (payload) => ipcRenderer.invoke("dscrawler:install-update", payload),
  revealFile: (filePath) => ipcRenderer.invoke("dscrawler:reveal-file", filePath),
  openExtensionFolder: () => ipcRenderer.invoke("dscrawler:open-extension-folder"),

});
