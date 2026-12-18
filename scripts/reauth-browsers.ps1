<#
.SYNOPSIS
  Lanzador de 7 perfiles aislados de navegador + Asistente OAuth y Dots para codex-lb.
  - No guarda contrasenas ni secretos 2FA en disco.
  - Usa perfiles persistentes aislados (--user-data-dir) para que las 7 cuentas no mezclen cookies.
#>

param(
    [string]$BaseUrl = "http://127.0.0.1:2455"
)

$ErrorActionPreference = "Stop"
$ProfilesRoot = Join-Path $env:USERPROFILE ".codex-lb\browser-profiles"
New-Item -ItemType Directory -Force -Path $ProfilesRoot | Out-Null

function Find-BrowserPath {
    $candidates = @(
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
        "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
        "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    throw "No se encontro Microsoft Edge ni Google Chrome instalado."
}

$BrowserExe = Find-BrowserPath

function Get-Overview {
    return Invoke-RestMethod -Uri "$BaseUrl/api/dashboard/overview?timeframe=7d" -Method Get -TimeoutSec 5
}

function Get-AccountsList {
    $ov = Get-Overview
    $idx = 1
    $list = @()
    foreach ($a in $ov.accounts) {
        $safeId = ($a.accountId -replace '[^a-zA-Z0-9_-]', '_').Substring(0, [Math]::Min(18, $a.accountId.Length))
        $list += [PSCustomObject]@{
            Index       = $idx
            AccountId   = $a.accountId
            Email       = $a.email
            Status      = $a.status
            Plan        = $a.planType
            PrimaryPct  = if ($null -ne $a.usage.primaryRemainingPercent) { [Math]::Round([double]$a.usage.primaryRemainingPercent) } else { $null }
            WeeklyPct   = if ($null -ne $a.usage.secondaryRemainingPercent) { [Math]::Round([double]$a.usage.secondaryRemainingPercent) } else { $null }
            ProfileDir  = Join-Path $ProfilesRoot ("slot-$idx-$safeId")
        }
        $idx++
    }
    return $list
}

function Open-ProfileUrl {
    param(
        [string]$ProfileDir,
        [string]$Url
    )
    New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
    $args = @(
        "--user-data-dir=`"$ProfileDir`"",
        "--no-first-run",
        "--no-default-browser-check",
        "`"$Url`""
    )
    Start-Process -FilePath $BrowserExe -ArgumentList $args | Out-Null
}

function Get-TotpCode {
    param([string]$Base32Secret)
    $clean = ($Base32Secret -replace '\s+', '' -replace '=', '').ToUpperInvariant()
    if (-not $clean) { throw "Clave TOTP vacia" }
    $alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
    $bits = ""
    foreach ($ch in $clean.ToCharArray()) {
        $v = $alphabet.IndexOf($ch)
        if ($v -lt 0) { throw "Caracter Base32 invalido: $ch" }
        $bits += [Convert]::ToString($v, 2).PadLeft(5, '0')
    }
    $byteCount = [Math]::Floor($bits.Length / 8)
    $keyBytes = New-Object byte[] $byteCount
    for ($i = 0; $i -lt $byteCount; $i++) {
        $keyBytes[$i] = [Convert]::ToByte($bits.Substring($i * 8, 8), 2)
    }
    $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $step = [Math]::Floor($epoch / 30)
    $rem = 30 - ($epoch % 30)
    $counter = [BitConverter]::GetBytes([int64]$step)
    if ([BitConverter]::IsLittleEndian) { [Array]::Reverse($counter) }
    $hmac = New-Object System.Security.Cryptography.HMACSHA1 -ArgumentList (, $keyBytes)
    try {
        $hash = $hmac.ComputeHash($counter)
    } finally {
        $hmac.Dispose()
    }
    $offset = $hash[$hash.Length - 1] -band 0x0F
    $binCode = (($hash[$offset] -band 0x7F) -shl 24) -bor
               (($hash[$offset + 1] -band 0xFF) -shl 16) -bor
               (($hash[$offset + 2] -band 0xFF) -shl 8) -bor
               ($hash[$offset + 3] -band 0xFF)
    $otp = ($binCode % 1000000).ToString("D6")
    return [PSCustomObject]@{ Code = $otp; SecondsLeft = $rem }
}

function Invoke-ReauthAccount {
    param($Account)
    Write-Host ""
    Write-Host "[$($Account.Index)] Reconectando $($Account.Email)..." -ForegroundColor Cyan
    Set-Clipboard -Value $Account.Email
    Write-Host "  -> Correo copiado al portapapeles (pega con Ctrl+V)." -ForegroundColor Green

    $body = @{ accountId = $Account.AccountId; forceMethod = "browser" } | ConvertTo-Json
    $started = Invoke-RestMethod -Uri "$BaseUrl/api/oauth/start" -Method Post -ContentType "application/json" -Body $body
    if (-not $started.authorizationUrl) {
        Write-Host "  [ERROR] No se obtuvo authorizationUrl." -ForegroundColor Red
        return $false
    }

    Open-ProfileUrl -ProfileDir $Account.ProfileDir -Url $started.authorizationUrl
    Write-Host "  -> Navegador aislado abierto. Inicia sesion / aprueba en esa ventana." -ForegroundColor Yellow
    Write-Host "  -> Esperando callback de OpenAI (pulsa ESC en esta consola para cancelar esta cuenta)..." -ForegroundColor DarkGray

    $flowId = [Uri]::EscapeDataString($started.flowId)
    while ($true) {
        if ([Console]::KeyAvailable) {
            $k = [Console]::ReadKey($true)
            if ($k.Key -eq [ConsoleKey]::Escape) {
                Write-Host "  -> Saltado por el usuario." -ForegroundColor DarkYellow
                return $false
            }
        }
        Start-Sleep -Milliseconds 1200
        try {
            $st = Invoke-RestMethod -Uri "$BaseUrl/api/oauth/status?flowId=$flowId" -Method Get -TimeoutSec 5
            if ($st.status -eq "success") {
                $compBody = @{ flowId = $started.flowId } | ConvertTo-Json
                Invoke-RestMethod -Uri "$BaseUrl/api/oauth/complete" -Method Post -ContentType "application/json" -Body $compBody | Out-Null
                Write-Host "  [OK] $($Account.Email) reconectada y activa en codex-lb!" -ForegroundColor Green
                return $true
            }
            if ($st.status -eq "error") {
                Write-Host "  [ERROR] $($st.errorMessage)" -ForegroundColor Red
                return $false
            }
        } catch {
            # transient poll error
        }
    }
}

function Show-Menu {
    Clear-Host
    Write-Host "==============================================================" -ForegroundColor Cyan
    Write-Host "  CODEX-LB · 7 PERFILES AISLADOS DE NAVEGADOR & DOTS LAUNCHER  " -ForegroundColor White
    Write-Host "==============================================================" -ForegroundColor Cyan
    Write-Host "Navegador: $BrowserExe" -ForegroundColor DarkGray
    Write-Host "Perfiles:  $ProfilesRoot" -ForegroundColor DarkGray
    Write-Host ""

    $accounts = Get-AccountsList
    foreach ($a in $accounts) {
        $badge = if ($a.Status -eq "active") { "ACTIVE " } else { "REAUTH " }
        $color = if ($a.Status -eq "active") { "Green" } else { "Red" }
        $pctTxt = if ($null -ne $a.PrimaryPct) { "5h:$($a.PrimaryPct)% 7d:$($a.WeeklyPct)%" } else { "sin datos" }
        Write-Host ("  [{0}] " -f $a.Index) -NoNewline -ForegroundColor Yellow
        Write-Host $badge -NoNewline -ForegroundColor $color
        Write-Host (" {0,-34} ({1})" -f $a.Email, $pctTxt)
    }

    Write-Host ""
    Write-Host "Acciones:" -ForegroundColor Cyan
    Write-Host "  [1-$($accounts.Count)] Reconectar OAuth de esa cuenta en su perfil aislado"
    Write-Host "  [M]   Reconectar TODAS las pendientes en secuencia automatica"
    Write-Host "  [A]   Abrir los $($accounts.Count) navegadores aislados en https://chatgpt.com/"
    Write-Host "  [T]   Calculadora TOTP 2FA local (solo memoria, copia 6 digitos)"
    Write-Host "  [D]   Encender tunel Dots + copiar URL MCP / Prompt de cualquier cuenta"
    Write-Host "  [L]   Abrir Dots Desktop App (juntar todos los Dots en 1 ventana)"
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

    if ($upper -eq "M") {
        $pending = @($accounts | Where-Object { $_.Status -ne "active" })
        if ($pending.Count -eq 0) {
            Write-Host "Todas las cuentas ya estan ACTIVE!" -ForegroundColor Green
            Start-Sleep -Seconds 2
            continue
        }
        foreach ($acc in $pending) {
            [void](Invoke-ReauthAccount -Account $acc)
        }
        Read-Host "Secuencia terminada. Pulsa ENTER para volver al menu"
        continue
    }

    if ($upper -eq "A") {
        foreach ($acc in $accounts) {
            Open-ProfileUrl -ProfileDir $acc.ProfileDir -Url "https://chatgpt.com/"
            Start-Sleep -Milliseconds 400
        }
        Write-Host "Abiertos $($accounts.Count) navegadores aislados en ChatGPT." -ForegroundColor Green
        Start-Sleep -Seconds 2
        continue
    }

    if ($upper -eq "T") {
        $sec = Read-Host "Pega la clave secreta 2FA (solo en memoria, nunca se guarda)"
        try {
            $res = Get-TotpCode -Base32Secret $sec
            Set-Clipboard -Value $res.Code
            Write-Host ("Codigo 2FA: {0}  (valido por {1}s - copiado al portapapeles)" -f $res.Code, $res.SecondsLeft) -ForegroundColor Green
        } catch {
            Write-Host "Error: $_" -ForegroundColor Red
        }
        Read-Host "Pulsa ENTER para continuar"
        continue
    }

    if ($upper -eq "D") {
        try {
            $ov = Invoke-RestMethod -Uri "$BaseUrl/api/dots/overview" -Method Get -TimeoutSec 5
            if (-not $ov.tunnel.running) {
                Write-Host "Iniciando Quick Tunnel HTTPS..." -ForegroundColor Yellow
                $ov = Invoke-RestMethod -Uri "$BaseUrl/api/dots/tunnel/start" -Method Post -TimeoutSec 35
            }
            Write-Host "Tunnel URL: $($ov.config.publicBaseUrl)" -ForegroundColor Green
            $i = 1
            $activeSlots = @($ov.slots | Where-Object { $_.accountStatus -eq "active" -or $_.accountId })
            foreach ($s in $activeSlots) {
                Write-Host ("  [{0}] Slot {1} - {2} ({3}) -> {4}" -f $i, $s.slotKey, $s.email, $s.connectionStatus, $s.mcpUrl)
                $i++
            }
            $pick = Read-Host "Numero para copiar MCP URL + Prompt (o ENTER para volver)"
            $n = 0
            if ([int]::TryParse($pick, [ref]$n) -and $n -ge 1 -and $n -le $activeSlots.Count) {
                $slot = $activeSlots[$n - 1]
                Set-Clipboard -Value $slot.mcpUrl
                Write-Host "MCP URL copiada: $($slot.mcpUrl)" -ForegroundColor Green
                Read-Host "Pulsa ENTER ahora para copiar el Prompt de suscripcion al portapapeles"
                Set-Clipboard -Value $slot.subscribePrompt
                Write-Host "Prompt copiado al portapapeles!" -ForegroundColor Green
                Start-Sleep -Seconds 1
            }
        } catch {
            Write-Host "Error en Dots: $_" -ForegroundColor Red
            Read-Host "Pulsa ENTER para continuar"
        }
        continue
    }

    if ($upper -eq "L") {
        $cmdPath = Join-Path (Split-Path $PSScriptRoot -Parent) "Abrir-Dots-App.cmd"
        if (Test-Path $cmdPath) {
            Start-Process -FilePath $cmdPath
        } else {
            Write-Host "No se encontro $cmdPath" -ForegroundColor Red
            Start-Sleep -Seconds 2
        }
        continue
    }

    $num = 0
    if ([int]::TryParse($choice, [ref]$num) -and $num -ge 1 -and $num -le $accounts.Count) {
        $targetAcc = $accounts[$num - 1]
        [void](Invoke-ReauthAccount -Account $targetAcc)
        Start-Sleep -Seconds 1
    }
}
