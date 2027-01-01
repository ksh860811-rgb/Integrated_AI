$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw 'Node.js 20 이상이 필요합니다. node --version을 확인하세요.'
}
Write-Host 'Integrated AI Workbench: http://127.0.0.1:8765'
Write-Host '종료하려면 이 터미널에서 Ctrl+C를 누르세요.'
& node (Join-Path $PSScriptRoot 'server.mjs')
exit $LASTEXITCODE
