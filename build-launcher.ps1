$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -ne 'Desktop') {
    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    & $windowsPowerShell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath
    if ($LASTEXITCODE -ne 0) { throw 'Windows GUI 실행기 빌드에 실패했습니다.' }
    return
}
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$target = Join-Path $PSScriptRoot 'IntegratedAI.Launcher.exe'
if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw 'Launcher.cs를 찾지 못했습니다.' }
$temporary = Join-Path $PSScriptRoot ("IntegratedAI.Launcher.build_{0}.exe" -f [guid]::NewGuid().ToString('N'))
try {
    Add-Type -Path $source -ReferencedAssemblies 'System.Windows.Forms' -OutputAssembly $temporary -OutputType WindowsApplication -ErrorAction Stop
    if (-not (Test-Path -LiteralPath $temporary -PathType Leaf)) { throw '실행기 생성에 실패했습니다.' }
    if (Test-Path -LiteralPath $target -PathType Leaf) {
        $backup = Join-Path $PSScriptRoot ("IntegratedAI.Launcher.backup_{0}.exe" -f [DateTime]::UtcNow.ToString('yyyyMMddTHHmmss'))
        Copy-Item -LiteralPath $target -Destination $backup -ErrorAction Stop
    }
    Move-Item -LiteralPath $temporary -Destination $target -Force -ErrorAction Stop
    Write-Output "콘솔 없는 실행기 생성: $target"
} finally {
    if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        Remove-Item -LiteralPath $temporary -ErrorAction SilentlyContinue
    }
}
