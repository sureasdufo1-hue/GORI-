using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;
using FILETIME = System.Runtime.InteropServices.ComTypes.FILETIME;

public static class ReviewedRestore
{
    const uint GenericRead = 0x80000000, DeleteAccess = 0x10000;
    const uint FileListDirectory = 0x0001, FileTraverse = 0x0020, FileReadAttributes = 0x0080;
    const uint FileShareRead = 0x0001, FileShareWrite = 0x0002;
    const uint BackupSemantics = 0x02000000, OpenReparsePoint = 0x00200000, OpenExisting = 3;
    const int FileBasicInfo = 0, FileRenameInformation = 10;
    static readonly UnicodeEncoding FileNameEncoding = new UnicodeEncoding(false, false, true);
    static readonly Regex DeviceName = new Regex(
        @"\A(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|\z)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly Regex InvalidCharacter = new Regex(@"[\u0000-\u001f\u007f\p{Cf}/:<>""|?*]");
    static readonly Regex Sha256Hex = new Regex(@"\A[0-9a-fA-F]{64}\z");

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
    [StructLayout(LayoutKind.Sequential)]
    struct RenameInfo {
        public uint Flags;
        public IntPtr RootDirectory;
        public uint FileNameLength;
        public ushort FirstFileNameCharacter;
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
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass,
        out BasicInfo info, uint size);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint characters, uint flags);
    [DllImport("ntdll.dll")]
    static extern int NtSetInformationFile(SafeFileHandle file, out IoStatusBlock status,
        IntPtr information, uint size, int infoClass);
    [DllImport("ntdll.dll")]
    static extern uint RtlNtStatusToDosError(int status);

    static IOException Win32Failure(string message) {
        int code = Marshal.GetLastWin32Error();
        return new IOException(message + " (Windows " + code + "): " + new Win32Exception(code).Message);
    }

    static long UnixNanoseconds(long fileTime) {
        return checked((fileTime - 116444736000000000L) * 100);
    }

    static string ObjectIdentity(HandleInfo info) {
        ulong index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
        return String.Format(CultureInfo.InvariantCulture, "{0}/{1}", info.Volume, index);
    }

