param(
    [int]$Port,
    [string]$ProjectRoot,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
if (-not $ProjectRoot) { $ProjectRoot = $PSScriptRoot }

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$script:logDirectory = Join-Path $ProjectRoot 'runs\_desktop_logs'
$script:seenIdsPath = Join-Path $ProjectRoot 'runs\_tray_seen_ids.json'
$script:maxSeenIds = 500

function Write-TrayLog {
    param([string]$Message)
    try {
        New-Item -ItemType Directory -Path $script:logDirectory -Force | Out-Null
        $logStem = [DateTime]::UtcNow.ToString('yyyyMMdd')
        $logFile = Join-Path $script:logDirectory "tray_$logStem.log"
        $line = "[{0}] {1}" -f ([DateTime]::UtcNow.ToString('o')), $Message
        Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    } catch { }
}

function Read-SeenIds {
    try {
        if (-not (Test-Path -LiteralPath $script:seenIdsPath -PathType Leaf)) { return @() }
        $raw = Get-Content -LiteralPath $script:seenIdsPath -Raw -Encoding UTF8
        if (-not $raw) { return @() }
        $parsed = $raw | ConvertFrom-Json
        if ($null -eq $parsed) { return @() }
        return @($parsed)
    } catch {
        Write-TrayLog "seen-id 캐시 읽기 실패: $($_.Exception.Message)"
        return @()
    }
}

function Save-SeenIds {
    param([string[]]$Ids)
    try {
        New-Item -ItemType Directory -Path (Split-Path -Parent $script:seenIdsPath) -Force | Out-Null
        $trimmed = $Ids | Select-Object -Last $script:maxSeenIds
        $tempPath = "$script:seenIdsPath.tmp"
        ($trimmed | ConvertTo-Json) | Set-Content -LiteralPath $tempPath -Encoding UTF8
        Move-Item -LiteralPath $tempPath -Destination $script:seenIdsPath -Force
    } catch {
        Write-TrayLog "seen-id 캐시 저장 실패: $($_.Exception.Message)"
    }
}

function New-BadgeIcon {
    param(
        [System.Drawing.Icon]$BaseIcon,
        [int]$Count
    )
    $size = 32
    $bitmap = New-Object System.Drawing.Bitmap $size, $size
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.DrawIcon($BaseIcon, (New-Object System.Drawing.Rectangle 0, 0, $size, $size))
        if ($Count -gt 0) {
            $label = if ($Count -gt 99) { '99+' } else { [string]$Count }
            $badgeRect = New-Object System.Drawing.Rectangle 14, 14, 18, 18
            $redBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::Red)
            try {
                $graphics.FillEllipse($redBrush, $badgeRect)
            } finally {
                $redBrush.Dispose()
            }
            $fontSize = if ($label.Length -gt 2) { 6 } else { 8 }
            $font = New-Object System.Drawing.Font 'Segoe UI', $fontSize, ([System.Drawing.FontStyle]::Bold)
            $whiteBrush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::White)
            $format = New-Object System.Drawing.StringFormat
            $format.Alignment = [System.Drawing.StringAlignment]::Center
            $format.LineAlignment = [System.Drawing.StringAlignment]::Center
            try {
                $graphics.DrawString($label, $font, $whiteBrush, ([System.Drawing.RectangleF]::new($badgeRect.X, $badgeRect.Y, $badgeRect.Width, $badgeRect.Height)), $format)
            } finally {
                $font.Dispose()
                $whiteBrush.Dispose()
                $format.Dispose()
            }
        }
        $hIcon = $bitmap.GetHicon()
        try {
            return [System.Drawing.Icon]::FromHandle($hIcon).Clone()
        } finally {
            [IntegratedAITrayNative.Native]::DestroyIcon($hIcon) | Out-Null
        }
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

if (-not ([System.Management.Automation.PSTypeName]'IntegratedAITrayNative').Type) {
    Add-Type -Namespace IntegratedAITrayNative -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool DestroyIcon(System.IntPtr handle);
'@ -ErrorAction Stop
}

function Get-BaseIcon {
    $icoPath = Join-Path $ProjectRoot 'integrated-ai.ico'
    if (Test-Path -LiteralPath $icoPath -PathType Leaf) {
        try {
            return New-Object System.Drawing.Icon $icoPath
        } catch {
            Write-TrayLog "아이콘 파일 로드 실패: $($_.Exception.Message)"
        }
    }
    return [System.Drawing.SystemIcons]::Application
}

if ($CheckOnly) {
    $baseIcon = Get-BaseIcon
    $badge = New-BadgeIcon -BaseIcon $baseIcon -Count 3
    $badge.Dispose()
    if ($baseIcon -ne [System.Drawing.SystemIcons]::Application) { $baseIcon.Dispose() }
    Write-Output 'OK'
    exit 0
}

