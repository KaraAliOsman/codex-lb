<#
.SYNOPSIS
  Lanzador multi-instancia NATIVO de la app oficial OpenAI ChatGPT / Codex Desktop (chatgpt-desktop.exe)
  para correr hasta 7+ Dots locales trabajando directamente en tu PC al mismo tiempo.

  Cada perfil tiene su propio CODEX_HOME y --user-data-dir aislados:
  - No toca tu C:\Users\<user>\.codex principal ni cierra sesiones entre ventanas.
  - Sincroniza automaticamente tus MCP personalizados ([mcp_servers.*] excepto node_repl),
    skills/, rules/ y AGENTS.md sin tocar auth.json.
#>

param(
    [string]$BaseUrl = "http://127.0.0.1:2455",
    [int]$LaunchSlot = 0,
    [switch]$CheckOnly
)

$ErrorActionPreference = "Stop"
$ProfilesRoot = Join-Path $env:USERPROFILE ".codex-lb\codex-profiles"
$SourceCodexHome = Join-Path $env:USERPROFILE ".codex"
$DesktopExe = Join-Path $env:LOCALAPPDATA "Microsoft\WindowsApps\chatgpt-desktop.exe"

if (-not (Test-Path $DesktopExe)) {
    throw "No se encontro $DesktopExe. Instala o abre una vez la app oficial ChatGPT/Codex de Microsoft Store."
}

New-Item -ItemType Directory -Force -Path $ProfilesRoot | Out-Null

function Get-AccountsList {
    try {
        $ov = Invoke-RestMethod -Uri "$BaseUrl/api/dashboard/overview?timeframe=7d" -Method Get -TimeoutSec 5
        $accounts = @($ov.accounts)
    } catch {
        $accounts = @()
    }
    $list = @()
    if ($accounts.Count -gt 0) {
        $idx = 1
        foreach ($a in $accounts) {
            $emailPrefix = (($a.email -split '@')[0] -replace '[^a-zA-Z0-9_-]', '_')
            if (-not $emailPrefix) { $emailPrefix = "slot$idx" }
            $dir = Join-Path $ProfilesRoot ("dot-$emailPrefix")
            $codexHome = Join-Path $dir "codex-home"
            $userData = Join-Path $dir "user-data"
            $cfgPath = Join-Path $codexHome "config.toml"
            $poolMode = $false
            if (Test-Path $cfgPath) {
                $poolMode = (Get-Content -Raw -Path $cfgPath) -match 'model_provider\s*=\s*"codex-lb"'
            }
            $list += [PSCustomObject]@{
                Index      = $idx
                AccountId  = $a.accountId
                Email      = $a.email
                Status     = $a.status
                PrimaryPct = if ($null -ne $a.usage.primaryRemainingPercent) { [Math]::Round([double]$a.usage.primaryRemainingPercent) } else { $null }
                WeeklyPct  = if ($null -ne $a.usage.secondaryRemainingPercent) { [Math]::Round([double]$a.usage.secondaryRemainingPercent) } else { $null }
                BaseDir    = $dir
                CodexHome  = $codexHome
                UserData   = $userData
                PoolMode   = $poolMode
            }
            $idx++
        }
    } else {
        for ($idx = 1; $idx -le 7; $idx++) {
            $dir = Join-Path $ProfilesRoot ("slot-$idx")
            $list += [PSCustomObject]@{
                Index      = $idx
                AccountId  = "slot-$idx"
                Email      = "Dot Local #$idx"
                Status     = "local"
                PrimaryPct = $null
                WeeklyPct  = $null
                BaseDir    = $dir
                CodexHome  = Join-Path $dir "codex-home"
                UserData   = Join-Path $dir "user-data"
                PoolMode   = $false
            }
        }
    }
    return $list
}

