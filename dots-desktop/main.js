const { app, BaseWindow, BrowserWindow, WebContentsView, ipcMain, session, shell, Tray, Menu, nativeImage, clipboard } = require("electron");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const RAIL_WIDTH = 66;
const CODEX_LB_URL = process.env.CODEX_LB_URL || "http://127.0.0.1:2455";
const CHATGPT_URL = "https://chatgpt.com/";
const STATE_DIR = path.join(os.homedir(), ".codex-lb");
const STATE_FILE = path.join(STATE_DIR, "dots-app-state.json");
const SLOT_PALETTE = ["#10b981", "#3b82f6", "#8b5cf6", "#f59e0b", "#ec4899", "#06b6d4", "#f97316"];

const CLEAN_CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

// Single-instance lock so clicking the Start Menu shortcut focuses the warm window in <20ms
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let win = null;
let railView = null;
let dashboardView = null;
let tray = null;
let isQuitting = false;
let latestOverviewAccounts = [];

const dotViews = new Map(); // slotKey -> WebContentsView
const unreadSlots = new Set(); // slotKeys whose title changed in background

function loadPersistedState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (Array.isArray(parsed.slots) && parsed.slots.length > 0) {
        return {
          slots: parsed.slots,
          activeTab: parsed.activeTab || parsed.slots[0].key,
          splitSecond: parsed.splitSecond || null,
          railCollapsed: Boolean(parsed.railCollapsed),
        };
      }
    }
  } catch {}
  return {
    slots: [
      { key: "1", name: "Dot 1", color: "#10b981" },
      { key: "2", name: "Dot 2", color: "#3b82f6" },
      { key: "3", name: "Dot 3", color: "#8b5cf6" },
      { key: "4", name: "Dot 4", color: "#f59e0b" },
    ],
    activeTab: "1",
    splitSecond: null, // null = single fullscreen focus, or slotKey for 2-way compare
    railCollapsed: false,
  };
}

let appState = loadPersistedState();

function savePersistedState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(appState, null, 2), "utf8");
  } catch {}
}

function broadcastState() {
  if (railView && !railView.webContents.isDestroyed()) {
    railView.webContents.send("dots:stateChanged", {
      ...appState,
      unread: Array.from(unreadSlots),
    });
  }
}

function createDotView(slotKey) {
  const partSession = session.fromPartition(`persist:codex-lb-dot-${slotKey}`);
  partSession.setUserAgent(CLEAN_CHROME_UA);

  const view = new WebContentsView({
    webPreferences: {
      session: partSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: true, // Keep idle Dots near 0% CPU
    },
  });

  view.webContents.setUserAgent(CLEAN_CHROME_UA);

  view.webContents.on("page-title-updated", () => {
    if (appState.activeTab !== slotKey && appState.splitSecond !== slotKey) {
      unreadSlots.add(slotKey);
      broadcastState();
    }
  });

  // Global keyboard shortcuts work even when focus is inside a ChatGPT view
  view.webContents.on("before-input-event", (event, input) => {
    if (handleGlobalShortcut(input)) {
      event.preventDefault();
    }
  });

  view.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const host = new URL(url).hostname;
      if (
        host.endsWith("chatgpt.com") ||
        host.endsWith("openai.com") ||
        host.endsWith("auth0.com") ||
        host.endsWith("google.com") ||
        host.endsWith("microsoftonline.com") ||
        host.endsWith("live.com") ||
        host.endsWith("apple.com")
      ) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: {
              session: partSession,
              contextIsolation: true,
              nodeIntegration: false,
              sandbox: true,
            },
          },
        };
      }
    } catch {}
    shell.openExternal(url);
    return { action: "deny" };
  });

  view.webContents.loadURL(CHATGPT_URL);
  dotViews.set(slotKey, view);
  return view;
}

