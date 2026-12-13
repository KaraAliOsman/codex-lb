const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("codexQuad", {
  getState: () => ipcRenderer.invoke("quad:getState"),
  saveShared: (cfg) => ipcRenderer.invoke("quad:saveShared", cfg),
  importMcps: () => ipcRenderer.invoke("quad:importMcps"),
  newThread: (slotId) => ipcRenderer.invoke("quad:newThread", slotId),
  send: (slotId, prompt) => ipcRenderer.invoke("quad:send", slotId, prompt),
  stop: (slotId) => ipcRenderer.invoke("quad:stop", slotId),
  fetchQuotas: () => ipcRenderer.invoke("quad:fetchQuotas"),
  onEvent: (cb) => ipcRenderer.on("quad:event", (_e, data) => cb(data)),
  onDone: (cb) => ipcRenderer.on("quad:done", (_e, data) => cb(data)),
  onSlotUpdated: (cb) => ipcRenderer.on("quad:slotUpdated", (_e, data) => cb(data)),
  onSharedUpdated: (cb) => ipcRenderer.on("quad:sharedUpdated", (_e, data) => cb(data)),
});
