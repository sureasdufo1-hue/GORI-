using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class ReviewedRestore
{
    const uint GenericRead = 0x80000000, GenericWrite = 0x40000000, DeleteAccess = 0x10000;
    const uint CreateNew = 1, OpenExisting = 3, OpenReparsePoint = 0x00200000;

    [StructLayout(LayoutKind.Sequential)]
    struct HandleInfo {
        public FileAttributes Attributes;
        public FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicInfo {
        public long Created, Accessed, Written, Changed;
        public uint Attributes;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out HandleInfo info);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass,
        out BasicInfo info, uint size);

    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass,
        ref byte deleteFile, uint size);

    static long UnixNanoseconds(long fileTime) {
        return checked((fileTime - 116444736000000000L) * 100);
    }

    static string Identity(SafeFileHandle file) {
        HandleInfo info;
        BasicInfo basic;
        if (!GetFileInformationByHandle(file, out info) ||
            !GetFileInformationByHandleEx(file, 0, out basic, (uint)Marshal.SizeOf(typeof(BasicInfo))))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        string identity = String.Format(System.Globalization.CultureInfo.InvariantCulture,
            "{0}/{1}/{2}/{3}", info.Volume, index, UnixNanoseconds(basic.Changed), UnixNanoseconds(basic.Written));
        if (info.Links != 1 || (info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            throw new IOException("File changed since review; review again");
        return identity;
    }

    public static string Run(string path, string identity, string hash, bool create, bool delete, byte[] next) {
        uint access = GenericRead | (delete ? DeleteAccess : GenericWrite);
        using (var handle = CreateFileW(path, access, 0, IntPtr.Zero, create ? CreateNew : OpenExisting,
                                        OpenReparsePoint, IntPtr.Zero)) {
            if (handle.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                throw new IOException("Restore stopped (file changed, busy or inaccessible): " + new Win32Exception(error).Message);
            }
            using (var stream = new FileStream(handle, delete ? FileAccess.Read : FileAccess.ReadWrite)) {
                if (!create) {
                    if (Identity(handle) != identity)
                        throw new IOException("File changed since review; review again");
                    using (var sha = SHA256.Create()) {
                        string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                        if (!String.Equals(actual, hash, StringComparison.OrdinalIgnoreCase))
                            throw new IOException("File content changed since review; review again");
                    }
                }
                if (delete) {
                    byte disposition = 1;
                    if (!SetFileInformationByHandle(handle, 4, ref disposition, 1))
                        throw new Win32Exception(Marshal.GetLastWin32Error());
                    return null;
                } else {
                    stream.Position = 0;
                    stream.Write(next, 0, next.Length);
                    stream.SetLength(next.Length);
                    stream.Flush(true);
                    return Identity(handle);
                }
            }
        }
    }
}
