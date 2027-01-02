# Makes the OpenSee icon set (resources/icon.png, icon.ico, tray.png).
#
# The mark is a chunky PIXEL-ART pink mouse cursor, hand-authored on a 16x16
# grid. Integer-multiple sizes (16/32/48/64/128/256/512) are exact block
# upscales; the in-between Windows sizes (20/24/40) use nearest-neighbour so
# every frame keeps hard, deliberately pixelated edges.
#
# Run:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/make-icons.ps1 -WriteResources
#       (without -WriteResources it only writes preview sheets to %TEMP%)
param([switch]$WriteResources)

Add-Type -AssemblyName System.Drawing
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$res  = Join-Path $root 'resources'
$temp = [System.IO.Path]::GetTempPath()
$N = 16

# ---------------------------------------------------------------------------
# Hand-authored artwork (16 rows x 16 cols).
#   .  transparent
#   K  deep raspberry outline (auto-dilated around the body below)
#   W  gleam / brightest pink
#   L  light pink (top-left lit edges)
#   P  main hot pink
#   D  shaded pink (bottom / right edges)
# Only body cells (W/L/P/D) are listed; the K outline is generated from them.
# ---------------------------------------------------------------------------
$artRows = @(
  '................', # 0
  '..W.............', # 1  tip gleam
  '..LL............', # 2
  '..LPPL..........', # 3
  '..LPPPL.........', # 4
  '..LPPPPPL.......', # 5
  '..LPPPPPPPL.....', # 6
  '..LPPPPPPPPL....', # 7
  '..LPPPPPPDDDDD..', # 8  wing underside shade
  '..LPD.PPD.......', # 9  barb + stem
  '..LD...PPD......', # 10
  '..D....PPD......', # 11 barb foot
  '........PPD.....', # 12
  '........DDD.....', # 13 tail foot shade
  '................', # 14
  '................'  # 15
)
if ($artRows.Count -ne $N) { throw "art must have $N rows (has $($artRows.Count))" }
for ($r = 0; $r -lt $N; $r++) {
  if ($artRows[$r].Length -ne $N) { throw "art row $r must be $N chars (was $($artRows[$r].Length)): '$($artRows[$r])'" }
}

$palette = @{
  'K' = [System.Drawing.Color]::FromArgb(255, 116, 19,  66)  # raspberry outline
  'W' = [System.Drawing.Color]::FromArgb(255, 255, 226, 241)  # gleam
  'L' = [System.Drawing.Color]::FromArgb(255, 255, 158, 209)  # light pink
  'P' = [System.Drawing.Color]::FromArgb(255, 255,  82, 164)  # main pink
  'D' = [System.Drawing.Color]::FromArgb(255, 219,  40, 130)  # shade pink
}
$bodyKeys = @('W', 'L', 'P', 'D')

function Build-Grid {
  $body = New-Object 'bool[,]' $N, $N
  $color = New-Object 'string[,]' $N, $N
  for ($r = 0; $r -lt $N; $r++) {
    for ($c = 0; $c -lt $N; $c++) {
      $ch = [string]$artRows[$r][$c]
      if ($bodyKeys -contains $ch) { $body[$r, $c] = $true; $color[$r, $c] = $ch }
      elseif ($ch -eq 'K') { $color[$r, $c] = 'K' }
    }
  }

  # 1-cell 8-neighbour outline around the body.
  $outline = New-Object 'bool[,]' $N, $N
  for ($r = 0; $r -lt $N; $r++) {
    for ($c = 0; $c -lt $N; $c++) {
      if ($body[$r, $c]) { continue }
      for ($dr = -1; $dr -le 1; $dr++) {
        for ($dc = -1; $dc -le 1; $dc++) {
          if ($dr -eq 0 -and $dc -eq 0) { continue }
          $rr = $r + $dr; $cc = $c + $dc
          if ($rr -ge 0 -and $rr -lt $N -and $cc -ge 0 -and $cc -lt $N -and $body[$rr, $cc]) {
            $outline[$r, $c] = $true
          }
        }
      }
    }
  }

  $grid = New-Object 'string[,]' $N, $N
  for ($r = 0; $r -lt $N; $r++) {
    for ($c = 0; $c -lt $N; $c++) {
      if ($body[$r, $c]) { $grid[$r, $c] = $color[$r, $c] }
      elseif ($outline[$r, $c] -or $color[$r, $c] -eq 'K') { $grid[$r, $c] = 'K' }
    }
  }
  return ,$grid
}

