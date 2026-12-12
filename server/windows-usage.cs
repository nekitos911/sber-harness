using System;
using System.IO;
using System.Text;
using System.Globalization;
using System.Management;
using System.Diagnostics;

static class WindowsUsage {
    public static int Write() {
        const string query = "SELECT ProcessId,ParentProcessId,CreationDate,UserModeTime,KernelModeTime,WorkingSetSize FROM Win32_Process";
        try {
            var self = Process.GetCurrentProcess().Id;
            var epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);
            using (var search = new ManagementObjectSearcher(query))
            using (var rows = search.Get())
            using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false))) {
                foreach (ManagementObject row in rows) using (row) {
                    var pid = (uint)row["ProcessId"];
                    var born = (string)row["CreationDate"];
                    if (pid == self || String.IsNullOrEmpty(born)) continue;
                    long ms = (ManagementDateTimeConverter.ToDateTime(born).ToUniversalTime() - epoch).Ticks / TimeSpan.TicksPerMillisecond;
                    var cpu = (ulong?)row["UserModeTime"] + (ulong?)row["KernelModeTime"];
                    output.WriteLine(String.Format(CultureInfo.InvariantCulture, "{0},{1},{2},{3},{4}", pid, row["ParentProcessId"], ms, cpu, row["WorkingSetSize"]));
                }
            }
            return 0;
        } catch (UnauthorizedAccessException) { return 5; }
        catch (System.Security.SecurityException) { return 5; }
        catch (ManagementException error) { return error.ErrorCode == ManagementStatus.AccessDenied ? 5 : 1; }
        catch (System.ComponentModel.Win32Exception error) {
            return error.NativeErrorCode == 740 ? 740 : error.NativeErrorCode == 5 || error.NativeErrorCode == 1314 ? 5 : 1;
        } catch { return 1; }
    }
}
