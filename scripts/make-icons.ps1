# Makes the OpenSee icon set (resources/icon.png, icon.ico, tray.png) with no external tools.
# The mark is the pink cloud logo (resources/cloud.png) on a flat white tile.
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$res = Join-Path $root "resources"
$cloudPath = Join-Path $res "cloud.png"
if (-not (Test-Path $cloudPath)) { throw "Missing $cloudPath (run scripts/make-cloud.ps1 first)" }
New-Item -ItemType Directory -Force -Path $res | Out-Null

function New-RoundedRect([System.Drawing.RectangleF]$r, [single]$rad) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $rad * 2
  $path.AddArc($r.X, $r.Y, $d, $d, 180, 90)
  $path.AddArc($r.Right - $d, $r.Y, $d, $d, 270, 90)
  $path.AddArc($r.Right - $d, $r.Bottom - $d, $d, $d, 0, 90)
  $path.AddArc($r.X, $r.Bottom - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

$cloud = [System.Drawing.Image]::FromFile($cloudPath)

function Draw-Icon([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $s = [single]$size / 256.0

  # Flat white tile with a hairline rim, so the pink cloud stays crisp on light and dark taskbars.
  $pad = 6 * $s
  $tile = New-Object System.Drawing.RectangleF($pad, $pad, (256 * $s - 2 * $pad), (256 * $s - 2 * $pad))
  $radius = 56 * $s
  $tilePath = New-RoundedRect $tile $radius
  $tileBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 255, 255))
  $g.FillPath($tileBrush, $tilePath)
  $tileBrush.Dispose()
  $rimPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(30, 38, 37, 35)), ([single](2.0 * $s))
  $g.DrawPath($rimPen, $tilePath)
  $rimPen.Dispose(); $tilePath.Dispose()

  # Pink cloud, centred and sized to span most of the tile.
  $side = 240 * $s
  $off = (256 * $s - $side) / 2
  $dest = New-Object System.Drawing.RectangleF($off, $off, $side, $side)
  $g.DrawImage($cloud, $dest)

  $g.Dispose()
  return $bmp
}

function Save-Png($bmp, $path) {
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
}

# 512px master PNG (window/linux icon)
$big = Draw-Icon 512
Save-Png $big (Join-Path $res "icon.png")
$big.Dispose()

# 32px tray PNG
$tray = Draw-Icon 32
Save-Png $tray (Join-Path $res "tray.png")
$tray.Dispose()

# Multi-size ICO with PNG-compressed entries (16..256)
$sizes = @(16, 24, 32, 48, 64, 128, 256)
$pngs = @()
foreach ($sz in $sizes) {
  $b = Draw-Icon $sz
  $ms = New-Object System.IO.MemoryStream
  $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += ,@($sz, $ms.ToArray())
  $b.Dispose(); $ms.Dispose()
}
$icoPath = Join-Path $res "icon.ico"
$fs = [System.IO.File]::Create($icoPath)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$pngs.Count)
$offset = 6 + 16 * $pngs.Count
foreach ($entry in $pngs) {
  $sz = $entry[0]; $data = $entry[1]
  $dim = if ($sz -ge 256) { 0 } else { $sz }
  $bw.Write([byte]$dim); $bw.Write([byte]$dim); $bw.Write([byte]0); $bw.Write([byte]0)
  $bw.Write([uint16]1); $bw.Write([uint16]32)
  $bw.Write([uint32]$data.Length); $bw.Write([uint32]$offset)
  $offset += $data.Length
}
foreach ($entry in $pngs) { $bw.Write([byte[]]$entry[1]) }
$bw.Flush(); $bw.Close(); $fs.Close()
$cloud.Dispose()

Write-Host "Icons written to $res"
