const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dotsShell", {
  getState: () => ipcRenderer.invoke("dots:getState"),
  selectTab: (tab) => ipcRenderer.invoke("dots:selectTab", tab),
  toggleSplit: (secondKey) => ipcRenderer.invoke("dots:toggleSplit", secondKey),
  renameSlot: (slotKey, name) => ipcRenderer.invoke("dots:renameSlot", slotKey, name),
  addSlot: () => ipcRenderer.invoke("dots:addSlot"),
  reloadActive: () => ipcRenderer.invoke("dots:reloadActive"),
  fetchOverview: () => ipcRenderer.invoke("dots:fetchOverview"),
  onStateChanged: (cb) => ipcRenderer.on("dots:stateChanged", (_e, st) => cb(st)),
});
