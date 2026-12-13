param(
    [string]$Url = "https://chatgpt.com/",
    [int]$Count = 3,
    [string[]]$ExistingChromeProfiles = @()
)

$ErrorActionPreference = "Stop"

$chrome = @(
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $chrome) {
    throw "No se encontro Google Chrome instalado."
}

Add-Type -AssemblyName System.Windows.Forms
$workArea = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$colW = [int][Math]::Floor($workArea.Width / $Count)
$colH = [int]$workArea.Height
$topY = [int]$workArea.Top
$leftX = [int]$workArea.Left

Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Win32Tile {
    [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, bool bRepaint);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
"@

$baseDataDir = Join-Path $env:USERPROFILE ".codex-lb\chrome-dots"
New-Item -ItemType Directory -Force -Path $baseDataDir | Out-Null

$procs = @()
for ($i = 0; $i -lt $Count; $i++) {
    $x = $leftX + ($i * $colW)
    $w = if ($i -eq ($Count - 1)) { $workArea.Width - ($i * $colW) } else { $colW }

    if ($ExistingChromeProfiles.Count -gt $i) {
        $prof = $ExistingChromeProfiles[$i]
        $argsList = @(
            "--profile-directory=$prof",
            "--app=$Url",
            "--window-position=$x,$topY",
            "--window-size=$w,$colH"
        )
    } else {
        $dir = Join-Path $baseDataDir ("dot-" + ($i + 1))
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        $argsList = @(
            "--user-data-dir=$dir",
            "--app=$Url",
            "--window-position=$x,$topY",
            "--window-size=$w,$colH",
            "--no-first-run",
            "--no-default-browser-check"
        )
    }

    $p = Start-Process -FilePath $chrome -ArgumentList $argsList -PassThru
    $procs += [PSCustomObject]@{ Proc = $p; X = $x; Y = $topY; W = $w; H = $colH }
    Start-Sleep -Milliseconds 350
}

# Wait briefly and snap each Chrome window cleanly into its exact column
Start-Sleep -Seconds 2
foreach ($item in $procs) {
    try {
        $item.Proc.Refresh()
        if ($item.Proc.MainWindowHandle -ne 0) {
            [Win32Tile]::ShowWindow($item.Proc.MainWindowHandle, 9) | Out-Null
            [Win32Tile]::MoveWindow($item.Proc.MainWindowHandle, $item.X, $item.Y, $item.W, $item.H, $true) | Out-Null
        }
    } catch {}
}

Write-Host "Listo: $Count ventanas reales de Chrome abiertas lado a lado en $Url"
