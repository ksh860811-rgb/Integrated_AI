Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Name NativeWindow -Namespace IntegratedAI -MemberDefinition '
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'

# The desktop app window (Edge in --app mode) can keep OS foreground focus,
# so an owner-less FolderBrowserDialog may open behind it. A tiny invisible
# TopMost owner window, forced to the foreground, brings the dialog with it.
$owner = New-Object System.Windows.Forms.Form
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(0, 0)
$owner.FormBorderStyle = 'None'
$owner.ShowInTaskbar = $false
$owner.TopMost = $true
$owner.Opacity = 0
$owner.Show()
[IntegratedAI.NativeWindow]::ShowWindow($owner.Handle, 5) | Out-Null
[IntegratedAI.NativeWindow]::SetForegroundWindow($owner.Handle) | Out-Null
$owner.Activate()

$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '작업 폴더를 선택하세요 (원본은 읽기 전용)'
$dialog.ShowNewFolderButton = $false
try {
    if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        Write-Output $dialog.SelectedPath
    }
} finally {
    $dialog.Dispose()
    $owner.Close()
    $owner.Dispose()
}
