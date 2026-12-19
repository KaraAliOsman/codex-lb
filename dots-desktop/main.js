const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, clipboard, shell } = require("electron");
const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CODEX_LB_URL = process.env.CODEX_LB_URL || "http://127.0.0.1:2455";
const HOME_DIR = os.homedir();
const SOURCE_CODEX_HOME = path.join(HOME_DIR, ".codex");
const STATE_DIR = path.join(HOME_DIR, ".codex-lb");
const PROFILES_ROOT = path.join(STATE_DIR, "codex-profiles");
const STUDIO_STATE_FILE = path.join(STATE_DIR, "dots-studio-state.json");
const DESKTOP_EXE = path.join(
  process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local"),
  "Microsoft",
  "WindowsApps",
  "chatgpt-desktop.exe"
);

const PALETTE = ["#10b981", "#3b82f6", "#8b5cf6", "#f59e0b", "#ec4899", "#06b6d4", "#f97316"];

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let win = null;
let tray = null;
let isQuitting = false;

function loadStudioState() {
  try {
    if (fs.existsSync(STUDIO_STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STUDIO_STATE_FILE, "utf8"));
      if (parsed && typeof parsed === "object") {
        return {
          metaByEmail: parsed.metaByEmail || {},
          cachedAccounts: Array.isArray(parsed.cachedAccounts) ? parsed.cachedAccounts : [],
          lastConnectorSyncAt: parsed.lastConnectorSyncAt || null,
        };
      }
    }
  } catch {}
  return { metaByEmail: {}, cachedAccounts: [], lastConnectorSyncAt: null };
}

let cachedCodexLbApiKey = process.env.CODEX_LB_API_KEY || null;

function resolveCodexLbApiKey() {
  if (cachedCodexLbApiKey) return Promise.resolve(cachedCodexLbApiKey);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "$v = [Environment]::GetEnvironmentVariable('CODEX_LB_API_KEY','User'); if (-not $v) { $v = [Environment]::GetEnvironmentVariable('CODEX_LB_API_KEY','Machine') }; $v",
      ],
      { timeout: 3000 },
      (_err, stdout) => {
        const val = String(stdout || "").trim();
        if (val) cachedCodexLbApiKey = val;
        resolve(cachedCodexLbApiKey || "");
      }
    );
  });
}

function readSourceModel() {
  try {
    const srcCfg = path.join(SOURCE_CODEX_HOME, "config.toml");
    if (fs.existsSync(srcCfg)) {
      const m = fs.readFileSync(srcCfg, "utf8").match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m && m[1]) return m[1];
    }
  } catch {}
  return "gpt-6.3-astra";
}

let studioState = loadStudioState();

function saveStudioState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STUDIO_STATE_FILE, JSON.stringify(studioState, null, 2), "utf8");
  } catch {}
}

function profileFolderName(email) {
  const prefix = String(email || "dot").split("@")[0].replace(/[^a-zA-Z0-9_-]/g, "_") || "dot";
  return `dot-${prefix}`;
}

function profilePaths(email) {
  const baseDir = path.join(PROFILES_ROOT, profileFolderName(email));
  return {
    baseDir,
    codexHome: path.join(baseDir, "codex-home"),
    userData: path.join(baseDir, "user-data"),
  };
}

function extractReusableConfigSections(srcCfgPath) {
  if (!fs.existsSync(srcCfgPath)) return "";
  const lines = fs.readFileSync(srcCfgPath, "utf8").split(/\r?\n/);
  const out = [];
  let keep = false;

  for (const line of lines) {
    const t = line.trim();
    const match = t.match(/^\[([^\]]+)\]$/);
    if (match) {
      const sec = match[1].trim();
      keep =
        sec === "features" ||
        sec === "windows" ||
        (sec.startsWith("mcp_servers.") && !sec.startsWith("mcp_servers.node_repl")) ||
        (sec.startsWith("plugins.") && sec.includes("@openai-curated"));
      if (keep) {
        out.push("", line);
      }
      continue;
    }
    if (keep) out.push(line);
  }
  return out.join("\n").trim();
}