$mutexName = 'Local\IntegratedAI_NotificationTray'
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, $mutexName, [ref]$createdNew)
if (-not $createdNew) {
    Write-TrayLog '이미 실행 중인 트레이 헬퍼가 있어 종료합니다.'
    exit 0
}

try {
    [System.Windows.Forms.Application]::EnableVisualStyles()

    $address = "http://127.0.0.1:$Port"
    $baseIcon = Get-BaseIcon
    $notifyIcon = New-Object System.Windows.Forms.NotifyIcon
    $notifyIcon.Icon = $baseIcon
    $notifyIcon.Text = 'Integrated AI'
    $notifyIcon.Visible = $true

    $menu = New-Object System.Windows.Forms.ContextMenuStrip
    $openItem = $menu.Items.Add('프로그램 열기')
    $exitItem = $menu.Items.Add('알림 종료')
    $notifyIcon.ContextMenuStrip = $menu

    $launcherPath = Join-Path $ProjectRoot 'IntegratedAI.Launcher.exe'
    $launchProgram = {
        try {
            if (Test-Path -LiteralPath $launcherPath -PathType Leaf) {
                Start-Process -FilePath $launcherPath
            }
        } catch {
            Write-TrayLog "실행기 시작 실패: $($_.Exception.Message)"
        }
    }

    $notifyIcon.add_MouseClick({
        param($notifySender, $notifyArgs)
        if ($notifyArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            & $launchProgram
        }
    })
    $openItem.add_Click({ & $launchProgram })

    $script:shouldExit = $false
    $exitItem.add_Click({ $script:shouldExit = $true; [System.Windows.Forms.Application]::Exit() })

    $seenIds = [System.Collections.Generic.List[string]]::new()
    foreach ($id in (Read-SeenIds)) { $seenIds.Add([string]$id) }
    $seenLookup = [System.Collections.Generic.HashSet[string]]::new([string[]]$seenIds)

    $script:lastBadgeCount = -1
    $script:unavailableSince = $null

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 4500

    $timer.add_Tick({
        try {
            $response = Invoke-RestMethod -Uri "$address/api/notifications" -TimeoutSec 3
            $script:unavailableSince = $null
            $total = [int]$response.total

            if ($total -ne $script:lastBadgeCount) {
                $newIcon = New-BadgeIcon -BaseIcon $baseIcon -Count $total
                $oldIcon = $notifyIcon.Icon
                $notifyIcon.Icon = $newIcon
                if ($oldIcon -and $oldIcon -ne $baseIcon) { $oldIcon.Dispose() }
                $notifyIcon.Text = "Integrated AI ($total)"
                $script:lastBadgeCount = $total
            }

            $newMessages = @()
            foreach ($chat in $response.chats) {
                foreach ($message in $chat.messages) {
                    $messageId = [string]$message.id
                    if (-not $seenLookup.Contains($messageId)) {
                        $newMessages += $message
                        $seenLookup.Add($messageId) | Out-Null
                        $seenIds.Add($messageId)
                    }
                }
            }

            if ($newMessages.Count -gt 0) {
                Save-SeenIds -Ids $seenIds
                $kindLabels = @{ issue = '확인할 이슈가 있습니다.'; decision = '결정이 필요합니다.'; result = '결과가 준비되었습니다.'; error = '오류가 발생했습니다.' }
                $distinctKinds = @($newMessages | ForEach-Object { [string]$_.kind } | Select-Object -Unique)
                $balloonText = if ($distinctKinds.Count -eq 1 -and $kindLabels.ContainsKey($distinctKinds[0])) {
                    $kindLabels[$distinctKinds[0]]
                } else {
                    "새 알림 $($newMessages.Count)건"
                }
                $notifyIcon.BalloonTipTitle = 'Integrated AI'
                $notifyIcon.BalloonTipText = $balloonText
                $notifyIcon.ShowBalloonTip(5000)
            }
        } catch {
            if (-not $script:unavailableSince) { $script:unavailableSince = [DateTime]::UtcNow }
            $elapsed = ([DateTime]::UtcNow - $script:unavailableSince).TotalSeconds
            Write-TrayLog "알림 폴링 실패: $($_.Exception.Message)"
            if ($elapsed -gt 60) {
                $script:shouldExit = $true
                [System.Windows.Forms.Application]::Exit()
            }
        }
    })
    $timer.Start()

    [System.Windows.Forms.Application]::Run()
} catch {
    Write-TrayLog "트레이 헬퍼 오류: $($_.Exception.Message)"
} finally {
    if ($timer) { $timer.Stop(); $timer.Dispose() }
    if ($notifyIcon) {
        $notifyIcon.Visible = $false
        if ($notifyIcon.Icon -and $notifyIcon.Icon -ne $baseIcon) { $notifyIcon.Icon.Dispose() }
        $notifyIcon.Dispose()
    }
    if ($baseIcon -and $baseIcon -ne [System.Drawing.SystemIcons]::Application) { $baseIcon.Dispose() }
    if ($menu) { $menu.Dispose() }
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