function New-IconBitmap([string[,]]$grid, [int]$size) {
  $bmp = New-Object System.Drawing.Bitmap $size, $size, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::Transparent)

  if (($size % $N) -eq 0) {
    # Exact block upscale: perfectly hard, even pixels.
    $scale = [int]($size / $N)
    $brushes = @{}
    try {
      for ($r = 0; $r -lt $N; $r++) {
        for ($c = 0; $c -lt $N; $c++) {
          $key = $grid[$r, $c]
          if (-not $key) { continue }
          if (-not $brushes.ContainsKey($key)) { $brushes[$key] = New-Object System.Drawing.SolidBrush $palette[$key] }
          $g.FillRectangle($brushes[$key], ($c * $scale), ($r * $scale), $scale, $scale)
        }
      }
    } finally {
      foreach ($b in $brushes.Values) { $b.Dispose() }
    }
  } else {
    # Fractional size: nearest-neighbour from the 16px master, still hard-edged.
    $master = New-IconBitmap $grid $N
    try {
      $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
      $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
      $g.DrawImage($master, 0, 0, $size, $size)
    } finally { $master.Dispose() }
  }
  $g.Dispose()
  return $bmp
}

function Save-Png([System.Drawing.Bitmap]$bmp, [string]$path) {
  $bmp.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
}

# Encode one frame as an ICO image blob: uncompressed 32bpp DIB for <=64px
# (universal compatibility with rcedit / shell / GDI+), PNG for 128/256.
function ConvertTo-IconEntry([System.Drawing.Bitmap]$bmp) {
  $w = $bmp.Width; $h = $bmp.Height
  if ($w -ge 128) {
    $pms = New-Object System.IO.MemoryStream
    $bmp.Save($pms, [System.Drawing.Imaging.ImageFormat]::Png)
    $png = $pms.ToArray(); $pms.Dispose()
    return ,$png
  }

  $rect = New-Object System.Drawing.Rectangle 0, 0, $w, $h
  $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  try {
    $stride = $data.Stride
    $raw = New-Object byte[] ($stride * $h)
    [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $raw, 0, $raw.Length)
  } finally { $bmp.UnlockBits($data) }

  # XOR colour plane, stored bottom-up.
  $xorStride = $w * 4
  $xor = New-Object byte[] ($xorStride * $h)
  for ($y = 0; $y -lt $h; $y++) {
    [Array]::Copy($raw, ($y * $stride), $xor, (($h - 1 - $y) * $xorStride), $xorStride)
  }
  # AND mask: rows padded to 4 bytes; all zero because alpha carries transparency.
  $andRow = ([int][Math]::Floor(($w + 31) / 32.0)) * 4
  $and = New-Object byte[] ($andRow * $h)

  $ms = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($ms)
  try {
    $bw.Write([uint32]40)                 # BITMAPINFOHEADER size
    $bw.Write([int32]$w)
    $bw.Write([int32]($h * 2))            # ICO DIB height = XOR + AND
    $bw.Write([uint16]1)                  # planes
    $bw.Write([uint16]32)                 # bpp
    $bw.Write([uint32]0)                  # BI_RGB
    $bw.Write([uint32]($xor.Length + $and.Length))
    $bw.Write([int32]0); $bw.Write([int32]0)
    $bw.Write([uint32]0); $bw.Write([uint32]0)
    $bw.Write([byte[]]$xor)
    $bw.Write([byte[]]$and)
    $bw.Flush()
    $blob = $ms.ToArray()
  } finally { $bw.Close(); $ms.Close() }
  return ,$blob
}