function extractLocalGeneratedSections(dstCfgPath) {
  if (!fs.existsSync(dstCfgPath)) return "";
  const lines = fs.readFileSync(dstCfgPath, "utf8").split(/\r?\n/);
  const out = [];
  let keep = false;

  for (const line of lines) {
    const t = line.trim();
    const match = t.match(/^\[([^\]]+)\]$/);
    if (match) {
      const sec = match[1].trim();
      keep =
        (sec.startsWith("plugins.") && !sec.includes("@openai-curated")) ||
        sec.startsWith("marketplaces.") ||
        sec.startsWith("mcp_servers.node_repl") ||
        sec.startsWith("desktop") ||
        sec.startsWith("projects.") ||
        sec.startsWith("hooks.") ||
        sec === "tui";
      if (keep) {
        out.push("", line);
      }
      continue;
    }
    if (keep) out.push(line);
  }
  return out.join("\n").trim();
}

function copyDirRecursive(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, { recursive: true, force: true });
}

function inspectSourceConnectors() {
  const srcCfg = path.join(SOURCE_CODEX_HOME, "config.toml");
  const mcpServers = [];
  const enabledPlugins = [];
  if (fs.existsSync(srcCfg)) {
    const lines = fs.readFileSync(srcCfg, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      const mcp = t.match(/^\[mcp_servers\.([^\.\]]+)\]$/);
      if (mcp && mcp[1] !== "node_repl") {
        mcpServers.push(mcp[1]);
      }
      const plg = t.match(/^\[plugins\."([^"]+)"\]$/);
      if (plg && !plg[1].endsWith("@openai-bundled") && !plg[1].endsWith("@openai-primary-runtime")) {
        enabledPlugins.push(plg[1]);
      }
    }
  }

  const remoteApps = [];
  const remoteDir = path.join(SOURCE_CODEX_HOME, "plugins", "cache", "openai-curated-remote");
  if (fs.existsSync(remoteDir)) {
    for (const entry of fs.readdirSync(remoteDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      let label = entry.name;
      try {
        const subdirs = fs
          .readdirSync(path.join(remoteDir, entry.name), { withFileTypes: true })
          .filter((d) => d.isDirectory());
        for (const sub of subdirs) {
          const pjson = path.join(remoteDir, entry.name, sub.name, ".codex-plugin", "plugin.json");
          const mjson = path.join(remoteDir, entry.name, sub.name, ".mcp.json");
          const mjson2 = path.join(remoteDir, entry.name, sub.name, "mcp.json");
          const chosenMcp = fs.existsSync(mjson) ? mjson : fs.existsSync(mjson2) ? mjson2 : null;
          if (chosenMcp) {
            const parsedMcp = JSON.parse(fs.readFileSync(chosenMcp, "utf8"));
            const keys = Object.keys(parsedMcp.mcpServers || {});
            if (keys.length > 0) label = keys[0];
          } else if (fs.existsSync(pjson)) {
            const parsedP = JSON.parse(fs.readFileSync(pjson, "utf8"));
            if (parsedP.name) label = parsedP.name;
          }
        }
      } catch {}
      remoteApps.push(label);
    }
  }

  const credentialKeys = [];
  const credsPath = path.join(SOURCE_CODEX_HOME, ".credentials.json");
  if (fs.existsSync(credsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          credentialKeys.push((v && v.server_name) || k.split("|")[0]);
        }
      }
    } catch {}
  }

  return {
    sourceAccount: "fim92783@proton.me",
    mcpServers: Array.from(new Set(mcpServers)),
    enabledPlugins: Array.from(new Set(enabledPlugins)),
    remoteApps: Array.from(new Set(remoteApps)),
    credentialKeys: Array.from(new Set(credentialKeys)),
  };
}

function readPoolMode(codexHome) {
  const cfgPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(cfgPath)) return false;
  try {
    return /model_provider\s*=\s*"codex-lb"/.test(fs.readFileSync(cfgPath, "utf8"));
  } catch {
    return false;
  }
}

