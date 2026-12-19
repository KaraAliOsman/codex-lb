const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dotsStudio", {
  getSnapshot: () => ipcRenderer.invoke("studio:getSnapshot"),
  launchDot: (email) => ipcRenderer.invoke("studio:launchDot", email),
  launchAll: () => ipcRenderer.invoke("studio:launchAll"),
  stopDot: (email) => ipcRenderer.invoke("studio:stopDot", email),
  syncConnectors: () => ipcRenderer.invoke("studio:syncConnectors"),
  togglePoolMode: (email) => ipcRenderer.invoke("studio:togglePoolMode", email),
  updateMeta: (email, patch) => ipcRenderer.invoke("studio:updateMeta", email, patch),
  start5hTimers: () => ipcRenderer.invoke("studio:start5hTimers"),
  startCodexLb: () => ipcRenderer.invoke("studio:startCodexLb"),
  reauthAccount: (accountId, email) => ipcRenderer.invoke("studio:reauthAccount", accountId, email),
  openExternal: (url) => ipcRenderer.invoke("studio:openExternal", url),
  copyText: (text) => ipcRenderer.invoke("studio:copyText", text),
});
