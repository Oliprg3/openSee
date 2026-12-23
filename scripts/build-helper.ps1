$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$src = Join-Path $root "helper\Desktop.cs"
$outDir = Join-Path $root "resources\bin"
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$out = Join-Path $outDir "openSee.Desktop.exe"
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc (Windows .NET Framework 4.x is required)" }
$fx = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\WPF"
$refs = @(
  "System.dll", "System.Core.dll", "System.Drawing.dll", "System.Windows.Forms.dll",
  "System.Web.Extensions.dll", "System.Xml.dll",
  "UIAutomationClient.dll", "UIAutomationTypes.dll", "WindowsBase.dll"
)
$argsList = @("/nologo", "/optimize+", "/target:exe", "/platform:anycpu", "/nowarn:0168,0219,0414,0162,0169", "/out:$out")
foreach ($r in $refs) {
  if ($r -like "UIAutomation*" -or $r -eq "WindowsBase.dll") { $argsList += "/r:$fx\$r" } else { $argsList += "/r:$r" }
}
$argsList += $src
& $csc @argsList
if ($LASTEXITCODE -ne 0) { throw "Compiling the desktop helper failed." }
Write-Host "Built $out ($((Get-Item $out).Length) bytes)"