function syncConnectorsToProfile(email, { usePool = null } = {}) {
  const { codexHome, userData } = profilePaths(email);
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });

  const effectivePool = usePool === null ? readPoolMode(codexHome) : Boolean(usePool);

  // 1. Copy local skills, rules, AGENTS.md
  copyDirRecursive(path.join(SOURCE_CODEX_HOME, "skills"), path.join(codexHome, "skills"));
  copyDirRecursive(path.join(SOURCE_CODEX_HOME, "rules"), path.join(codexHome, "rules"));
  const agentsSrc = path.join(SOURCE_CODEX_HOME, "AGENTS.md");
  if (fs.existsSync(agentsSrc)) {
    fs.copyFileSync(agentsSrc, path.join(codexHome, "AGENTS.md"));
  }

  // 2. Clone curated & remote connector plugin caches from fim92783 (~/.codex)
  copyDirRecursive(
    path.join(SOURCE_CODEX_HOME, "plugins", "cache", "openai-curated"),
    path.join(codexHome, "plugins", "cache", "openai-curated")
  );
  copyDirRecursive(
    path.join(SOURCE_CODEX_HOME, "plugins", "cache", "openai-curated-remote"),
    path.join(codexHome, "plugins", "cache", "openai-curated-remote")
  );

  // 3. Merge MCP OAuth tokens (.credentials.json) without touching Codex auth.json
  const srcCreds = path.join(SOURCE_CODEX_HOME, ".credentials.json");
  const dstCreds = path.join(codexHome, ".credentials.json");
  if (fs.existsSync(srcCreds)) {
    try {
      const srcObj = JSON.parse(fs.readFileSync(srcCreds, "utf8"));
      let dstObj = {};
      if (fs.existsSync(dstCreds)) {
        try {
          dstObj = JSON.parse(fs.readFileSync(dstCreds, "utf8"));
        } catch {}
      }
      const merged = { ...dstObj, ...srcObj };
      fs.writeFileSync(dstCreds, JSON.stringify(merged, null, 2), "utf8");
    } catch {
      fs.copyFileSync(srcCreds, dstCreds);
    }
  }

  // 4. Rebuild config.toml keeping MCPs + curated plugins + local app-server sections
  const srcCfg = path.join(SOURCE_CODEX_HOME, "config.toml");
  const dstCfg = path.join(codexHome, "config.toml");
  const reusable = extractReusableConfigSections(srcCfg);
  const localSections = extractLocalGeneratedSections(dstCfg);

  const lines = [
    "# Sincronizado por Codex Dots Studio (aislado de ~/.codex)",
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    'model_reasoning_effort = "high"',
  ];
  if (effectivePool) {
    lines.push(`model = "${readSourceModel()}"`, 'model_provider = "codex-lb"');
  }
  if (reusable) lines.push("", reusable);
  if (effectivePool) {
    lines.push(
      "",
      "[model_providers.codex-lb]",
      'name = "openai"',
      `base_url = "${CODEX_LB_URL}/backend-api/codex"`,
      `model_catalog_url = "${CODEX_LB_URL}/backend-api/codex/models"`,
      'wire_api = "responses"',
      'env_key = "CODEX_LB_API_KEY"',
      "supports_websockets = true",
      "supports_standalone_web_search = true",
      "requires_openai_auth = true"
    );
  }
  if (localSections) lines.push("", localSections);

  fs.writeFileSync(dstCfg, lines.join("\r\n") + "\r\n", "utf8");
}

async function fetchAccountsFromLb() {
  try {
    const res = await fetch(`${CODEX_LB_URL}/api/dashboard/overview?timeframe=7d`);
    if (!res.ok) return { online: false, accounts: fallbackAccounts() };
    const data = await res.json();
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    if (accounts.length > 0) {
      studioState.cachedAccounts = accounts.map((a) => ({
        accountId: a.accountId,
        email: a.email,
        status: a.status,
        planType: a.planType || "plus",
      }));
      saveStudioState();
    }
    return { online: true, accounts };
  } catch {
    return { online: false, accounts: fallbackAccounts() };
  }
}

function fallbackAccounts() {
  if (Array.isArray(studioState.cachedAccounts) && studioState.cachedAccounts.length > 0) {
    return studioState.cachedAccounts;
  }
  const found = [];
  try {
    if (fs.existsSync(PROFILES_ROOT)) {
      for (const entry of fs.readdirSync(PROFILES_ROOT, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith("dot-")) continue;
        const codexHome = path.join(PROFILES_ROOT, entry.name, "codex-home");
        const authInfo = inspectProfileAuth(codexHome);
        const email = authInfo.loggedInEmail || `${entry.name.slice(4)}@local`;
        found.push({ accountId: entry.name, email, status: "offline", planType: "plus" });
      }
    }
  } catch {}
  return found;
}