function Save-Ico([string[,]]$grid, [int[]]$sizes, [string]$path) {
  $frames = @()
  foreach ($sz in $sizes) {
    $b = New-IconBitmap $grid $sz
    try {
      $blob = ConvertTo-IconEntry $b
      $frames += ,@($sz, $blob)
    } finally { $b.Dispose() }
  }
  $fs = [System.IO.File]::Create($path)
  $bw = New-Object System.IO.BinaryWriter($fs)
  try {
    $bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$frames.Count)
    $offset = 6 + 16 * $frames.Count
    foreach ($f in $frames) {
      $sz = [int]$f[0]; $data = [byte[]]$f[1]
      $dim = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
      $bw.Write($dim); $bw.Write($dim); $bw.Write([byte]0); $bw.Write([byte]0)
      $bw.Write([uint16]1); $bw.Write([uint16]32)
      $bw.Write([uint32]$data.Length); $bw.Write([uint32]$offset)
      $offset += $data.Length
    }
    foreach ($f in $frames) { $bw.Write([byte[]]$f[1]) }
    $bw.Flush()
  } finally { $bw.Close(); $fs.Close() }
}

function Save-GridPreview([string[,]]$grid, [string]$path) {
  $z = 26; $pad = 30; $span = $N * $z
  $bmp = New-Object System.Drawing.Bitmap ($span + 2 * $pad), ($span + 2 * $pad)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::FromArgb(255, 88, 88, 96))
  $brushes = @{}
  for ($r = 0; $r -lt $N; $r++) {
    for ($c = 0; $c -lt $N; $c++) {
      $key = $grid[$r, $c]
      if (-not $key) { continue }
      if (-not $brushes.ContainsKey($key)) { $brushes[$key] = New-Object System.Drawing.SolidBrush $palette[$key] }
      $g.FillRectangle($brushes[$key], ($pad + $c * $z), ($pad + $r * $z), $z, $z)
    }
  }
  $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(46, 0, 0, 0)), 1
  for ($i = 0; $i -le $N; $i++) {
    $p = $pad + $i * $z
    $g.DrawLine($pen, $p, $pad, $p, $pad + $span)
    $g.DrawLine($pen, $pad, $p, $pad + $span, $p)
  }
  $pen.Dispose(); foreach ($b in $brushes.Values) { $b.Dispose() }; $g.Dispose()
  Save-Png $bmp $path; $bmp.Dispose()
}

function Save-SizeSheet([string[,]]$grid, [string]$path) {
  $sizes = @(16, 20, 24, 32, 40, 48, 64, 128)
  $colW = 132; $W = 24 + $sizes.Count * $colW + 12; $H = 372
  $bmp = New-Object System.Drawing.Bitmap $W, $H
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
  $g.Clear([System.Drawing.Color]::FromArgb(255, 238, 238, 242))
  $font = New-Object System.Drawing.Font 'Segoe UI', 9
  $titleFont = New-Object System.Drawing.Font 'Segoe UI Semibold', 11
  $darkCard = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 32, 32, 38))
  $muted = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 90, 90, 100))
  $g.DrawString('opensee pixel-cursor icon preview', $titleFont, $muted, 24, 12)
  $sf = New-Object System.Drawing.StringFormat
  $sf.Alignment = [System.Drawing.StringAlignment]::Center
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $colX = 24 + $i * $colW
    $cardX = $colX + 6; $card = 118
    $g.FillRectangle([System.Drawing.Brushes]::White, $cardX, 40, $card, $card)
    $icon = New-IconBitmap $grid $sz
    $ix = $cardX + [int](($card - $sz) / 2); $iy = 40 + [int](($card - $sz) / 2)
    $g.DrawImage($icon, $ix, $iy, $sz, $sz)
    $g.DrawString("$sz", $font, $muted, [System.Drawing.RectangleF]::new($colX, 162, $colW, 18), $sf)
    $icon.Dispose()
    $g.FillRectangle($darkCard, $cardX, 196, $card, $card)
    $icon = New-IconBitmap $grid $sz
    $ix = $cardX + [int](($card - $sz) / 2); $iy = 196 + [int](($card - $sz) / 2)
    $g.DrawImage($icon, $ix, $iy, $sz, $sz)
    $g.DrawString("$sz", $font, $muted, [System.Drawing.RectangleF]::new($colX, 318, $colW, 18), $sf)
    $icon.Dispose()
  }
  $sf.Dispose(); $font.Dispose(); $titleFont.Dispose(); $darkCard.Dispose(); $muted.Dispose(); $g.Dispose()
  Save-Png $bmp $path; $bmp.Dispose()
}

