Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Name NativeWindow -Namespace IntegratedAI -MemberDefinition '
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
'

# Native Windows folder picker (IFileOpenDialog with FOS_PICKFOLDERS) instead of
# the legacy SHBrowseForFolder-style FolderBrowserDialog: gives the user the
# modern Explorer-style dialog with an address/path bar and direct folder
# selection, without adding any external package.
Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

namespace IntegratedAI {
    [Flags]
    public enum FOS : uint {
        PICKFOLDERS = 0x20,
        FORCEFILESYSTEM = 0x40,
        NOCHANGEDIR = 0x8
    }

    public enum SIGDN : uint {
        FILESYSPATH = 0x80058000
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IShellItem {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(SIGDN sigdnName, out IntPtr ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IFileDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(FOS fos);
        void GetOptions(out FOS pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int fdap);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
    }

    public static class NativeFolderPicker {
        private static readonly Guid FileOpenDialogClsid = new Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7");

        // Returns the chosen folder's filesystem path, or null if the user
        // cancelled. Throws on any unexpected COM failure so the caller can
        // surface a clear error instead of silently doing nothing.
        public static string Pick(IntPtr owner, string title) {
            Type comType = Type.GetTypeFromCLSID(FileOpenDialogClsid);
            if (comType == null) throw new InvalidOperationException("시스템 폴더 선택 창 COM 구성 요소를 찾을 수 없습니다.");
            object instance = Activator.CreateInstance(comType);
            IFileDialog dialog = (IFileDialog)instance;
            try {
                dialog.SetOptions(FOS.PICKFOLDERS | FOS.FORCEFILESYSTEM | FOS.NOCHANGEDIR);
                if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);
                int hr = dialog.Show(owner);
                const int ERROR_CANCELLED = unchecked((int)0x800704C7);
                if (hr == ERROR_CANCELLED) return null;
                if (hr != 0) throw new InvalidOperationException("폴더 선택 창을 열지 못했습니다 (HRESULT 0x" + hr.ToString("X8") + ").");
                IShellItem item;
                dialog.GetResult(out item);
                try {
                    IntPtr pathPtr;
                    item.GetDisplayName(SIGDN.FILESYSPATH, out pathPtr);
                    try { return Marshal.PtrToStringUni(pathPtr); }
                    finally { if (pathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(pathPtr); }
                } finally {
                    Marshal.ReleaseComObject(item);
                }
            } finally {
                Marshal.ReleaseComObject(dialog);
            }
        }
    }
}
'@

# The desktop app window (Edge in --app mode) can keep OS foreground focus,
# so an owner-less dialog may open behind it. A tiny invisible TopMost owner
# window, forced to the foreground, brings the dialog with it.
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

try {
    $selected = [IntegratedAI.NativeFolderPicker]::Pick($owner.Handle, '작업 폴더를 선택하세요 (원본은 읽기 전용)')
    if ($selected) {
        [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
        Write-Output $selected
    }
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
} finally {
    $owner.Close()
    $owner.Dispose()
}