function queryRunningLocalProfiles() {
  return new Promise((resolve) => {
    const ps = [
      "$procs = Get-CimInstance Win32_Process -Filter \"Name='ChatGPT.exe'\" -ErrorAction SilentlyContinue;",
      "$out = @();",
      "foreach ($p in $procs) {",
      "  if ($p.CommandLine -and $p.CommandLine -notlike '*--type=*') {",
      "    $out += [PSCustomObject]@{ pid = $p.ProcessId; cmd = $p.CommandLine };",
      "  }",
      "}",
      "$out | ConvertTo-Json -Compress",
    ].join(" ");
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 4500 }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) return resolve([]);
      try {
        const parsed = JSON.parse(stdout);
        return resolve(Array.isArray(parsed) ? parsed : [parsed]);
      } catch {
        return resolve([]);
      }
    });
  });
}

function decodeJwtEmail(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length < 2) return null;
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    return payload.email || (payload["https://api.openai.com/profile"] && payload["https://api.openai.com/profile"].email) || null;
  } catch {
    return null;
  }
}

function inspectProfileAuth(codexHome) {
  let loggedInEmail = null;
  let hasAuthFile = false;
  const authPath = path.join(codexHome, "auth.json");
  if (fs.existsSync(authPath)) {
    hasAuthFile = true;
    try {
      const data = JSON.parse(fs.readFileSync(authPath, "utf8"));
      const tokens = (data && data.tokens) || {};
      loggedInEmail = decodeJwtEmail(tokens.id_token) || decodeJwtEmail(tokens.access_token);
    } catch {}
  }

  let ownerSignedIn = false;
  const globalStatePath = path.join(codexHome, ".codex-global-state.json");
  if (fs.existsSync(globalStatePath)) {
    try {
      const gs = JSON.parse(fs.readFileSync(globalStatePath, "utf8"));
      const owner = gs && gs["electron-renderer-content-owner"];
      if (typeof owner === "string" && owner.length > 0 && owner !== "signed-out") {
        ownerSignedIn = true;
      }
    } catch {}
  }

  return {
    loggedIn: Boolean(hasAuthFile || ownerSignedIn),
    loggedInEmail,
  };
}

function focusWindowByUserDataDir(userDataDir) {
  return new Promise((resolve) => {
    const escaped = userDataDir.replace(/'/g, "''");
    const ps = [
      "Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class Win32Focus { public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam); [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam); [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid); [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); public static bool FocusForPid(uint targetPid) { IntPtr found = IntPtr.Zero; EnumWindows((hWnd, lParam) => { uint pid; GetWindowThreadProcessId(hWnd, out pid); if (pid == targetPid) { var sb = new StringBuilder(128); GetWindowText(hWnd, sb, 128); string t = sb.ToString(); if (t == \"ChatGPT\" || t.StartsWith(\"ChatGPT\") || t.StartsWith(\"Codex\")) { found = hWnd; return false; } } return true; }, IntPtr.Zero); if (found != IntPtr.Zero) { ShowWindowAsync(found, 5); ShowWindowAsync(found, 9); SetForegroundWindow(found); return true; } return false; } }';",
      `$procs = Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine -notlike '*--type=*' -and $_.CommandLine -like '*${escaped}*' };`,
      "$focused = $false;",
      "foreach ($c in $procs) {",
      "  if ([Win32Focus]::FocusForPid([uint32]$c.ProcessId)) { $focused = $true; break; }",
      "}",
      "if ($focused) { 'FOCUSED' } else { 'NOT_FOUND' }",
    ].join(" ");
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 6000 }, (_err, stdout) => {
      resolve(String(stdout || "").includes("FOCUSED"));
    });
  });
}

