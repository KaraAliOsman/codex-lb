const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const { spawn, execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CODEX_LB_URL = process.env.CODEX_LB_URL || "http://127.0.0.1:2455";
const QUAD_ROOT = path.join(os.homedir(), ".codex-quad");
const DEFAULT_CWD = path.join(os.homedir(), "Downloads");
const SLOT_IDS = ["1", "2", "3", "4"];

// Resolve codex executable cleanly on Windows
function resolveCodexCmd() {
  const npmBin = path.join(process.env.APPDATA || "", "npm", "codex.cmd");
  if (fs.existsSync(npmBin)) return npmBin;
  return "codex.cmd";
}
const CODEX_BIN = resolveCodexCmd();

let win = null;
const activeProcs = new Map(); // slotId -> ChildProcess
const slotState = new Map(); // slotId -> { cwd, threadId, usePool, loggedIn, accountHint, running }

function slotHome(slotId) {
  const dir = path.join(QUAD_ROOT, `codex-${slotId}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeSlotConfig(slotId, usePool) {
  const home = slotHome(slotId);
  const cfgPath = path.join(home, "config.toml");
  if (usePool) {
    const content = [
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "high"',
      'model_provider = "codex-lb"',
      "",
      "[model_providers.codex-lb]",
      'name = "openai"',
      `base_url = "${CODEX_LB_URL}/backend-api/codex"`,
      `model_catalog_url = "${CODEX_LB_URL}/backend-api/codex/models"`,
      'wire_api = "responses"',
      'env_key = "CODEX_LB_API_KEY"',
      "supports_websockets = true",
      "supports_standalone_web_search = true",
      "requires_openai_auth = true",
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, content, "utf8");
  } else {
    const content = [
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      'model_reasoning_effort = "high"',
      "",
    ].join("\n");
    fs.writeFileSync(cfgPath, content, "utf8");
  }
}

function readSlotUsePool(slotId) {
  const cfgPath = path.join(slotHome(slotId), "config.toml");
  if (!fs.existsSync(cfgPath)) {
    writeSlotConfig(slotId, false);
    return false;
  }
  try {
    return fs.readFileSync(cfgPath, "utf8").includes('model_provider = "codex-lb"');
  } catch {
    return false;
  }
}

function checkSlotLogin(slotId) {
  return new Promise((resolve) => {
    const home = slotHome(slotId);
    const authFile = path.join(home, "auth.json");
    if (!fs.existsSync(authFile)) {
      resolve({ loggedIn: false, accountHint: "Sin sesión" });
      return;
    }
    execFile(
      "cmd.exe",
      ["/c", CODEX_BIN, "login", "status"],
      { env: { ...process.env, CODEX_HOME: home }, timeout: 8000 },
      (err, stdout, stderr) => {
        const out = `${stdout || ""} ${stderr || ""}`.trim();
        const ok = !err && /logged in/i.test(out);
        resolve({
          loggedIn: ok,
          accountHint: ok ? out.replace(/\s+/g, " ").slice(0, 60) : "Sin sesión",
        });
      },
    );
  });
}

function emit(channel, payload) {
  if (win && !win.isDestroyed()) {
    win.webContents.send(channel, payload);
  }
}

async function initSlots() {
  for (const id of SLOT_IDS) {
    const usePool = readSlotUsePool(id);
    const login = await checkSlotLogin(id);
    slotState.set(id, {
      id,
      home: slotHome(id),
      cwd: DEFAULT_CWD,
      threadId: null,
      usePool,
      loggedIn: login.loggedIn,
      accountHint: login.accountHint,
      running: false,
    });
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1520,
    height: 940,
    minWidth: 980,
    minHeight: 640,
    title: "Codex Quad — 4 Codexes Aislados",
    backgroundColor: "#0d0d0d",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, "index.html"));
}

ipcMain.handle("quad:getState", async () => {
  const list = [];
  for (const id of SLOT_IDS) {
    const st = slotState.get(id);
    const login = await checkSlotLogin(id);
    st.loggedIn = login.loggedIn;
    st.accountHint = login.accountHint;
    list.push({ ...st });
  }
  return list;
});

ipcMain.handle("quad:login", async (_e, slotId) => {
  const st = slotState.get(String(slotId));
  if (!st) return { ok: false, error: "Slot inválido" };

  return new Promise((resolve) => {
    const child = spawn("cmd.exe", ["/c", CODEX_BIN, "login"], {
      env: { ...process.env, CODEX_HOME: st.home },
      windowsHide: true,
    });
    let output = "";
    child.stdout.on("data", (d) => {
      output += d.toString();
      emit("quad:loginLog", { slotId: st.id, text: d.toString() });
    });
    child.stderr.on("data", (d) => {
      output += d.toString();
      emit("quad:loginLog", { slotId: st.id, text: d.toString() });
    });
    child.on("close", async (code) => {
      const login = await checkSlotLogin(st.id);
      st.loggedIn = login.loggedIn;
      st.accountHint = login.accountHint;
      emit("quad:slotUpdated", { ...st });
      resolve({ ok: code === 0 && login.loggedIn, output, ...st });
    });
  });
});

ipcMain.handle("quad:togglePool", async (_e, slotId, usePool) => {
  const st = slotState.get(String(slotId));
  if (!st) return null;
  writeSlotConfig(st.id, Boolean(usePool));
  st.usePool = Boolean(usePool);
  st.threadId = null;
  emit("quad:slotUpdated", { ...st });
  return { ...st };
});

ipcMain.handle("quad:pickFolder", async (_e, slotId) => {
  const st = slotState.get(String(slotId));
  if (!st || !win) return null;
  const res = await dialog.showOpenDialog(win, {
    defaultPath: st.cwd,
    properties: ["openDirectory"],
  });
  if (!res.canceled && res.filePaths[0]) {
    st.cwd = res.filePaths[0];
    emit("quad:slotUpdated", { ...st });
  }
  return { ...st };
});

ipcMain.handle("quad:newThread", (_e, slotId) => {
  const st = slotState.get(String(slotId));
  if (!st) return null;
  st.threadId = null;
  emit("quad:slotUpdated", { ...st });
  return { ...st };
});

ipcMain.handle("quad:stop", (_e, slotId) => {
  const proc = activeProcs.get(String(slotId));
  if (proc && proc.pid) {
    spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true });
    activeProcs.delete(String(slotId));
  }
  const st = slotState.get(String(slotId));
  if (st) {
    st.running = false;
    emit("quad:slotUpdated", { ...st });
  }
  return true;
});

ipcMain.handle("quad:send", (_e, slotId, prompt) => {
  const st = slotState.get(String(slotId));
  if (!st) return { ok: false, error: "Slot inválido" };
  if (st.running) return { ok: false, error: "Este Codex ya está ejecutando una tarea" };

  const args = st.threadId
    ? [
        "/c",
        CODEX_BIN,
        "exec",
        "resume",
        st.threadId,
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
        "-",
      ]
    : [
        "/c",
        CODEX_BIN,
        "exec",
        "--json",
        "--dangerously-bypass-approvals-and-sandbox",
        "-C",
        st.cwd,
        "-",
      ];

  st.running = true;
  emit("quad:slotUpdated", { ...st });

  const child = spawn("cmd.exe", args, {
    cwd: st.cwd,
    env: { ...process.env, CODEX_HOME: st.home },
    windowsHide: true,
  });
  activeProcs.set(st.id, child);

  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const evt = JSON.parse(trimmed);
        if (evt.type === "thread.started" && evt.thread_id) {
          st.threadId = evt.thread_id;
          emit("quad:slotUpdated", { ...st });
        }
        emit("quad:event", { slotId: st.id, event: evt });
      } catch {
        emit("quad:event", { slotId: st.id, event: { type: "raw", text: trimmed } });
      }
    }
  });

  child.stderr.on("data", (chunk) => {
    const txt = chunk.toString("utf8").trim();
    if (txt) {
      emit("quad:event", { slotId: st.id, event: { type: "stderr", text: txt } });
    }
  });

  child.on("close", (code) => {
    activeProcs.delete(st.id);
    st.running = false;
    emit("quad:slotUpdated", { ...st });
    emit("quad:done", { slotId: st.id, code });
  });

  child.stdin.write(String(prompt));
  child.stdin.end();
  return { ok: true };
});

ipcMain.handle("quad:fetchQuotas", async () => {
  try {
    const res = await fetch(`${CODEX_LB_URL}/api/dashboard/overview?timeframe=7d`);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
});

app.whenReady().then(async () => {
  await initSlots();
  createWindow();
});

app.on("before-quit", () => {
  for (const proc of activeProcs.values()) {
    if (proc && proc.pid) {
      try {
        spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { windowsHide: true });
      } catch {}
    }
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
