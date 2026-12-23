# Makes the openSee icon set (resources/icon.png, icon.ico, tray.png) with no external tools.
# The mark is the openSee sea-glass crab: a coral-and-porcelain crab on a deep-sea glass tile.
Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$res = Join-Path $root "resources"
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

function Draw-Icon([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $s = [single]$size / 256.0

  # Rounded deep-sea glass tile: midnight teal gradient with a thin inner rim highlight.
  $pad = 5 * $s
  $tile = New-Object System.Drawing.RectangleF($pad, $pad, (256 * $s - 2 * $pad), (256 * $s - 2 * $pad))
  $radius = 58 * $s
  $tilePath = New-RoundedRect $tile $radius
  $tileGrad = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $tile,
    [System.Drawing.Color]::FromArgb(255, 26, 58, 74),
    [System.Drawing.Color]::FromArgb(255, 8, 22, 32),
    58
  )
  $g.FillPath($tileGrad, $tilePath)

  # Soft turquoise + coral light blooms inside the tile, like light caught in sea glass.
  $oldClip = $g.Clip
  $g.SetClip($tilePath)
  function Add-Bloom($cx, $cy, $rx, $ry, $r, $gr, $b, $alpha) {
    $ell = New-Object System.Drawing.RectangleF((($cx - $rx) * $s), (($cy - $ry) * $s), (2 * $rx * $s), (2 * $ry * $s))
    $bloom = New-Object System.Drawing.Drawing2D.GraphicsPath
    $bloom.AddEllipse($ell)
    $pgb = New-Object System.Drawing.Drawing2D.PathGradientBrush($bloom)
    $pgb.CenterColor = [System.Drawing.Color]::FromArgb($alpha, $r, $gr, $b)
    $pgb.SurroundColors = @([System.Drawing.Color]::FromArgb(0, $r, $gr, $b))
    $g.FillEllipse($pgb, $ell)
    $pgb.Dispose()
    $bloom.Dispose()
  }
  Add-Bloom 46 34 150 120 120 214 236 96
  Add-Bloom 226 238 150 125 255 118 84 76
  $g.Clip = $oldClip

  # Inset hairline rim keeps the tile crisp on both light and dark taskbars.
  $rimInset = 2.2 * $s
  $rimRect = New-Object System.Drawing.RectangleF(($tile.X + $rimInset), ($tile.Y + $rimInset), ($tile.Width - 2 * $rimInset), ($tile.Height - 2 * $rimInset))
  $rimPath = New-RoundedRect $rimRect ($radius - $rimInset)
  $rimPen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(46, 255, 255, 255)), ([single](2.0 * $s))
  $g.DrawPath($rimPen, $rimPath)
  $rimPen.Dispose(); $rimPath.Dispose()

  # Mascot geometry lives in a 40x40 box (same silhouette as the in-app Mascot).
  $k = 4.5 * $s
  $ox = 38 * $s
  $oy = 43 * $s
  function P([single]$x, [single]$y) {
    return [System.Drawing.PointF]::new(($x * $k + $ox), ($y * $k + $oy))
  }
  function Q([single]$x, [single]$y, [bool]$mirror) {
    if ($mirror) { $x = 40 - $x }
    return [System.Drawing.PointF]::new(($x * $k + $ox), ($y * $k + $oy))
  }

  $porcelain = [System.Drawing.Color]::FromArgb(255, 246, 239, 228)
  $deepInk = [System.Drawing.Color]::FromArgb(255, 13, 28, 38)
  $coral = [System.Drawing.Color]::FromArgb(255, 255, 118, 84)
  $coralHi = [System.Drawing.Color]::FromArgb(255, 255, 146, 112)

  # Legs: four short cream curves with round caps.
  $legPen = New-Object System.Drawing.Pen ($porcelain), ([single](2.15 * $k))
  $legPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $legPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $legs = @(
    @(11.6, 24.4, 9.4, 25.0, 7.9, 26.3, 7.1, 28.0),
    @(14.4, 28.3, 13.2, 29.5, 12.5, 30.8, 12.2, 32.1),
    @(28.4, 24.4, 30.6, 25.0, 32.1, 26.3, 32.9, 28.0),
    @(25.6, 28.3, 26.8, 29.5, 27.5, 30.8, 27.8, 32.1)
  )
  foreach ($l in $legs) {
    $g.DrawBezier($legPen, (P $l[0] $l[1]), (P $l[2] $l[3]), (P $l[4] $l[5]), (P $l[6] $l[7]))
  }

  # Arms: short coral links from the shell to each pincer.
  $armPen = New-Object System.Drawing.Pen ($coral), ([single](2.9 * $k))
  $armPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $armPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawBezier($armPen, (P 13.4 18.6), (P 11.8 17.6), (P 10.4 16.6), (P 9.4 15.8))
  $g.DrawBezier($armPen, (P 26.6 18.6), (P 28.2 17.6), (P 29.6 16.6), (P 30.6 15.8))

  # Pincers: one hand-drawn path, mirrored for the right claw, filled with a coral gradient.
  function New-ClawPath([bool]$mirror) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $p.StartFigure()
    $p.AddBezier((Q 10.2 15.7 $mirror), (Q 7.3 15.3 $mirror), (Q 4.3 13.3 $mirror), (Q 3.4 9.8 $mirror))
    $p.AddBezier((Q 3.4 9.8 $mirror), (Q 2.8 7.6 $mirror), (Q 3.2 5.2 $mirror), (Q 4.3 3.7 $mirror))
    $p.AddBezier((Q 4.3 3.7 $mirror), (Q 4.6 3.3 $mirror), (Q 5.2 3.4 $mirror), (Q 5.4 3.9 $mirror))
    $p.AddBezier((Q 5.4 3.9 $mirror), (Q 5.8 5.0 $mirror), (Q 6.2 6.3 $mirror), (Q 6.6 7.5 $mirror))
    $p.AddBezier((Q 6.6 7.5 $mirror), (Q 6.7 7.9 $mirror), (Q 7.0 8.2 $mirror), (Q 7.3 7.9 $mirror))
    $p.AddBezier((Q 7.3 7.9 $mirror), (Q 8.0 6.8 $mirror), (Q 8.8 5.3 $mirror), (Q 9.6 3.9 $mirror))
    $p.AddBezier((Q 9.6 3.9 $mirror), (Q 9.9 3.4 $mirror), (Q 10.5 3.4 $mirror), (Q 10.7 3.9 $mirror))
    $p.AddBezier((Q 10.7 3.9 $mirror), (Q 11.1 5.8 $mirror), (Q 11.2 8.2 $mirror), (Q 11.8 10.3 $mirror))
    $p.AddBezier((Q 11.8 10.3 $mirror), (Q 12.2 12.0 $mirror), (Q 11.9 14.0 $mirror), (Q 10.7 15.5 $mirror))
    $p.AddBezier((Q 10.7 15.5 $mirror), (Q 10.2 15.7 $mirror), (Q 10.2 15.7 $mirror), (Q 10.2 15.7 $mirror))
    $p.CloseFigure()
    return $p
  }
  $clawRect = New-Object System.Drawing.RectangleF($ox, ($oy + 3.2 * $k), (40 * $k), (13 * $k))
  $clawBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush($clawRect, $coralHi, $coral, 90)
  $clawL = New-ClawPath $false
  $clawR = New-ClawPath $true
  $g.FillPath($clawBrush, $clawL)
  $g.FillPath($clawBrush, $clawR)

  # Shell: porcelain carapace.
  $shell = New-Object System.Drawing.Drawing2D.GraphicsPath
  $shell.StartFigure()
  $shell.AddBezier((P 20 15.6), (P 25.9 15.6), (P 30.5 18.7), (P 30.5 22.9))
  $shell.AddBezier((P 30.5 22.9), (P 30.5 27.1), (P 25.9 30.0), (P 20 30.0))
  $shell.AddBezier((P 20 30.0), (P 14.1 30.0), (P 9.5 27.1), (P 9.5 22.9))
  $shell.AddBezier((P 9.5 22.9), (P 9.5 18.7), (P 14.1 15.6), (P 20 15.6))
  $shell.CloseFigure()
  $g.FillPath((New-Object System.Drawing.SolidBrush ($porcelain)), $shell)

  # Face: two calm eyes and a small smile in the deep tile ink.
  $inkBrush = New-Object System.Drawing.SolidBrush ($deepInk)
  $g.FillEllipse($inkBrush, (New-Object System.Drawing.RectangleF(((15.7 - 1.95) * $k + $ox), ((21.4 - 2.2) * $k + $oy), (3.9 * $k), (4.4 * $k))))
  $g.FillEllipse($inkBrush, (New-Object System.Drawing.RectangleF(((24.3 - 1.95) * $k + $ox), ((21.4 - 2.2) * $k + $oy), (3.9 * $k), (4.4 * $k))))
  $smilePen = New-Object System.Drawing.Pen ($deepInk), ([single](1.7 * $k))
  $smilePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $smilePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawBezier($smilePen, (P 17.4 25.4), (P 18.8 26.6), (P 21.2 26.6), (P 22.6 25.4))

  $inkBrush.Dispose(); $smilePen.Dispose(); $shell.Dispose()
  $clawBrush.Dispose(); $clawL.Dispose(); $clawR.Dispose()
  $armPen.Dispose(); $legPen.Dispose()
  $tileGrad.Dispose(); $tilePath.Dispose()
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

Write-Host "Icons written to $res"