function Extract-ReusableConfigBlocks {
    $srcCfg = Join-Path $SourceCodexHome "config.toml"
    if (-not (Test-Path $srcCfg)) {
        return ""
    }
    $lines = Get-Content -Path $srcCfg -Encoding UTF8
    $out = New-Object System.Collections.Generic.List[string]
    $currentSection = ""
    $keepSection = $false

    foreach ($line in $lines) {
        $trimmed = $line.Trim()
        if ($trimmed -match '^\[([^\]]+)\]$') {
            $currentSection = $Matches[1].Trim()
            # Copiamos MCPs propios (cloudflare, mobbin, rea, artex, etc.), features y windows.
            # Excluimos node_repl (lo autogenera cada CODEX_HOME), projects, hooks.state, marketplaces y codex-lb.
            if (
                $currentSection -eq "features" -or
                $currentSection -eq "windows" -or
                ($currentSection -like "mcp_servers.*" -and $currentSection -notlike "mcp_servers.node_repl*") -or
                ($currentSection -like "plugins.*" -and $currentSection -like "*@openai-curated*")
            ) {
                $keepSection = $true
                $out.Add("")
                $out.Add($line)
            } else {
                $keepSection = $false
            }
            continue
        }
        if ($keepSection) {
            $out.Add($line)
        }
    }
    return ($out -join "`n").Trim()
}

