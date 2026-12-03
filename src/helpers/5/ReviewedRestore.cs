using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class ReviewedRestore
{
    const uint DeleteAccess = 0x00010000, Synchronize = 0x00100000;
    const uint FileListDirectory = 0x0001, FileTraverse = 0x0020, FileReadAttributes = 0x0080;
    const uint FileShareRead = 0x0001, FileShareWrite = 0x0002;
    const uint BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000, OpenExisting = 3;
    const uint FileCreate = 2, FileDirectoryFile = 0x00000001, FileSynchronousIoNonAlert = 0x00000020;
    const uint ObjCaseInsensitive = 0x00000040;
    static readonly UnicodeEncoding NameEncoding = new UnicodeEncoding(false, false, true);
    static readonly Regex DirectoryIdentity = new Regex(@"\A[0-9]{1,20}/[0-9]{1,20}\z");
    static readonly Regex DeviceName = new Regex(
        @"\A(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly Regex InvalidCharacter = new Regex(@"[\u0000-\u001f\u007f\p{Cf}/:<>""|?*]");

    [StructLayout(LayoutKind.Sequential)]
    struct HandleInfo {
        public FileAttributes Attributes;
        public FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes {
        public uint Length;
        public IntPtr RootDirectory, ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoStatusBlock {
        public IntPtr Status;
        public UIntPtr Information;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string path, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out HandleInfo info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint characters, uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass,
        ref byte deleteFile, uint size);
    [DllImport("ntdll.dll")]
    static extern int NtCreateFile(out SafeFileHandle file, uint access, ref ObjectAttributes attributes,
        out IoStatusBlock status, IntPtr allocationSize, uint fileAttributes, uint share,
        uint disposition, uint options, IntPtr eaBuffer, uint eaLength);
    [DllImport("ntdll.dll")]
    static extern uint RtlNtStatusToDosError(int status);

    static IOException Win32Failure(string message) {
        int code = Marshal.GetLastWin32Error();
        return new IOException(message + " (Windows " + code + "): " + new Win32Exception(code).Message);
    }

    static string Identity(SafeFileHandle handle) {
        HandleInfo info;
        if (!GetFileInformationByHandle(handle, out info))
            throw Win32Failure("Directory restore stopped (identity unavailable)");
        if ((info.Attributes & FileAttributes.Directory) == 0 ||
            (info.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Directory restore stopped (directory type changed or reparse point)");
        ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        return String.Format(CultureInfo.InvariantCulture, "{0}/{1}", info.Volume, index);
    }

    static void RequireCanonicalPath(SafeFileHandle handle, string expected) {
        var path = new StringBuilder(512);
        uint length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
        if (length >= path.Capacity && length <= 32768) {
            path.EnsureCapacity((int)length + 1);
            length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
        }
        if (length == 0) throw Win32Failure("Directory restore stopped (canonical path unavailable)");
        if (length >= path.Capacity ||
            !String.Equals(path.ToString().TrimEnd('\\'), expected.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Directory restore stopped (path alias or reparse point)");
    }

    static SafeFileHandle PinDirectory(string directory, string expectedIdentity, string targetParent) {
        // No ancestor is shared for deletion. The immediate parent permits the
        // kernel's directory update, while the final basename is handle-relative.
        bool immediate = String.Equals(directory, targetParent, StringComparison.OrdinalIgnoreCase);
        var handle = CreateFileW(directory, (immediate ? FileTraverse : FileListDirectory) | FileReadAttributes,
            FileShareRead | (immediate ? FileShareWrite : 0), IntPtr.Zero, OpenExisting,
            BackupSemantics | OpenReparsePoint, IntPtr.Zero);
        try {
            if (handle.IsInvalid) throw Win32Failure("Directory restore stopped (parent inaccessible or busy)");
            string actual = Identity(handle);
            if (expectedIdentity != null && actual != expectedIdentity)
                throw new IOException("Directory restore stopped (parent directory identity changed)");
            RequireCanonicalPath(handle, directory);
            return handle;
        } catch {
            handle.Dispose();
            throw;
        }
    }

    static string[] Components(string suffix, bool projectRelative) {
        string[] pieces = suffix.Split('\\');
        if (projectRelative && (suffix.Length > 1024 || pieces.Length > 32))
            throw new IOException("Directory restore stopped (unsupported project path length)");
        foreach (string piece in pieces) {
            if (String.IsNullOrEmpty(piece) || piece.Length > 255 ||
                piece.EndsWith(".", StringComparison.Ordinal) || piece.EndsWith(" ", StringComparison.Ordinal) ||
                InvalidCharacter.IsMatch(piece) || (projectRelative &&
                    (String.Equals(piece, ".git", StringComparison.OrdinalIgnoreCase) || DeviceName.IsMatch(piece))))
                throw new IOException("Directory restore stopped (invalid path component)");
            NameEncoding.GetByteCount(piece);
        }
        return pieces;
    }

    public static string Run(string root, string rootIdentity, string[] parentIdentities, string file,
        string identity, bool create) {
        if (String.IsNullOrEmpty(root) || root.Length < 7 || !root.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !((root[4] >= 'A' && root[4] <= 'Z') || (root[4] >= 'a' && root[4] <= 'z')) ||
            root[5] != ':' || root[6] != '\\' || rootIdentity == null || !DirectoryIdentity.IsMatch(rootIdentity))
            throw new IOException("Directory restore stopped (invalid local workspace root)");
        if ((create && !String.IsNullOrEmpty(identity)) ||
            (!create && (identity == null || !DirectoryIdentity.IsMatch(identity))))
            throw new IOException("Directory restore stopped (invalid target identity)");

        string prefix = root.Length == 7 ? root : root + "\\";
        if (file == null || !file.StartsWith(prefix, StringComparison.Ordinal))
            throw new IOException("Directory restore stopped (directory outside workspace root)");
        string[] rootParts = root.Length == 7 ? new string[0] : Components(root.Substring(7), false);
        string[] parts = Components(file.Substring(prefix.Length), true);
        if (parentIdentities == null || parentIdentities.Length != parts.Length - 1 ||
            Array.Exists(parentIdentities, value => value == null || !DirectoryIdentity.IsMatch(value)))
            throw new IOException("Directory restore stopped (missing parent identity)");
        string targetParent = parts.Length == 1 ? root : prefix + String.Join("\\", parts, 0, parts.Length - 1);

        var pinned = new List<SafeFileHandle>();
        try {
            // Pin the full absolute chain, including ancestors above the workspace.
            string directory = root.Substring(0, 7);
            SafeFileHandle parent = PinDirectory(directory, rootParts.Length == 0 ? rootIdentity : null, targetParent);
            pinned.Add(parent);
            for (int i = 0; i < rootParts.Length; ++i) {
                directory += (i == 0 ? "" : "\\") + rootParts[i];
                parent = PinDirectory(directory, i == rootParts.Length - 1 ? rootIdentity : null, targetParent);
                pinned.Add(parent);
            }
            for (int i = 0; i < parentIdentities.Length; ++i) {
                directory += (directory.Length == 7 ? "" : "\\") + parts[i];
                parent = PinDirectory(directory, parentIdentities[i], targetParent);
                pinned.Add(parent);
            }
            return create ? CreateDirectory(parent, parts[parts.Length - 1], file) : RemoveDirectory(file, identity);
        } finally {
            for (int i = pinned.Count - 1; i >= 0; --i) pinned[i].Dispose();
        }
    }

    static string CreateDirectory(SafeFileHandle parent, string basename, string expectedPath) {
        byte[] bytes = NameEncoding.GetBytes(basename);
        IntPtr name = Marshal.StringToHGlobalUni(basename);
        IntPtr unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
        bool referenced = false;
        SafeFileHandle created = null;
        try {
            var text = new UnicodeString { Length = checked((ushort)bytes.Length),
                MaximumLength = checked((ushort)(bytes.Length + 2)), Buffer = name };
            Marshal.StructureToPtr(text, unicode, false);
            parent.DangerousAddRef(ref referenced);
            var attributes = new ObjectAttributes {
                Length = (uint)Marshal.SizeOf(typeof(ObjectAttributes)), RootDirectory = parent.DangerousGetHandle(),
                ObjectName = unicode, Attributes = ObjCaseInsensitive
            };
            IoStatusBlock status;
            // FILE_CREATE refuses every existing basename. Creation and the
            // exclusive returned handle are one kernel operation, not mkdir/open.
            int result = NtCreateFile(out created, FileListDirectory | FileReadAttributes | Synchronize,
                ref attributes, out status, IntPtr.Zero, (uint)FileAttributes.Directory, 0, FileCreate,
                FileDirectoryFile | FileSynchronousIoNonAlert | OpenReparsePoint, IntPtr.Zero, 0);
            if (result != 0) {
                int code = (int)RtlNtStatusToDosError(result);
                throw new IOException("Directory restore stopped (target exists or creation failed, Windows " +
                    code + "): " + new Win32Exception(code).Message);
            }
            if (created == null || created.IsInvalid || status.Information.ToUInt64() != 2)
                throw new IOException("Directory restore stopped (creation was not exclusive)");
            string identity = Identity(created);
            RequireCanonicalPath(created, expectedPath);
            return identity;
        } finally {
            if (created != null) created.Dispose();
            if (referenced) parent.DangerousRelease();
            Marshal.FreeHGlobal(unicode);
            Marshal.FreeHGlobal(name);
        }
    }

    static string RemoveDirectory(string path, string expectedIdentity) {
        using (var handle = CreateFileW(path, DeleteAccess | FileListDirectory | FileReadAttributes, 0,
            IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero)) {
            if (handle.IsInvalid) throw Win32Failure("Directory restore stopped (target inaccessible or busy)");
            if (Identity(handle) != expectedIdentity)
                throw new IOException("Directory restore stopped (target directory identity changed)");
            RequireCanonicalPath(handle, path);
            byte disposition = 1;
            // The kernel refuses a nonempty directory. No child is enumerated,
            // unlinked or followed, and disposition applies to this exact handle.
            if (!SetFileInformationByHandle(handle, 4, ref disposition, 1))
                throw Win32Failure("Directory restore stopped (directory not empty or deletion failed)");
            return null;
        }
    }
}
