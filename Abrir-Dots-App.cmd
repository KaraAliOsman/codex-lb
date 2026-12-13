@echo off
cd /d "%~dp0dots-desktop"
start "" "%~dp0dots-desktop\node_modules\electron\dist\electron.exe" .
