using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Windows.Forms;
using System.Threading;
using System.Runtime.InteropServices;

// Explorer delegates launches to the desktop process. Match the actual folder view,
// never a window title, a basename or the short-lived launcher's PID.
static class ExplorerFocus {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);

    static bool Same(string a, string b) {
        return String.Equals(a.TrimEnd('\\'), b.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    }

    // Only these native errors are part of the helper's exit-code contract.
    static int Failure(Exception error) {
        var native = error as System.ComponentModel.Win32Exception;
        if (native != null && (native.NativeErrorCode == 740 || native.NativeErrorCode == 5 || native.NativeErrorCode == 1314))
            return native.NativeErrorCode;
        if (error is UnauthorizedAccessException || error is System.Security.SecurityException) return 5;
        int hr = Marshal.GetHRForException(error);
        if (hr == unchecked((int)0x800702E4)) return 740;
        return hr == unchecked((int)0x80070005) ? 5 : 1;
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "resources") return WindowsUsage.Write();
        if (args.Length == 2 && args[0] == "copy-file") {
            try {
                if ((File.GetAttributes(args[1]) & FileAttributes.Directory) != 0) return 2;
                Clipboard.SetFileDropList(new System.Collections.Specialized.StringCollection { args[1] });
                return 0;
            } catch (Exception error) { return Failure(error); }
        }
        if (args.Length == 1 && args[0] == "pick") {
            try {
                using (var owner = new Form { TopMost = true, ShowInTaskbar = false, Opacity = 0, StartPosition = FormStartPosition.CenterScreen }) {
                    owner.Show();
                    string path = HarnessFolderPicker.Pick(Environment.GetEnvironmentVariable("HARNESS_PICK_TITLE"),
                        Environment.GetEnvironmentVariable("HARNESS_PICK_INITIAL"), owner.Handle);
                    if (path != null) {
                        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) output.Write(path);
                    }
                }
                return 0;
            } catch (Exception error) { return Failure(error); }
        }
        if (args.Length != 2) return 1;
        string folder = args[0], file = args[1];
        try {
            IntPtr initial = GetForegroundWindow();
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
            var elapsed = Stopwatch.StartNew();
            while (elapsed.ElapsedMilliseconds < 2700) {
                foreach (dynamic window in shell.Windows()) {
                    try {
                        if (!Same(window.FullName, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"))) continue;
                        dynamic view = window.Document;
                        if (!Same(view.Folder.Self.Path, folder)) continue;
                        IntPtr hwnd = new IntPtr((int)window.HWND);
                        if (hwnd == IntPtr.Zero || !IsWindowVisible(hwnd)) continue;
                        // A request to reveal a file must target the view that actually selected it.
                        if (file.Length != 0) {
                            dynamic selection = view.SelectedItems();
                            if (selection.Count != 1 || !Same(selection.Item(0).Path, file)) continue;
                        }
                        IntPtr current = GetForegroundWindow();
                        if (current == hwnd) return 0;
                        if (current != initial && current != IntPtr.Zero) return 2;
                        if (IsIconic(hwnd)) {
                            ShowWindowAsync(hwnd, 9); // SW_RESTORE
                            for (int i = 0; i < 10 && IsIconic(hwnd); i++) Thread.Sleep(20);
                        }
                        for (int i = 0; i < 10; i++) {
                            current = GetForegroundWindow();
                            if (current == hwnd) return 0;
                            if (current != initial && current != IntPtr.Zero) return 2;
                            if (i == 0) SetForegroundWindow(hwnd);
                            // Request activation in Explorer's own queue without making the window topmost.
                            if (i == 4) SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x4000);
                            Thread.Sleep(25);
                        }
                        return GetForegroundWindow() == hwnd ? 0 : 3;
                    } catch (Exception) { /* navigation or closing window */ }
                }
                Thread.Sleep(60);
            }
        } catch (Exception) { return 1; }
        return 4;
    }
}

// The COM slot order through GetResult and GetDisplayName must match IFileOpenDialog and IShellItem.
public static class HarnessFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialog {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();
    void SetOptions(uint fos); void GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem psi); void SetFolder(IShellItem psi); void GetFolder(); void GetCurrentSelection();
    void SetFileName(); void GetFileName(); void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel(); void SetFileNameLabel(); void GetResult(out IShellItem psi);
  }
  [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem { void BindToHandler(); void GetParent(); void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name); }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);
  public static string Pick(string title, string initial, IntPtr owner) {
    var d = (IFileOpenDialog)new FileOpenDialog();
    uint o; d.GetOptions(out o); d.SetOptions(o | 0x20 | 0x40); // FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
    d.SetTitle(title);
    if (!String.IsNullOrEmpty(initial)) { try { IShellItem f; SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID, out f); d.SetFolder(f); } catch {} }
    int hr = d.Show(owner);
    if (hr == unchecked((int)0x800704C7)) return null; // user cancelled
    Marshal.ThrowExceptionForHR(hr);
    IShellItem r; d.GetResult(out r); string p; r.GetDisplayName(0x80058000, out p); return p; // SIGDN_FILESYSPATH
  }
}