function getOrCreateDashboardView() {
  if (!dashboardView) {
    dashboardView = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: true,
      },
    });
    dashboardView.webContents.on("before-input-event", (event, input) => {
      if (handleGlobalShortcut(input)) {
        event.preventDefault();
      }
    });
    dashboardView.webContents.loadURL(`${CODEX_LB_URL}/dashboard`);
  }
  return dashboardView;
}

function handleGlobalShortcut(input) {
  if (input.type !== "keyDown" || !input.control || input.alt) return false;
  if (input.key >= "1" && input.key <= "9") {
    const idx = parseInt(input.key, 10) - 1;
    if (appState.slots[idx]) {
      selectTab(appState.slots[idx].key);
      return true;
    }
  }
  if (input.key === "0") {
    selectTab("dashboard");
    return true;
  }
  if (input.key === "\\") {
    appState.railCollapsed = !appState.railCollapsed;
    savePersistedState();
    layoutViews();
    broadcastState();
    return true;
  }
  return false;
}

function selectTab(tabKey) {
  appState.activeTab = String(tabKey);
  if (appState.activeTab === "dashboard") {
    appState.splitSecond = null;
  } else {
    unreadSlots.delete(appState.activeTab);
    if (appState.splitSecond === appState.activeTab) {
      appState.splitSecond = null;
    }
  }
  savePersistedState();
  layoutViews();
  broadcastState();
}

function layoutViews() {
  if (!win) return;
  const [width, height] = win.getContentSize();
  const railW = appState.railCollapsed ? 0 : RAIL_WIDTH;
  const contentX = railW;
  const contentW = Math.max(200, width - railW);

  if (railW > 0) {
    if (!win.contentView.children.includes(railView)) {
      win.contentView.addChildView(railView);
    }
    railView.setBounds({ x: 0, y: 0, width: railW, height });
  } else {
    win.contentView.removeChildView(railView);
  }

  for (const v of dotViews.values()) {
    win.contentView.removeChildView(v);
  }
  if (dashboardView) {
    win.contentView.removeChildView(dashboardView);
  }

  if (appState.activeTab === "dashboard") {
    const dv = getOrCreateDashboardView();
    win.contentView.addChildView(dv);
    dv.setBounds({ x: contentX, y: 0, width: contentW, height });
    return;
  }

  // Lazy-create on first visit for fast boot & low initial RAM
  const primaryView = dotViews.get(appState.activeTab) || createDotView(appState.activeTab);

  if (appState.splitSecond && appState.splitSecond !== appState.activeTab) {
    const secondView = dotViews.get(appState.splitSecond) || createDotView(appState.splitSecond);
    const leftW = Math.floor(contentW / 2);
    const rightW = contentW - leftW;
    win.contentView.addChildView(primaryView);
    win.contentView.addChildView(secondView);
    primaryView.setBounds({ x: contentX, y: 0, width: leftW, height });
    secondView.setBounds({ x: contentX + leftW, y: 0, width: rightW, height });
  } else {
    win.contentView.addChildView(primaryView);
    primaryView.setBounds({ x: contentX, y: 0, width: contentW, height });
  }
}

