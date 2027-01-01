# Clears the Windows Explorer icon cache and restarts Explorer so shortcut icons refresh.
$ErrorActionPreference = "SilentlyContinue"
Stop-Process -Name explorer -Force
Start-Sleep -Milliseconds 800
$dir = Join-Path $env:LOCALAPPDATA "Microsoft\Windows\Explorer"
Get-ChildItem -Path $dir -Filter "iconcache_*.db" | Remove-Item -Force
Get-ChildItem -Path $dir -Filter "thumbcache_*.db" | Remove-Item -Force
Start-Sleep -Milliseconds 400
Start-Process explorer.exe
Write-Host "Explorer restarted."
