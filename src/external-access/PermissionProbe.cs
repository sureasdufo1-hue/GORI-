using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

internal static class PermissionProbe
{
    private const int ErrorAccessDenied = 5, ErrorInsufficientBuffer = 122;
    private const uint FileWriteData = 0x0002;
    private const uint ShareReadWriteDelete = 0x0007;
    private const uint OpenExisting = 3, BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000;
    private const uint TokenQuery = 0x0008;
    private const int TokenPrivileges = 3;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly string[] ProhibitedPrivileges = {
        "SeBackupPrivilege", "SeRestorePrivilege", "SeTakeOwnershipPrivilege", "SeDebugPrivilege",
        "SeTcbPrivilege", "SeImpersonatePrivilege", "SeAssignPrimaryTokenPrivilege"
    };

    private sealed class ProbeFailure : Exception
    {
        internal ProbeFailure(string message) : base(message) { }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        internal uint Low;
        internal int High;
        internal long Value { get { return ((long)High << 32) | Low; } }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LuidAndAttributes
    {
        internal Luid Luid;
        internal uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInformation
    {
        internal FileAttributes Attributes;
        internal FILETIME Created, Accessed, Written;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation information);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr buffer,
        uint size, out uint returned);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern bool LookupPrivilegeValueW(string system, string name, out Luid value);

    private static bool LocalAbsolutePath(string path)
    {
        if (String.IsNullOrEmpty(path) || path.Length > 32767 || path.IndexOf('\0') >= 0) return false;
        int offset = path.StartsWith(@"\\?\", StringComparison.Ordinal) ? 4 : 0;
        if (path.Length < offset + 3) return false;
        char drive = path[offset];
        return ((drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z')) &&
            path[offset + 1] == ':' && path[offset + 2] == '\\';
    }

    private static bool ValidNonce(string nonce)
    {
        if (String.IsNullOrEmpty(nonce) || nonce.Length > 128) return false;
        foreach (char c in nonce) if (c < '!' || c > '~') return false;
        return true;
    }

    private static void CheckPrivileges()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TokenQuery, out token))
            throw new ProbeFailure("PROBE_TOKEN_UNAVAILABLE");
        try
        {
            uint size;
            if (GetTokenInformation(token, TokenPrivileges, IntPtr.Zero, 0, out size) ||
                Marshal.GetLastWin32Error() != ErrorInsufficientBuffer || size < sizeof(uint))
                throw new ProbeFailure("PROBE_TOKEN_UNAVAILABLE");
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)size));
            try
            {
                uint returned;
                if (!GetTokenInformation(token, TokenPrivileges, buffer, size, out returned) ||
                    returned < sizeof(uint) || returned > size)
                    throw new ProbeFailure("PROBE_TOKEN_UNAVAILABLE");
                int count = Marshal.ReadInt32(buffer);
                int stride = Marshal.SizeOf(typeof(LuidAndAttributes));
                if (count < 0 || count > (returned - sizeof(uint)) / stride)
                    throw new ProbeFailure("PROBE_TOKEN_UNAVAILABLE");
                var present = new HashSet<long>();
                for (int index = 0; index < count; index++)
                {
                    var entry = (LuidAndAttributes)Marshal.PtrToStructure(
                        IntPtr.Add(buffer, sizeof(uint) + index * stride), typeof(LuidAndAttributes));
                    present.Add(entry.Luid.Value);
                }
                foreach (string privilege in ProhibitedPrivileges)
                {
                    Luid luid;
                    if (!LookupPrivilegeValueW(null, privilege, out luid))
                        throw new ProbeFailure("PROBE_TOKEN_UNAVAILABLE");
                    // A disabled token privilege can be re-enabled. Reject its presence.
                    if (present.Contains(luid.Value)) throw new ProbeFailure("PROBE_PRIVILEGE " + privilege);
                }
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }
        finally { CloseHandle(token); }
    }

    private static SafeFileHandle OpenFor(string path, uint access)
    {
        return CreateFileW(path, access, ShareReadWriteDelete, IntPtr.Zero, OpenExisting,
            BackupSemantics | OpenReparsePoint, IntPtr.Zero);
    }

    private static void CheckPositiveControl(string path)
    {
        using (var file = OpenFor(path, FileWriteData))
        {
            if (file.IsInvalid)
                throw new ProbeFailure("PROBE_CONTROL " + Marshal.GetLastWin32Error());
            FileInformation info;
            if (!GetFileInformationByHandle(file, out info) ||
                (info.Attributes & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0 || info.Links != 1)
                throw new ProbeFailure("PROBE_CONTROL");
        }
    }

    private static void CheckDenied(string path, uint right, int row)
    {
        using (var file = OpenFor(path, right))
        {
            int error = Marshal.GetLastWin32Error();
            string position = row.ToString(CultureInfo.InvariantCulture) + " " +
                right.ToString("X8", CultureInfo.InvariantCulture);
            if (!file.IsInvalid) throw new ProbeFailure("PROBE_GRANTED " + position);
            if (error != ErrorAccessDenied)
                throw new ProbeFailure("PROBE_UNCONFIRMED " + position + " " +
                    error.ToString(CultureInfo.InvariantCulture));
        }
    }

    private static void CheckTargetLine(string line, int row)
    {
        int separator = line.IndexOf('\t');
        uint mask;
        if (separator < 1 || separator > 8 || line.Length > 175000 ||
            !UInt32.TryParse(line.Substring(0, separator), NumberStyles.AllowHexSpecifier,
                CultureInfo.InvariantCulture, out mask) || mask == 0)
            throw new ProbeFailure("PROBE_INPUT " + row);
        string path;
        try { path = Utf8.GetString(Convert.FromBase64String(line.Substring(separator + 1))); }
        catch (FormatException) { throw new ProbeFailure("PROBE_INPUT " + row); }
        catch (DecoderFallbackException) { throw new ProbeFailure("PROBE_INPUT " + row); }
        if (!LocalAbsolutePath(path)) throw new ProbeFailure("PROBE_INPUT " + row);

        for (uint right = 1; right != 0; right <<= 1)
        {
            if ((mask & right) != 0) CheckDenied(path, right, row);
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            Console.InputEncoding = Utf8;
            Console.OutputEncoding = Utf8;
            if (args.Length != 3 || !ValidNonce(args[1]) || !LocalAbsolutePath(args[2]))
                throw new ProbeFailure("PROBE_INPUT");
            string sid;
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
                sid = identity.User.Value;
            if (!String.Equals(sid, args[0], StringComparison.Ordinal))
                throw new ProbeFailure("PROBE_IDENTITY");
            CheckPrivileges();
            CheckPositiveControl(args[2]);
            int count = 0;
            string line;
            while ((line = Console.ReadLine()) != null) CheckTargetLine(line, checked(++count));
            if (count == 0) throw new ProbeFailure("PROBE_INPUT");
            Console.WriteLine("OK {0} {1} {2}", sid, args[1], count.ToString(CultureInfo.InvariantCulture));
            return 0;
        }
        catch (ProbeFailure error) { Console.Error.WriteLine(error.Message); }
        catch (Exception) { Console.Error.WriteLine("PROBE_INTERNAL"); }
        return 1;
    }
}