function Sync-Profile {
    param(
        [Parameter(Mandatory = $true)]$Account,
        [bool]$UsePool = $false
    )
    New-Item -ItemType Directory -Force -Path $Account.CodexHome, $Account.UserData | Out-Null

    # Copiar skills, rules y AGENTS.md del Codex principal (NUNCA auth.json ni sesiones)
    foreach ($sub in @("skills", "rules")) {
        $srcDir = Join-Path $SourceCodexHome $sub
        $dstDir = Join-Path $Account.CodexHome $sub
        if (Test-Path $srcDir) {
            New-Item -ItemType Directory -Force -Path $dstDir | Out-Null
            Copy-Item -Path (Join-Path $srcDir "*") -Destination $dstDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $agentsSrc = Join-Path $SourceCodexHome "AGENTS.md"
    if (Test-Path $agentsSrc) {
        Copy-Item -Path $agentsSrc -Destination (Join-Path $Account.CodexHome "AGENTS.md") -Force -ErrorAction SilentlyContinue
    }
    foreach ($plugSub in @("openai-curated", "openai-curated-remote")) {
        $srcP = Join-Path $SourceCodexHome "plugins\cache\$plugSub"
        $dstP = Join-Path $Account.CodexHome "plugins\cache\$plugSub"
        if (Test-Path $srcP) {
            New-Item -ItemType Directory -Force -Path $dstP | Out-Null
            Copy-Item -Path (Join-Path $srcP "*") -Destination $dstP -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $srcCreds = Join-Path $SourceCodexHome ".credentials.json"
    if (Test-Path $srcCreds) {
        Copy-Item -Path $srcCreds -Destination (Join-Path $Account.CodexHome ".credentials.json") -Force -ErrorAction SilentlyContinue
    }

    $cfgPath = Join-Path $Account.CodexHome "config.toml"
    $reusable = Extract-ReusableConfigBlocks

    $header = @(
        '# Generado por codex-lb Local Dots Launcher (aislado de ~/.codex)',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        'model_reasoning_effort = "high"'
    )
    if ($UsePool) {
        $header += 'model = "gpt-6.3-astra"'
        $header += 'model_provider = "codex-lb"'
    }
    $body = New-Object System.Collections.Generic.List[string]
    foreach ($h in $header) { $body.Add($h) }
    if ($reusable) {
        $body.Add("")
        $body.Add($reusable)
    }
    if ($UsePool) {
        $body.Add("")
        $body.Add("[model_providers.codex-lb]")
        $body.Add('name = "openai"')
        $body.Add("base_url = `"$BaseUrl/backend-api/codex`"")
        $body.Add("model_catalog_url = `"$BaseUrl/backend-api/codex/models`"")
        $body.Add('wire_api = "responses"')
        $body.Add('env_key = "CODEX_LB_API_KEY"')
        $body.Add("supports_websockets = true")
        $body.Add("supports_standalone_web_search = true")
        $body.Add("requires_openai_auth = true")
    }

    # Preservar secciones [plugins.*], [marketplaces.*], [mcp_servers.node_repl*], [desktop*] que haya generado esta app local
    if (Test-Path $cfgPath) {
        $existing = Get-Content -Path $cfgPath -Encoding UTF8
        $keepExisting = $false
        foreach ($line in $existing) {
            $t = $line.Trim()
            if ($t -match '^\[([^\]]+)\]$') {
                $sec = $Matches[1].Trim()
                $keepExisting = (
                    ($sec -like "plugins.*" -and $sec -notlike "*@openai-curated*") -or
                    $sec -like "marketplaces.*" -or
                    $sec -like "mcp_servers.node_repl*" -or
                    $sec -like "desktop*" -or
                    $sec -like "projects.*" -or
                    $sec -like "hooks.*" -or
                    $sec -eq "tui"
                )
                if ($keepExisting) {
                    $body.Add("")
                    $body.Add($line)
                }
                continue
            }
            if ($keepExisting) {
                $body.Add($line)
            }
        }
    }

    [System.IO.File]::WriteAllText($cfgPath, ($body -join "`r`n") + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
}

function Start-LocalDotInstance {
    param($Account)
    if (-not (Test-Path (Join-Path $Account.CodexHome "config.toml"))) {
        Sync-Profile -Account $Account -UsePool $Account.PoolMode
    }
    if ($Account.Email -and $Account.Email -match '@') {
        Set-Clipboard -Value $Account.Email
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $DesktopExe
    $psi.Arguments = "--user-data-dir=`"$($Account.UserData)`""
    $psi.UseShellExecute = $false
    $psi.Environment["CODEX_HOME"] = $Account.CodexHome
    $psi.Environment["CODEX_ELECTRON_USER_DATA_PATH"] = $Account.UserData
    [void][System.Diagnostics.Process]::Start($psi)

    Write-Host "  [OK] Instancia nativa ChatGPT/Codex #$($Account.Index) abierta ($($Account.Email))" -ForegroundColor Green
    if ($Account.Email -match '@') {
        Write-Host "       Correo copiado al portapapeles (Ctrl+V si es tu primer login)." -ForegroundColor DarkGray
    }
}

if ($CheckOnly) {
    $all = Get-AccountsList
    foreach ($acc in $all) {
        Sync-Profile -Account $acc -UsePool $acc.PoolMode
        $hasAuth = Test-Path (Join-Path $acc.CodexHome "auth.json")
        $ownerSignedIn = $false
        $gsPath = Join-Path $acc.CodexHome ".codex-global-state.json"
        if (Test-Path $gsPath) {
            try {
                $gs = Get-Content -Path $gsPath -Raw -Encoding UTF8 | ConvertFrom-Json
                $owner = $gs.'electron-renderer-content-owner'
                if ($owner -and $owner -ne 'signed-out') { $ownerSignedIn = $true }
            } catch {}
        }
        $isLoggedIn = $hasAuth -or $ownerSignedIn
        Write-Output ("[{0}] {1} | status={2} | dir={3} | loggedIn={4}" -f $acc.Index, $acc.Email, $acc.Status, $acc.BaseDir, $isLoggedIn)
    }
    exit 0
}

if ($LaunchSlot -gt 0) {
    $all = Get-AccountsList
    $target = $all | Where-Object { $_.Index -eq $LaunchSlot } | Select-Object -First 1
    if ($null -eq $target) {
        throw "No existe el slot $LaunchSlot"
    }
    Start-LocalDotInstance -Account $target
    exit 0
}

function Show-Menu {
    Clear-Host
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host "  CODEX / DOTS LOCALES NATIVOS EN TU PC (OpenAI.Codex Multi-App)  " -ForegroundColor White
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host "App oficial: $DesktopExe" -ForegroundColor DarkGray
    Write-Host "Perfiles:    $ProfilesRoot" -ForegroundColor DarkGray
    Write-Host ""

    $accounts = Get-AccountsList
    foreach ($a in $accounts) {
        $modeTag = if ($a.PoolMode) { "POOL-LB" } else { "NATIVO " }
        $modeCol = if ($a.PoolMode) { "Magenta" } else { "Cyan" }
        $stCol = if ($a.Status -eq "active") { "Green" } elseif ($a.Status -eq "local") { "Gray" } else { "Yellow" }
        $pctTxt = if ($null -ne $a.PrimaryPct) { "5h:$($a.PrimaryPct)% 7d:$($a.WeeklyPct)%" } else { "local" }
        Write-Host ("  [{0}] " -f $a.Index) -NoNewline -ForegroundColor Yellow
        Write-Host $modeTag -NoNewline -ForegroundColor $modeCol
        Write-Host (" {0,-32} ({1}) " -f $a.Email, $pctTxt) -NoNewline
        Write-Host "[$($a.Status)]" -ForegroundColor $stCol
    }

    Write-Host ""
    Write-Host "Acciones:" -ForegroundColor Cyan
    Write-Host "  [1-$($accounts.Count)] Abrir esa instancia NATIVA de ChatGPT/Codex (Dot trabajando en tu PC)"
    Write-Host "  [A]   Abrir TODAS las $($accounts.Count) instancias nativas (escalonadas cada 2s)"
    Write-Host "  [S]   Sincronizar tus MCP (rea, artex, cloudflare, mobbin), skills y rules a todos"
    Write-Host "  [P]   Cambiar modo de un slot (NATIVO cuenta propia <-> POOL codex-lb)"
    Write-Host "  [R]   Abrir asistente de navegadores OAuth para codex-lb"
    Write-Host "  [Q]   Salir"
    Write-Host ""
    return $accounts
}

while ($true) {
    $accounts = Show-Menu
    $choice = (Read-Host "Elige una opcion").Trim()
    if (-not $choice) { continue }
    $upper = $choice.ToUpperInvariant()

    if ($upper -eq "Q") { break }

    if ($upper -eq "A") {
        foreach ($acc in $accounts) {
            Start-LocalDotInstance -Account $acc
            Start-Sleep -Seconds 2
        }
        Read-Host "Todas lanzadas. Pulsa ENTER para volver"
        continue
    }

    if ($upper -eq "S") {
        foreach ($acc in $accounts) {
            Sync-Profile -Account $acc -UsePool $acc.PoolMode
        }
        Write-Host "MCPs, skills, rules y AGENTS.md sincronizados en $($accounts.Count) perfiles (sin tocar auth)." -ForegroundColor Green
        Start-Sleep -Seconds 2
        continue
    }

    if ($upper -eq "P") {
        $pick = Read-Host "Numero de slot para alternar NATIVO <-> POOL-LB"
        $n = 0
        if ([int]::TryParse($pick, [ref]$n) -and $n -ge 1 -and $n -le $accounts.Count) {
            $acc = $accounts[$n - 1]
            $nextMode = -not $acc.PoolMode
            Sync-Profile -Account $acc -UsePool $nextMode
            $label = if ($nextMode) { "POOL codex-lb" } else { "NATIVO (cuenta propia)" }
            Write-Host "Slot #$n cambiado a $label." -ForegroundColor Green
            Start-Sleep -Seconds 1
        }
        continue
    }

    if ($upper -eq "R") {
        $reauthCmd = Join-Path (Split-Path $PSScriptRoot -Parent) "Abrir-Reauth-Navegadores.cmd"
        if (Test-Path $reauthCmd) {
            Start-Process -FilePath $reauthCmd
        }
        continue
    }

    $num = 0
    if ([int]::TryParse($choice, [ref]$num) -and $num -ge 1 -and $num -le $accounts.Count) {
        $acc = $accounts[$num - 1]
        Start-LocalDotInstance -Account $acc
        Start-Sleep -Milliseconds 800
    }
}