# Emit the same resolved grid as a TS module consumed by the in-app <Mascot>.
function Export-CursorArtTs([string[,]]$grid, [string]$path) {
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.AppendLine('// AUTO-GENERATED by scripts/make-icons.ps1. Do not edit by hand.')
  [void]$sb.AppendLine('// The 16x16 pink pixel cursor used by the in-app <Mascot> logo.')
  [void]$sb.AppendLine('// It is the exact same grid rendered into resources/icon.png / icon.ico / tray.png.')
  [void]$sb.AppendLine('export const CURSOR_COLORS: Readonly<Record<string, string>> = {')
  foreach ($k in @('K', 'W', 'L', 'P', 'D')) {
    $col = $palette[$k]
    $hex = ('#{0:X2}{1:X2}{2:X2}' -f $col.R, $col.G, $col.B)
    [void]$sb.AppendLine(('  {0}: ''{1}'', ' -f $k, $hex))
  }
  [void]$sb.AppendLine('};')
  [void]$sb.AppendLine('')
  [void]$sb.AppendLine('export const CURSOR_ROWS: readonly string[] = [')
  for ($r = 0; $r -lt $N; $r++) {
    $line = ''
    for ($c = 0; $c -lt $N; $c++) { $k = $grid[$r, $c]; $line += $(if ($k) { $k } else { '.' }) }
    [void]$sb.AppendLine(('  ''{0}'', ' -f $line))
  }
  [void]$sb.AppendLine('] as const;')
  [System.IO.File]::WriteAllText($path, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "TS art exported: $path"
}

$grid = Build-Grid
Write-Host '=== resolved 16x16 grid ==='
for ($r = 0; $r -lt $N; $r++) {
  $line = ''
  for ($c = 0; $c -lt $N; $c++) { $k = $grid[$r, $c]; $line += $(if ($k) { $k } else { '.' }) }
  Write-Host $line
}
Save-GridPreview $grid (Join-Path $temp 'opensee-cursor-grid.png')
Save-SizeSheet  $grid (Join-Path $temp 'opensee-cursor-sizes.png')
Write-Host "preview grid : $(Join-Path $temp 'opensee-cursor-grid.png')"
Write-Host "preview sizes: $(Join-Path $temp 'opensee-cursor-sizes.png')"

if ($WriteResources) {
  New-Item -ItemType Directory -Force -Path $res | Out-Null

  $icon512 = New-IconBitmap $grid 512
  Save-Png $icon512 (Join-Path $res 'icon.png')
  $icon512.Dispose()

  $tray32 = New-IconBitmap $grid 32
  Save-Png $tray32 (Join-Path $res 'tray.png')
  $tray32.Dispose()

  Save-Ico $grid @(16, 20, 24, 32, 40, 48, 64, 128, 256) (Join-Path $res 'icon.ico')

  Export-CursorArtTs $grid (Join-Path $root 'src\renderer\cursorArt.ts')

  Write-Host ""
  Write-Host "Pixel-cursor icons written to $res (icon.png, tray.png, icon.ico) + src/renderer/cursorArt.ts"
}
