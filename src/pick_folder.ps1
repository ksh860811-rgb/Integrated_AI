Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = '작업 폴더를 선택하세요 (원본은 읽기 전용)'
$dialog.ShowNewFolderButton = $false
try {
    if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        Write-Output $dialog.SelectedPath
    }
} finally {
    $dialog.Dispose()
}