async function launchOrFocusDot(email) {
  if (!fs.existsSync(DESKTOP_EXE)) {
    return { ok: false, error: `No se encontró ${DESKTOP_EXE}` };
  }
  const { codexHome, userData } = profilePaths(email);
  if (!fs.existsSync(path.join(codexHome, "config.toml"))) {
    syncConnectorsToProfile(email);
  }
  const focused = await focusWindowByUserDataDir(userData);
  if (focused) {
    return { ok: true, action: "focused" };
  }
  clipboard.writeText(email);
  const apiKey = await resolveCodexLbApiKey();
  const childEnv = {
    ...process.env,
    CODEX_HOME: codexHome,
    CODEX_ELECTRON_USER_DATA_PATH: userData,
  };
  if (apiKey) childEnv.CODEX_LB_API_KEY = apiKey;
  const child = spawn(DESKTOP_EXE, [`--user-data-dir=${userData}`], {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child.unref();
  return { ok: true, action: "launched" };
}

async function buildSnapshot() {
  const [{ online, accounts }, runningProcs] = await Promise.all([
    fetchAccountsFromLb(),
    queryRunningLocalProfiles(),
  ]);

  const dots = accounts.map((acc, idx) => {
    const email = acc.email || `dot-${idx + 1}`;
    const { codexHome, userData } = profilePaths(email);
    const meta = studioState.metaByEmail[email] || {};
    const folder = profileFolderName(email);
    const isRunning = runningProcs.some((p) => String(p.cmd || "").toLowerCase().includes(folder.toLowerCase()));
    const authInfo = inspectProfileAuth(codexHome);
    const hasSession = authInfo.loggedIn;
    const emailMismatch = Boolean(
      authInfo.loggedInEmail && authInfo.loggedInEmail.toLowerCase() !== email.toLowerCase()
    );
    const hasCreds = fs.existsSync(path.join(codexHome, ".credentials.json"));
    const poolMode = readPoolMode(codexHome);

    return {
      index: idx + 1,
      accountId: acc.accountId,
      email,
      status: acc.status,
      planType: acc.planType || "plus",
      roleName: meta.roleName || email.split("@")[0],
      taskNote: meta.taskNote || "",
      color: meta.color || PALETTE[idx % PALETTE.length],
      primaryRemainingPercent: acc.usage?.primaryRemainingPercent ?? null,
      secondaryRemainingPercent: acc.usage?.secondaryRemainingPercent ?? null,
      resetAtPrimary: acc.resetAtPrimary || null,
      resetAtSecondary: acc.resetAtSecondary || null,
      isRunning,
      hasSession,
      loggedIn: authInfo.loggedIn,
      loggedInEmail: authInfo.loggedInEmail,
      emailMismatch,
      hasCreds,
      poolMode,
    };
  });

  return {
    lbOnline: online,
    codexLbUrl: CODEX_LB_URL,
    connectors: inspectSourceConnectors(),
    lastConnectorSyncAt: studioState.lastConnectorSyncAt,
    dots,
  };
}

function createTrayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
    <rect width="32" height="32" rx="8" fill="#0d0f12"/>
    <circle cx="16" cy="16" r="8" fill="none" stroke="#10b981" stroke-width="3"/>
    <circle cx="16" cy="16" r="3.5" fill="#ffffff"/>
  </svg>`;
  const dataUrl = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  tray = new Tray(nativeImage.createFromDataURL(dataUrl));
  tray.setToolTip("Codex Dots Studio — 7 Dots Locales");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Abrir Dots Studio", click: () => showWindow() },
      { type: "separator" },
      {
        label: "Salir",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ])
  );
  tray.on("click", () => showWindow());
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 880,
    minHeight: 580,
    title: "Codex Dots Studio",
    backgroundColor: "#0a0c10",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, "studio.html"));
  win.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
  createTrayIcon();
}

ipcMain.handle("studio:getSnapshot", buildSnapshot);

ipcMain.handle("studio:launchDot", async (_e, email) => launchOrFocusDot(email));

ipcMain.handle("studio:launchAll", async () => {
  const { accounts } = await fetchAccountsFromLb();
  let launched = 0;
  let focused = 0;
  for (const acc of accounts) {
    const res = await launchOrFocusDot(acc.email);
    if (res.action === "launched") {
      launched += 1;
      await new Promise((r) => setTimeout(r, 1500));
    } else if (res.action === "focused") {
      focused += 1;
    }
  }
  return { ok: true, launched, focused };
});

ipcMain.handle("studio:stopDot", async (_e, email) => {
  const folder = profileFolderName(email).replace(/'/g, "''");
  return new Promise((resolve) => {
    const ps = `Get-CimInstance Win32_Process -Filter "Name='ChatGPT.exe'" | Where-Object { $_.CommandLine -like '*${folder}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 5000 }, () => resolve({ ok: true }));
  });
});

ipcMain.handle("studio:syncConnectors", async () => {
  const { accounts } = await fetchAccountsFromLb();
  for (const acc of accounts) {
    syncConnectorsToProfile(acc.email);
  }
  studioState.lastConnectorSyncAt = new Date().toISOString();
  saveStudioState();
  return { ok: true, syncedCount: accounts.length, connectors: inspectSourceConnectors() };
});

