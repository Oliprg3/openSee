# Updates the visible Windows app name to "OpenSee" (Start menu/desktop shortcut, Apps list entry).
$ErrorActionPreference = "SilentlyContinue"
$sh = New-Object -ComObject WScript.Shell
foreach ($p in @(
  "$env:USERPROFILE\Desktop\OpenSee.lnk",
  "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\OpenSee.lnk",
  "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\OpenSee\OpenSee.lnk"
)) {
  if (Test-Path $p) {
    $s = $sh.CreateShortcut($p)
    $s.Description = "OpenSee - a free, fast, minimalist desktop agent overlay. See it. Say it. Done."
    $s.Save()
    Write-Output "Updated shortcut $p"
  }
}
$root = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall"
Get-ChildItem $root | ForEach-Object {
  $item = Get-ItemProperty $_.PSPath
  if ($item.DisplayName -like "*openSee*") {
    Set-ItemProperty $_.PSPath -Name DisplayName -Value ($item.DisplayName -replace "^openSee", "OpenSee")
    Set-ItemProperty $_.PSPath -Name Publisher -Value "OpenSee"
    Write-Output "Updated Apps entry: $($item.DisplayName) -> OpenSee"
  }
}
