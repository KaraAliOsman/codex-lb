const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("dotsShell", {
  getState: () => ipcRenderer.invoke("dots:getState"),
  selectTab: (tab) => ipcRenderer.invoke("dots:selectTab", tab),
  toggleSplit: (secondKey) => ipcRenderer.invoke("dots:toggleSplit", secondKey),
  renameSlot: (slotKey, name) => ipcRenderer.invoke("dots:renameSlot", slotKey, name),
  addSlot: () => ipcRenderer.invoke("dots:addSlot"),
  reloadActive: () => ipcRenderer.invoke("dots:reloadActive"),
  fetchOverview: () => ipcRenderer.invoke("dots:fetchOverview"),
  syncAccounts: () => ipcRenderer.invoke("dots:syncAccounts"),
  reauthSlot: (slotKey) => ipcRenderer.invoke("dots:reauthSlot", slotKey),
  launchLocalSlot: (slotKey) => ipcRenderer.invoke("dots:launchLocalSlot", slotKey),
  showSlotMenu: (slotKey) => ipcRenderer.invoke("dots:showSlotMenu", slotKey),
  start5hTimers: () => ipcRenderer.invoke("dots:start5hTimers"),
  onStateChanged: (cb) => ipcRenderer.on("dots:stateChanged", (_e, st) => cb(st)),
});
