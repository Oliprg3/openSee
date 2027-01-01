# Turns the blue cloud logo into the pink openSee cloud.
# Reads the source PNG, remaps blue hues to soft pink, keeps the dark face and cheeks,
# and writes resources/cloud.png plus src/renderer/assets/cloud.png.
param(
  [string]$Source = "$PSScriptRoot\..\.cloud-attachments\9f4cc415ac38918dde752d8121d2f049b6aae9735b6377038c1588ff6ca831d5.png"
)
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing
$root = Split-Path -Parent $PSScriptRoot

function Convert-HsvToRgb([double]$h, [double]$s, [double]$v) {
  $c = $v * $s
  $hp = ($h / 60.0) % 6
  $x = $c * (1 - [Math]::Abs(($hp % 2) - 1))
  $m = $v - $c
  $r = 0.0; $g = 0.0; $b = 0.0
  if ($hp -lt 1) { $r = $c; $g = $x }
  elseif ($hp -lt 2) { $r = $x; $g = $c }
  elseif ($hp -lt 3) { $g = $c; $b = $x }
  elseif ($hp -lt 4) { $g = $x; $b = $c }
  elseif ($hp -lt 5) { $r = $x; $b = $c }
  else { $r = $c; $b = $x }
  return @([int][Math]::Round(($r + $m) * 255), [int][Math]::Round(($g + $m) * 255), [int][Math]::Round(($b + $m) * 255))
}

$src = [System.Drawing.Bitmap]::new($Source)
$dst = New-Object System.Drawing.Bitmap $src.Width, $src.Height, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
for ($y = 0; $y -lt $src.Height; $y++) {
  for ($x = 0; $x -lt $src.Width; $x++) {
    $p = $src.GetPixel($x, $y)
    if ($p.A -eq 0) { continue }
    $r = $p.R / 255.0; $g = $p.G / 255.0; $b = $p.B / 255.0
    $max = [Math]::Max($r, [Math]::Max($g, $b))
    $min = [Math]::Min($r, [Math]::Min($g, $b))
    $d = $max - $min
    $h = 0.0
    if ($d -gt 0) {
      if ($max -eq $r) { $h = 60 * ((($g - $b) / $d) % 6) }
      elseif ($max -eq $g) { $h = 60 * ((($b - $r) / $d) + 2) }
      else { $h = 60 * ((($r - $g) / $d) + 4) }
    }
    if ($h -lt 0) { $h += 360 }
    $s = 0.0
    if ($max -gt 0) { $s = $d / $max }
    $isBlue = ($h -ge 160 -and $h -le 255 -and $s -gt 0.1)
    if (-not $isBlue) { $dst.SetPixel($x, $y, $p); continue }
    if ($max -lt 0.45) {
      # Face and other dark blue marks become warm ink.
      $ink = [int][Math]::Round($max * 255 * 0.45)
      $dst.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($p.A, $ink + 4, $ink, $ink + 1))
      continue
    }
    # Soft pink: hue 338, a bit less saturated than the blue, same brightness.
    $newS = [Math]::Min(0.62, $s * 0.58)
    $rgb = Convert-HsvToRgb 338.0 $newS $max
    $dst.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($p.A, $rgb[0], $rgb[1], $rgb[2]))
  }
}
$src.Dispose()

$resOut = Join-Path $root "resources\cloud.png"
$dst.Save($resOut, [System.Drawing.Imaging.ImageFormat]::Png)
$assetDir = Join-Path $root "src\renderer\assets"
New-Item -ItemType Directory -Force -Path $assetDir | Out-Null
$assetOut = Join-Path $assetDir "cloud.png"
$dst.Save($assetOut, [System.Drawing.Imaging.ImageFormat]::Png)
$dst.Dispose()
Write-Host "Pink cloud written to $resOut and $assetOut"