    static string Identity(SafeFileHandle file) {
        HandleInfo info;
        BasicInfo basic;
        if (!GetFileInformationByHandle(file, out info) ||
            !GetFileInformationByHandleEx(file, FileBasicInfo, out basic, (uint)Marshal.SizeOf(typeof(BasicInfo))))
            throw Win32Failure("Rename stopped (file identity unavailable)");
        if (info.Links != 1 || (info.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Directory)) != 0)
            throw new IOException("Rename stopped (file type or link count changed)");
        return String.Format(CultureInfo.InvariantCulture, "{0}/{1}/{2}", ObjectIdentity(info),
            UnixNanoseconds(basic.Changed), UnixNanoseconds(basic.Written));
    }

    static void RequireCanonicalPath(SafeFileHandle handle, string expected) {
        var path = new StringBuilder(512);
        uint length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
        if (length >= path.Capacity && length <= 32768) {
            path.EnsureCapacity((int)length + 1);
            length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
        }
        if (length == 0) throw Win32Failure("Rename stopped (canonical path unavailable)");
        if (length >= path.Capacity ||
            !String.Equals(path.ToString().TrimEnd('\\'), expected.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            throw new IOException("Rename stopped (path alias or reparse point)");
    }

    static SafeFileHandle PinDirectory(string directory, string expectedIdentity, string targetParent) {
        // Keep every directory component fixed while name-based paths are resolved.
        // Windows opens the destination parent for write during rename. Allow
        // that access only for the parent the kernel will address by handle.
        bool isTargetParent = String.Equals(directory, targetParent, StringComparison.OrdinalIgnoreCase);
        uint access = (isTargetParent ? FileTraverse : FileListDirectory) | FileReadAttributes;
        uint share = FileShareRead | (isTargetParent ? FileShareWrite : 0);
        var handle = CreateFileW(directory, access, share,
            IntPtr.Zero, OpenExisting, BackupSemantics | OpenReparsePoint, IntPtr.Zero);
        try {
            HandleInfo info;
            if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info))
                throw Win32Failure("Rename stopped (directory inaccessible or busy)");
            if ((info.Attributes & FileAttributes.Directory) == 0 ||
                (info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("Rename stopped (directory type changed or reparse point)");
            if (expectedIdentity != null && ObjectIdentity(info) != expectedIdentity)
                throw new IOException("Rename stopped (directory identity changed)");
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
            throw new IOException("Rename stopped (unsupported project path length)");
        foreach (string piece in pieces) {
            if (String.IsNullOrEmpty(piece) || piece.Length > 255 ||
                piece.EndsWith(".", StringComparison.Ordinal) || piece.EndsWith(" ", StringComparison.Ordinal) ||
                InvalidCharacter.IsMatch(piece) || (projectRelative &&
                    (String.Equals(piece, ".git", StringComparison.OrdinalIgnoreCase) || DeviceName.IsMatch(piece))))
                throw new IOException("Rename stopped (invalid path component)");
            FileNameEncoding.GetByteCount(piece);
        }
        return pieces;
    }

    static string[] ValidatePath(string file, string prefix, string[] identities) {
        if (file == null || !file.StartsWith(prefix, StringComparison.Ordinal))
            throw new IOException("Rename stopped (file outside project root)");
        string[] parts = Components(file.Substring(prefix.Length), true);
        if (identities == null || identities.Length != parts.Length - 1 || Array.Exists(identities, String.IsNullOrEmpty))
            throw new IOException("Rename stopped (missing parent identity)");
        return parts;
    }

    static SafeFileHandle PinParents(string root, SafeFileHandle rootHandle, string[] parts, string[] identities,
        string targetParent, List<SafeFileHandle> pinned) {
        string directory = root;
        SafeFileHandle parent = rootHandle;
        for (int i = 0; i < identities.Length; ++i) {
            directory += (directory.Length == 7 ? "" : "\\") + parts[i];
            parent = PinDirectory(directory, identities[i], targetParent);
            pinned.Add(parent);
        }
        return parent;
    }

    public static string Run(string root, string rootIdentity, string[] parentIdentities, string file,
        string identity, string hash, string destination, string[] destinationParentIdentities) {
        if (String.IsNullOrEmpty(root) || root.Length < 7 || !root.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !((root[4] >= 'A' && root[4] <= 'Z') || (root[4] >= 'a' && root[4] <= 'z')) ||
            root[5] != ':' || root[6] != '\\' || String.IsNullOrEmpty(rootIdentity))
            throw new IOException("Rename stopped (invalid local project root)");
        if (String.IsNullOrEmpty(identity) || String.IsNullOrEmpty(hash) || !Sha256Hex.IsMatch(hash))
            throw new IOException("Rename stopped (missing source review)");

        string prefix = root.Length == 7 ? root : root + "\\";
        string[] rootParts = root.Length == 7 ? new string[0] : Components(root.Substring(7), false);
        string[] sourceParts = ValidatePath(file, prefix, parentIdentities);
        string[] targetParts = ValidatePath(destination, prefix, destinationParentIdentities);
        if (String.Equals(file, destination, StringComparison.OrdinalIgnoreCase))
            throw new IOException("Rename stopped (source and target use the same path)");
        string targetParentPath = targetParts.Length == 1 ? root :
            prefix + String.Join("\\", targetParts, 0, targetParts.Length - 1);

        var pinned = new List<SafeFileHandle>();
        try {
            string directory = root.Substring(0, 7);
            SafeFileHandle parent = PinDirectory(directory, rootParts.Length == 0 ? rootIdentity : null, targetParentPath);
            pinned.Add(parent);
            for (int i = 0; i < rootParts.Length; ++i) {
                directory += (i == 0 ? "" : "\\") + rootParts[i];
                parent = PinDirectory(directory, i == rootParts.Length - 1 ? rootIdentity : null, targetParentPath);
                pinned.Add(parent);
            }
            PinParents(root, parent, sourceParts, parentIdentities, targetParentPath, pinned);
            SafeFileHandle targetParent = PinParents(root, parent, targetParts, destinationParentIdentities,
                targetParentPath, pinned);
            return Rename(file, identity, hash, targetParent, targetParts[targetParts.Length - 1], destination);
        } finally {
            for (int i = pinned.Count - 1; i >= 0; --i) pinned[i].Dispose();
        }
    }

    static string Rename(string source, string identity, string hash, SafeFileHandle targetParent,
        string targetName, string destination) {
        using (var handle = CreateFileW(source, GenericRead | DeleteAccess, 0, IntPtr.Zero, OpenExisting,
            OpenReparsePoint, IntPtr.Zero)) {
            if (handle.IsInvalid) throw Win32Failure("Rename stopped (source changed, busy or inaccessible)");
            RequireCanonicalPath(handle, source);
            if (Identity(handle) != identity)
                throw new IOException("Rename stopped (file changed since review)");
            using (var stream = new FileStream(handle, FileAccess.Read)) {
                using (var sha = SHA256.Create()) {
                    string actual = BitConverter.ToString(sha.ComputeHash(stream)).Replace("-", "");
                    if (!String.Equals(actual, hash, StringComparison.OrdinalIgnoreCase))
                        throw new IOException("Rename stopped (file content changed since review)");
                }
                if (Identity(handle) != identity)
                    throw new IOException("Rename stopped (file changed while being checked)");
                RenameInTargetDirectory(handle, targetParent, targetName);
                RequireCanonicalPath(handle, destination);
                return Identity(handle);
            }
        }
    }

    static void RenameInTargetDirectory(SafeFileHandle file, SafeFileHandle targetParent, string targetName) {
        // A zero Flags/ReplaceIfExists value lets the kernel reject a target
        // created at any time before the rename. Only one basename is resolved.
        byte[] name = FileNameEncoding.GetBytes(targetName);
        int nameOffset = Marshal.OffsetOf(typeof(RenameInfo), "FirstFileNameCharacter").ToInt32();
        int size = Marshal.SizeOf(typeof(RenameInfo)) + name.Length + 2;
        IntPtr buffer = Marshal.AllocHGlobal(size);
        bool referenced = false;
        try {
            targetParent.DangerousAddRef(ref referenced);
            var header = new RenameInfo {
                RootDirectory = targetParent.DangerousGetHandle(), FileNameLength = (uint)name.Length
            };
            Marshal.StructureToPtr(header, buffer, false);
            Marshal.Copy(name, 0, IntPtr.Add(buffer, nameOffset), name.Length);
            Marshal.WriteInt16(buffer, nameOffset + name.Length, 0);
            // The source was opened synchronously, so all buffers remain valid
            // through completion of the handle-relative rename.
            IoStatusBlock status;
            int result = NtSetInformationFile(file, out status, buffer, (uint)size, FileRenameInformation);
            if (result != 0) {
                int code = (int)RtlNtStatusToDosError(result);
                throw new IOException("Rename stopped (target exists or move could not be completed, Windows " +
                    code + "): " + new Win32Exception(code).Message);
            }
        } finally {
            if (referenced) targetParent.DangerousRelease();
            Marshal.FreeHGlobal(buffer);
        }
    }
}
