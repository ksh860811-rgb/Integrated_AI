param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$projectRoot = $PSScriptRoot
$serverProcess = $null

function Show-LaunchError {
    param([string]$Message)
    try {
        Add-Type -AssemblyName PresentationFramework
        [System.Windows.MessageBox]::Show($Message, 'Integrated AI 실행 오류', 'OK', 'Error') | Out-Null
    } catch {
        Write-Error $Message
    }
}

function Test-Workbench {
    param([string]$Address)
    try {
        $response = Invoke-RestMethod -Uri "$Address/api/health" -TimeoutSec 2
        return $response.name -eq 'Integrated AI Workbench'
    } catch {
        return $false
    }
}

function Wait-ForAppWindowClose {
    param(
        [System.Diagnostics.Process]$LauncherProcess,
        [string]$ProfileDirectory
    )
    # Chromium browsers hand off to an already-running instance and exit the
    # launching process immediately while the real window stays open under a
    # different msedge.exe process. Waiting only on $LauncherProcess would make
    # the app look closed (and the server get killed) while the window is still
    # on screen, so also poll for any msedge.exe still using our profile dir.
    $LauncherProcess.WaitForExit()
    while ($true) {
        $stillOpen = $null
        try {
            $stillOpen = Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe'" -ErrorAction Stop |
                Where-Object { $_.CommandLine -and $_.CommandLine.Contains($ProfileDirectory) }
        } catch {
            break
        }
        if (-not $stillOpen) { break }
        Start-Sleep -Milliseconds 500
    }
}

try {
    $config = Get-Content -LiteralPath (Join-Path $projectRoot 'config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config.host -ne '127.0.0.1' -or [int]$config.port -lt 1 -or [int]$config.port -gt 65535) {
        throw 'config.json의 로컬 주소와 포트를 확인하세요.'
    }
    $node = Get-Command node -ErrorAction Stop
    $edgeCandidates = @(
        (Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft\Edge\Application\msedge.exe'),
        (Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Microsoft\Edge\Application\msedge.exe')
    )
    $edge = $edgeCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $edge) { throw 'Microsoft Edge를 찾지 못했습니다.' }
    $address = "http://127.0.0.1:$($config.port)"

    if ($CheckOnly) {
        Write-Output "Node: $($node.Source)"
        Write-Output "App window engine: $edge"
        Write-Output "Local address: $address"
        exit 0
    }

    if (-not (Test-Workbench $address)) {
        $logDirectory = Join-Path $projectRoot 'runs\_desktop_logs'
        New-Item -ItemType Directory -Path $logDirectory -Force | Out-Null
        $logStem = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmss') + '_' + [guid]::NewGuid().ToString('N').Substring(0, 8)
        $stdoutLog = Join-Path $logDirectory "$logStem.stdout.log"
        $stderrLog = Join-Path $logDirectory "$logStem.stderr.log"
        $serverScript = Join-Path $projectRoot 'server.mjs'
        $serverProcess = Start-Process -FilePath $node.Source -ArgumentList "`"$serverScript`"" `
            -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
        $ready = $false
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            Start-Sleep -Milliseconds 250
            if (Test-Workbench $address) { $ready = $true; break }
            if ($serverProcess.HasExited) { break }
        }
        if (-not $ready) {
            throw "로컬 서버가 시작되지 않았습니다. 로그: $stderrLog"
        }
    }

    try {
        $trayScript = Join-Path $projectRoot 'notification-tray.ps1'
        $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        if ((Test-Path -LiteralPath $trayScript -PathType Leaf) -and (Test-Path -LiteralPath $windowsPowerShell -PathType Leaf)) {
            $trayArguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -STA -File `"$trayScript`" -Port $($config.port) -ProjectRoot `"$projectRoot`""
            Start-Process -FilePath $windowsPowerShell -ArgumentList $trayArguments -WindowStyle Hidden | Out-Null
        }
    } catch {
        try {
            $trayLogDirectory = Join-Path $projectRoot 'runs\_desktop_logs'
            New-Item -ItemType Directory -Path $trayLogDirectory -Force | Out-Null
            $trayLogFile = Join-Path $trayLogDirectory ('tray_launch_' + [DateTime]::UtcNow.ToString('yyyyMMdd') + '.log')
            Add-Content -LiteralPath $trayLogFile -Value "[$([DateTime]::UtcNow.ToString('o'))] 알림 트레이 헬퍼 시작 실패: $($_.Exception.Message)" -Encoding UTF8
        } catch { }
    }

    $profileDirectory = Join-Path $projectRoot '.desktop-profile'
    New-Item -ItemType Directory -Path $profileDirectory -Force | Out-Null
    $edgeArgs = @("--app=$address", "--user-data-dir=`"$profileDirectory`"", '--no-first-run', '--disable-background-mode')
    $windowProcess = Start-Process -FilePath $edge -ArgumentList $edgeArgs -PassThru
    Wait-ForAppWindowClose -LauncherProcess $windowProcess -ProfileDirectory $profileDirectory
} catch {
    Show-LaunchError $_.Exception.Message
    exit 1
} finally {
    if ($serverProcess -and -not $serverProcess.HasExited) {
        $activeRuns = @()
        try {
            $activeRuns = @( (Invoke-RestMethod -Uri "$address/api/runs" -TimeoutSec 2).runs | Where-Object { $_.status -eq 'running' } )
        } catch { }
        if ($activeRuns.Count -eq 0) {
            Stop-Process -Id $serverProcess.Id -ErrorAction SilentlyContinue
        }
    }
}
