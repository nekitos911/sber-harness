using System;
using System.IO;
using System.Threading;
using System.Runtime.InteropServices;

// Explorer delegates launches to the desktop process. Match the actual folder view,
// never a window title, a basename or the short-lived launcher's PID.
static class ExplorerFocus {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);

    static bool Same(string a, string b) {
        return String.Equals(a.TrimEnd('\\'), b.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length != 2) return 1;
        string folder = args[0], file = args[1];
        try {
            dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application"));
            IntPtr initial = GetForegroundWindow();
            for (int attempt = 0; attempt < 20; ++attempt) {
                foreach (dynamic window in shell.Windows()) {
                    try {
                        if (!Same(window.FullName, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"))) continue;
                        dynamic view = window.Document;
                        if (!Same(view.Folder.Self.Path, folder)) continue;
                        IntPtr hwnd = new IntPtr((int)window.HWND);
                        if (hwnd == IntPtr.Zero) continue;
                        // A request to reveal a file must target the view that actually selected it.
                        if (file.Length != 0) {
                            dynamic selection = view.SelectedItems();
                            if (selection.Count != 1 || !Same(selection.Item(0).Path, file)) continue;
                        }
                        IntPtr current = GetForegroundWindow();
                        if (current == hwnd) return 0;
                        if (current != initial && current != IntPtr.Zero) return 2;
                        if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9); // SW_RESTORE
                        if (!SetForegroundWindow(hwnd)) {
                            // Bring only this window forward, preserving size, position and non-topmost status.
                            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010 | 0x4000);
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
