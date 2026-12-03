using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class ReviewedRestore
{
    const uint GenericRead = 0x80000000, GenericWrite = 0x40000000, DeleteAccess = 0x10000;
    const uint FileListDirectory = 0x0001, FileReadAttributes = 0x0080, FileShareRead = 0x0001;
    const uint BackupSemantics = 0x02000000;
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


    static string ObjectIdentity(HandleInfo info) {
        ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        return String.Format(CultureInfo.InvariantCulture, "{0}/{1}", info.Volume, index);
    }

    static SafeFileHandle PinDirectory(string directory, string expectedIdentity) {
        // Listing access participates in share checks. The handle denies write
        // and delete sharing while later components are resolved by name.
        var handle = CreateFileW(directory, FileListDirectory | FileReadAttributes, FileShareRead,
            IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
        try {
            HandleInfo info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
                throw new IOException("Restore stopped (directory inaccessible or busy): " +
                    new Win32Exception(Marshal.GetLastWin32Error()).Message);
            if ((info.Attributes & FileAttributes.Directory) == 0 ||
                (info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Restore stopped (directory type changed or reparse point)");
            if (expectedIdentity != null && ObjectIdentity(info) != expectedIdentity)
                throw new IOException("Restore stopped (directory identity changed)");
            return handle;
        } catch {
            handle.Dispose();
            throw;
        }
    }

    static string[] Components(string suffix) {
        string[] pieces = suffix.Split('\\');
        foreach (string piece in pieces) {
            if (String.IsNullOrEmpty(piece) || piece.EndsWith(".", StringComparison.Ordinal) ||
                piece.EndsWith(" ", StringComparison.Ordinal) ||
                piece.IndexOfAny(new[] { '/', ':', '<', '>', '"', '|', '?', '*', '\0' }) >= 0)
                throw new IOException("Restore stopped (invalid path component)");
        }
        return pieces;
    }

    public static string Run(string root, string rootIdentity, string[] parentIdentities, string file,
        string identity, string hash, bool create, bool delete, byte[] next) {
        // Accept only canonical namespaced local drive paths from the manager.
        if (String.IsNullOrEmpty(root) || root.Length < 7 || !root.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !((root[4] >= 'A' && root[4] <= 'Z') || (root[4] >= 'a' && root[4] <= 'z')) ||
            root[5] != ':' || root[6] != '\\' || String.IsNullOrEmpty(rootIdentity) || parentIdentities == null)
            throw new IOException("Restore stopped (invalid local project root)");

        string prefix = root.Length == 7 ? root : root + "\\";
        if (file == null || !file.StartsWith(prefix, StringComparison.Ordinal))
            throw new IOException("Restore stopped (file outside project root)");
        string[] rootParts = root.Length == 7 ? new string[0] : Components(root.Substring(7));
        string[] fileParts = Components(file.Substring(prefix.Length));
        if (parentIdentities.Length != fileParts.Length - 1 ||
            Array.Exists(parentIdentities, value => String.IsNullOrEmpty(value)))
            throw new IOException("Restore stopped (missing parent identity)");

        var pinned = new List<SafeFileHandle>();
        try {
            // Pin the full absolute chain so ancestors above the project root
            // cannot redirect subsequent name-based opens.
            string directory = root.Substring(0, 7);
            pinned.Add(PinDirectory(directory, rootParts.Length == 0 ? rootIdentity : null));
            for (int i = 0; i < rootParts.Length; ++i) {
                directory += (i == 0 ? "" : "\\") + rootParts[i];
                pinned.Add(PinDirectory(directory, i == rootParts.Length - 1 ? rootIdentity : null));
            }
            for (int i = 0; i < parentIdentities.Length; ++i) {
                directory += (directory.Length == 7 ? "" : "\\") + fileParts[i];
                pinned.Add(PinDirectory(directory, parentIdentities[i]));
            }
            return Write(file, identity, hash, create, delete, next);
        } finally {
            for (int i = pinned.Count - 1; i >= 0; --i) pinned[i].Dispose();
        }
    }

    static string Write(string path, string identity, string hash, bool create, bool delete, byte[] next) {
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