ipcMain.handle("studio:togglePoolMode", async (_e, email) => {
  const { codexHome } = profilePaths(email);
  const next = !readPoolMode(codexHome);
  syncConnectorsToProfile(email, { usePool: next });
  return { ok: true, poolMode: next };
});

ipcMain.handle("studio:updateMeta", async (_e, email, patch) => {
  const prev = studioState.metaByEmail[email] || {};
  studioState.metaByEmail[email] = {
    roleName: typeof patch.roleName === "string" ? patch.roleName.trim().slice(0, 36) : prev.roleName,
    taskNote: typeof patch.taskNote === "string" ? patch.taskNote.trim().slice(0, 120) : prev.taskNote,
    color: typeof patch.color === "string" ? patch.color : prev.color,
  };
  saveStudioState();
  return { ok: true };
});

ipcMain.handle("studio:start5hTimers", async () => {
  try {
    const res = await fetch(`${CODEX_LB_URL}/api/accounts/start-5h-timers`, { method: "POST" });
    return await res.json();
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle("studio:startCodexLb", async () => {
  try {
    const check = await fetch(`${CODEX_LB_URL}/health/ready`);
    if (check.ok) return { ok: true, alreadyRunning: true };
  } catch {}

  const candidates = [
    path.join(process.env.LOCALAPPDATA || path.join(HOME_DIR, "AppData", "Local"), "Programs", "DockerDesktop", "Docker Desktop.exe"),
    "C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe",
  ];
  const dockerExe = candidates.find((p) => fs.existsSync(p));
  if (!dockerExe) {
    return { ok: false, error: "No se encontró Docker Desktop.exe" };
  }

  return new Promise((resolve) => {
    const escaped = dockerExe.replace(/'/g, "''");
    const ps = [
      "$running = Get-Process -Name 'com.docker.backend' -ErrorAction SilentlyContinue;",
      "if (-not $running) {",
      "  wsl --shutdown 2>$null | Out-Null;",
      "  Start-Sleep -Seconds 2;",
      `  Start-Process -FilePath 'explorer.exe' -ArgumentList '"${escaped}"';`,
      "}",
      "'STARTED'",
    ].join(" ");
    execFile("powershell.exe", ["-NoProfile", "-Command", ps], { timeout: 15000 }, (err) => {
      if (err) return resolve({ ok: false, error: String(err) });
      resolve({ ok: true, starting: true });
    });
  });
});

ipcMain.handle("studio:reauthAccount", async (_e, accountId, email) => {
  if (email) clipboard.writeText(email);
  const startRes = await fetch(`${CODEX_LB_URL}/api/oauth/start`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accountId, forceMethod: "browser" }),
  });
  if (!startRes.ok) return { ok: false, error: `HTTP ${startRes.status}` };
  const started = await startRes.json();
  if (started.authorizationUrl) {
    shell.openExternal(started.authorizationUrl);
  }
  const flowId = started.flowId;
  const timer = setInterval(async () => {
    try {
      const st = await (await fetch(`${CODEX_LB_URL}/api/oauth/status?flowId=${encodeURIComponent(flowId)}`)).json();
      if (st.status === "success") {
        clearInterval(timer);
        await fetch(`${CODEX_LB_URL}/api/oauth/complete`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ flowId }),
        });
      } else if (st.status === "error") {
        clearInterval(timer);
      }
    } catch {}
  }, 1500);
  return { ok: true };
});

ipcMain.handle("studio:openExternal", (_e, url) => {
  shell.openExternal(String(url));
  return true;
});

ipcMain.handle("studio:copyText", (_e, text) => {
  clipboard.writeText(String(text || ""));
  return true;
});

app.on("second-instance", () => showWindow());
app.whenReady().then(async () => {
  // Sync connectors cleanly on startup if any profile misses .credentials.json
  try {
    const { accounts } = await fetchAccountsFromLb();
    for (const acc of accounts) {
      const { codexHome } = profilePaths(acc.email);
      if (!fs.existsSync(path.join(codexHome, ".credentials.json"))) {
        syncConnectorsToProfile(acc.email);
      }
    }
  } catch {}
  createWindow();
});
app.on("window-all-closed", () => {
  if (isQuitting) app.quit();
});
