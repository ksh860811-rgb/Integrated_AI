$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$iconPath = Join-Path $PSScriptRoot 'integrated-ai.ico'
$bitmap = [System.Drawing.Bitmap]::new(64, 64)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$background = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(11, 20, 34))
$orbitPen = [System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(87, 114, 153), 3)
$headBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(105, 220, 198))
$builderBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(145, 171, 233))
$reviewerBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(237, 169, 148))
$centerBrush = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(218, 231, 244))
try {
    $graphics.FillRectangle($background, 0, 0, 64, 64)
    $graphics.DrawEllipse($orbitPen, 8, 16, 48, 35)
    $graphics.FillEllipse($headBrush, 27, 7, 11, 11)
    $graphics.FillEllipse($builderBrush, 6, 40, 11, 11)
    $graphics.FillEllipse($reviewerBrush, 47, 40, 11, 11)
    $graphics.FillEllipse($centerBrush, 27, 27, 10, 10)
    $icon = [System.Drawing.Icon]::FromHandle($bitmap.GetHicon())
    $stream = [System.IO.File]::Create($iconPath)
    try { $icon.Save($stream) } finally { $stream.Dispose(); $icon.Dispose() }
} finally {
    $graphics.Dispose()
    $background.Dispose()
    $orbitPen.Dispose()
    $headBrush.Dispose()
    $builderBrush.Dispose()
    $reviewerBrush.Dispose()
    $centerBrush.Dispose()
    $bitmap.Dispose()
}
Write-Output "아이콘 생성: $iconPath"
