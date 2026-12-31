$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$launcher = Join-Path $projectRoot 'desktop.ps1'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw 'desktop.ps1을 찾지 못했습니다.' }
$iconPath = Join-Path $projectRoot 'integrated-ai.ico'
if (-not (Test-Path -LiteralPath $iconPath -PathType Leaf)) {
    & (Join-Path $projectRoot 'create-icon.ps1') | Out-Null
}
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $powershell -PathType Leaf)) { throw 'Windows PowerShell을 찾지 못했습니다.' }
$shortcutPath = Join-Path $projectRoot 'Integrated AI.lnk'
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $powershell
$shortcut.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
$shortcut.WorkingDirectory = $projectRoot
$shortcut.Description = 'Codex와 Claude가 협업하는 로컬 데스크톱 창'
$shortcut.IconLocation = $iconPath
$shortcut.Save()
Write-Output "바로가기 생성: $shortcutPath"