function createTrayIcon() {
  // Crisp minimal 16x16 white-ring OpenAI Dot SVG icon encoded as data URL
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <rect width="32" height="32" rx="8" fill="#111111"/>
    <circle cx="16" cy="16" r="8" fill="none" stroke="#10b981" stroke-width="3"/>
    <circle cx="16" cy="16" r="3.5" fill="#ffffff"/>
  </svg>`;
  const dataUrl = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  const icon = nativeImage.createFromDataURL(dataUrl);
  tray = new Tray(icon);
  tray.setToolTip("OpenAI Dots ×4 — Codex LB");
  const menu = Menu.buildFromTemplate([
    { label: "Mostrar OpenAI Dots", click: () => showWindow() },
    { type: "separator" },
    ...appState.slots.map((s) => ({
      label: `${s.name} (Ctrl+${s.key})`,
      click: () => {
        showWindow();
        selectTab(s.key);
      },
    })),
    {
      label: "Codex LB Dashboard (Ctrl+0)",
      click: () => {
        showWindow();
        selectTab("dashboard");
      },
    },
    { type: "separator" },
    {
      label: "Salir completamente",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.on("click", () => showWindow());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BaseWindow({
    width: 1480,
    height: 920,
    minWidth: 920,
    minHeight: 600,
    title: "OpenAI Dots — Codex LB",
    backgroundColor: "#111111",
    autoHideMenuBar: true,
  });

  railView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  railView.webContents.on("before-input-event", (event, input) => {
    if (handleGlobalShortcut(input)) {
      event.preventDefault();
    }
  });
  win.contentView.addChildView(railView);
  railView.webContents.loadFile(path.join(__dirname, "rail.html"));

  // Only create active Dot immediately so startup is instantaneous (<300ms);
  // remaining Dots load cleanly on first click (and stay warm once opened).
  createDotView(appState.activeTab === "dashboard" ? "1" : appState.activeTab);

  win.on("resize", layoutViews);
  win.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });

  layoutViews();
  createTrayIcon();
}

ipcMain.handle("dots:getState", () => ({
  ...appState,
  unread: Array.from(unreadSlots),
  codexLbUrl: CODEX_LB_URL,
}));

ipcMain.handle("dots:selectTab", (_e, tab) => {
  selectTab(tab);
  return { ...appState, unread: Array.from(unreadSlots) };
});

ipcMain.handle("dots:toggleSplit", (_e, secondKey) => {
  if (appState.activeTab === "dashboard") {
    appState.activeTab = appState.slots[0]?.key || "1";
  }
  if (appState.splitSecond) {
    appState.splitSecond = null;
  } else {
    const fallback = appState.slots.find((s) => s.key !== appState.activeTab)?.key || null;
    appState.splitSecond = secondKey && secondKey !== appState.activeTab ? String(secondKey) : fallback;
  }
  if (appState.splitSecond) unreadSlots.delete(appState.splitSecond);
  savePersistedState();
  layoutViews();
  broadcastState();
  return { ...appState, unread: Array.from(unreadSlots) };
});

ipcMain.handle("dots:renameSlot", (_e, slotKey, newName) => {
  const clean = String(newName || "").trim().slice(0, 24);
  if (!clean) return appState;
  const slot = appState.slots.find((s) => s.key === String(slotKey));
  if (slot) {
    slot.name = clean;
    savePersistedState();
    broadcastState();
  }
  return { ...appState, unread: Array.from(unreadSlots) };
});

ipcMain.handle("dots:addSlot", () => {
  const nextNum = String(appState.slots.length + 1);
  const palette = ["#10b981", "#3b82f6", "#8b5cf6", "#f59e0b", "#ec4899", "#06b6d4"];
  appState.slots.push({
    key: nextNum,
    name: `Dot ${nextNum}`,
    color: palette[(appState.slots.length) % palette.length],
  });
  savePersistedState();
  selectTab(nextNum);
  return { ...appState, unread: Array.from(unreadSlots) };
});

ipcMain.handle("dots:reloadActive", () => {
  if (appState.activeTab === "dashboard" && dashboardView) {
    dashboardView.webContents.reload();
  } else {
    dotViews.get(appState.activeTab)?.webContents.reload();
    if (appState.splitSecond) {
      dotViews.get(appState.splitSecond)?.webContents.reload();
    }
  }
  return true;
});

function shortSlotLabel(account, fallback) {
  const name = String(account?.displayName || account?.email || "").trim();
  if (!name) return fallback;
  const at = name.indexOf("@");
  return (at > 0 ? name.slice(0, at) : name).slice(0, 18);
}

function syncSlotsWithAccounts(accounts) {
  if (!Array.isArray(accounts) || accounts.length === 0) return false;
  latestOverviewAccounts = accounts;
  let changed = false;

  const byAccountId = new Map(accounts.map((a) => [a.accountId, a]));
  const boundIds = new Set(appState.slots.map((s) => s.accountId).filter(Boolean));

  // Bind any legacy un-bound slots to unbound accounts in order without discarding custom partitions
  for (const slot of appState.slots) {
    if (slot.accountId && !byAccountId.has(slot.accountId)) {
      slot.accountId = null;
      slot.email = null;
      changed = true;
    }
    if (!slot.accountId) {
      const nextAcc = accounts.find((a) => !boundIds.has(a.accountId));
      if (nextAcc) {
        slot.accountId = nextAcc.accountId;
        slot.email = nextAcc.email;
        if (/^Dot \d+$/i.test(slot.name || "")) {
          slot.name = shortSlotLabel(nextAcc, slot.name);
        }
        boundIds.add(nextAcc.accountId);
        changed = true;
      }
    } else {
      const matched = byAccountId.get(slot.accountId);
      if (matched) {
        if (slot.email !== matched.email) {
          slot.email = matched.email;
          changed = true;
        }
        if (/^Dot \d+$/i.test(slot.name || "")) {
          slot.name = shortSlotLabel(matched, slot.name);
          changed = true;
        }
      }
    }
  }

  // Append missing accounts from codex-lb so all 7+ accounts are visible
  const existingKeys = new Set(appState.slots.map((s) => String(s.key)));
  let nextNum = 1;
  for (const acc of accounts) {
    if (boundIds.has(acc.accountId)) continue;
    while (existingKeys.has(String(nextNum))) nextNum += 1;
    const key = String(nextNum);
    existingKeys.add(key);
    appState.slots.push({
      key,
      accountId: acc.accountId,
      email: acc.email,
      name: shortSlotLabel(acc, `Dot ${key}`),
      color: SLOT_PALETTE[(appState.slots.length) % SLOT_PALETTE.length],
    });
    boundIds.add(acc.accountId);
    changed = true;
  }

  if (changed) {
    savePersistedState();
    broadcastState();
  }
  return changed;
}

async function fetchOverviewPayload() {
  try {
    const res = await fetch(`${CODEX_LB_URL}/api/dashboard/overview?timeframe=7d`);
    if (!res.ok) return null;
    const payload = await res.json();
    if (payload && Array.isArray(payload.accounts)) {
      syncSlotsWithAccounts(payload.accounts);
    }
    return payload;
  } catch {
    return null;
  }
}

async function openReauthForSlot(slotKey) {
  const slot = appState.slots.find((s) => s.key === String(slotKey));
  if (!slot) return { ok: false, error: "Slot no encontrado" };
  if (!slot.accountId) {
    await fetchOverviewPayload();
  }
  if (slot.email) {
    clipboard.writeText(slot.email);
  }
  const body = slot.accountId
    ? { accountId: slot.accountId, forceMethod: "browser" }
    : { forceMethod: "browser" };
  const startRes = await fetch(`${CODEX_LB_URL}/api/oauth/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!startRes.ok) {
    return { ok: false, error: `HTTP ${startRes.status}` };
  }
  const started = await startRes.json();
  if (!started.authorizationUrl) {
    return { ok: false, error: "No authorizationUrl returned" };
  }

  const partSession = session.fromPartition(`persist:codex-lb-dot-${slot.key}`);
  partSession.setUserAgent(CLEAN_CHROME_UA);
  const authWin = new BrowserWindow({
    width: 560,
    height: 760,
    title: `Reconectar ${slot.email || slot.name} — codex-lb`,
    autoHideMenuBar: true,
    webPreferences: {
      session: partSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  authWin.webContents.setUserAgent(CLEAN_CHROME_UA);
  authWin.webContents.setWindowOpenHandler(({ url }) => ({
    action: "allow",
    overrideBrowserWindowOptions: {
      width: 540,
      height: 700,
      autoHideMenuBar: true,
      webPreferences: {
        session: partSession,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    },
  }));
  authWin.loadURL(started.authorizationUrl);

  const flowId = started.flowId;
  const poll = setInterval(async () => {
    if (authWin.isDestroyed()) {
      clearInterval(poll);
      return;
    }
    try {
      const stRes = await fetch(`${CODEX_LB_URL}/api/oauth/status?flowId=${encodeURIComponent(flowId || "")}`);
      if (!stRes.ok) return;
      const st = await stRes.json();
      if (st.status === "success") {
        clearInterval(poll);
        await fetch(`${CODEX_LB_URL}/api/oauth/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ flowId }),
        });
        await fetchOverviewPayload();
        dotViews.get(slot.key)?.webContents.reload();
        if (!authWin.isDestroyed()) authWin.close();
      } else if (st.status === "error") {
        clearInterval(poll);
      }
    } catch {}
  }, 1500);
  authWin.on("closed", () => clearInterval(poll));
  return { ok: true, email: slot.email || slot.name };
}

ipcMain.handle("dots:fetchOverview", fetchOverviewPayload);
ipcMain.handle("dots:syncAccounts", async () => {
  await fetchOverviewPayload();
  return { ...appState, unread: Array.from(unreadSlots), accounts: latestOverviewAccounts };
});
function launchLocalCodexDot(slotKey) {
  const idx = appState.slots.findIndex((s) => s.key === String(slotKey));
  if (idx < 0) return false;
  const scriptPath = path.resolve(__dirname, "..", "scripts", "launch-local-codex-dots.ps1");
  if (!fs.existsSync(scriptPath)) return false;
  spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-LaunchSlot", String(idx + 1)], {
    detached: true,
    stdio: "ignore",
  }).unref();
  return true;
}

ipcMain.handle("dots:reauthSlot", async (_e, slotKey) => openReauthForSlot(slotKey));
ipcMain.handle("dots:launchLocalSlot", (_e, slotKey) => launchLocalCodexDot(slotKey));
ipcMain.handle("dots:showSlotMenu", (_e, slotKey) => {
  const slot = appState.slots.find((s) => s.key === String(slotKey));
  if (!slot || !win) return false;
  const menu = Menu.buildFromTemplate([
    { label: `${slot.name}${slot.email ? ` (${slot.email})` : ""}`, enabled: false },
    { type: "separator" },
    {
      label: "Abrir como Dot Local en PC (ChatGPT.exe)",
      click: () => {
        launchLocalCodexDot(slot.key);
      },
    },
    {
      label: "Reconectar OAuth en codex-lb",
      click: () => {
        openReauthForSlot(slot.key);
      },
    },
    ...(slot.email
      ? [
          {
            label: "Copiar correo al portapapeles",
            click: () => clipboard.writeText(slot.email),
          },
        ]
      : []),
    {
      label: "Comparar en vista dividida",
      click: () => {
        if (appState.activeTab === "dashboard") {
          appState.activeTab = appState.slots[0]?.key || "1";
        }
        if (slot.key !== appState.activeTab) {
          appState.splitSecond = appState.splitSecond === slot.key ? null : slot.key;
          savePersistedState();
          layoutViews();
          broadcastState();
        }
      },
    },
    {
      label: "Recargar este Dot",
      click: () => dotViews.get(slot.key)?.webContents.reload(),
    },
  ]);
  menu.popup({ window: win });
  return true;
});
ipcMain.handle("dots:start5hTimers", async () => {
  try {
    const res = await fetch(`${CODEX_LB_URL}/api/accounts/start-5h-timers`, { method: "POST" });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const data = await res.json();
    await fetchOverviewPayload();
    return { ok: true, ...data };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

app.on("second-instance", () => showWindow());
app.whenReady().then(async () => {
  await fetchOverviewPayload();
  createWindow();
});
app.on("window-all-closed", () => {
  if (isQuitting) app.quit();
});
