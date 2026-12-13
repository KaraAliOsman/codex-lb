# Lanza 3 ventanas independientes de tu propio Google Chrome en modo App (--app=https://chatgpt.com)
# acomodadas lado a lado (1/3 cada una), con perfiles totalmente aislados.
# No toca tu app real de Codex ni tu perfil principal de Chrome.
param(
    [int]$Count = 3,
    [string]$Url = "https://chatgpt.com/"
)

$ErrorActionPreference = "Stop"

$chromePaths = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)
$chrome = $chromePaths | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $chrome) {
    throw "No se encontro Google Chrome instalado."
}

Add-Type -AssemblyName System.Windows.Forms
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$colW = [int][Math]::Floor($wa.Width / $Count)
$colH = [int]$wa.Height

$baseProfileDir = Join-Path $env:USERPROFILE ".codex-lb\chrome-dots"
New-Item -ItemType Directory -Force -Path $baseProfileDir | Out-Null

for ($i = 1; $i -le $Count; $i++) {
    $profileDir = Join-Path $baseProfileDir "dot-$i"
    New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

    $x = $wa.X + (($i - 1) * $colW)
    $w = if ($i -eq $Count) { $wa.Width - (($i - 1) * $colW) } else { $colW }

    $args = @(
        "--user-data-dir=`"$profileDir`"",
        "--app=$Url",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-position=$x,$($wa.Y)",
        "--window-size=$w,$colH"
    )
    Start-Process -FilePath $chrome -ArgumentList $args
    Start-Sleep -Milliseconds 350
}
