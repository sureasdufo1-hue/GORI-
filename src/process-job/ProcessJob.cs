using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class ProcessJob
{
    private const int ErrorFileNotFound = 2;
    private const int ErrorInsufficientBuffer = 122;
    private const int ErrorAlreadyExists = 183;
    private const int DrainMilliseconds = 10000;
    private const uint WaitObject = 0, WaitTimeout = 258, Infinite = 0xffffffff;
    private const uint ProcessQueryLimitedInformation = 0x1000, Synchronize = 0x100000;
    private const uint JobObjectQuery = 0x0004, JobObjectTerminate = 0x0008;
    private const uint JobObjectLimitKillOnClose = 0x2000;
    private const int JobObjectBasicAccounting = 1, JobObjectExtendedLimit = 9;
    private const uint StartfUseStdHandles = 0x100, DuplicateSameAccess = 2;
    private const uint CreateSuspended = 0x00000004, ExtendedStartupInfoPresent = 0x00080000;
    private const uint CreateNoWindow = 0x08000000;
    private const uint TerminatedExitCode = 1;
    private static readonly IntPtr AttributeHandleList = new IntPtr(0x00020002);
    private static readonly IntPtr AttributeJobList = new IntPtr(0x0002000d);
    private static readonly Regex JobName = new Regex(
        @"\AGlobal\\HookAI-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z",
        RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime
    {
        internal uint Low, High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        internal int Length;
        internal IntPtr Descriptor;
        internal int InheritHandle;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimitInformation
    {
        internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        internal uint LimitFlags;
        internal UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        internal uint ActiveProcessLimit;
        internal UIntPtr Affinity;
        internal uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        internal ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimitInformation
    {
        internal BasicLimitInformation BasicLimitInformation;
        internal IoCounters IoInfo;
        internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicAccountingInformation
    {
        internal long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        internal uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo
    {
        internal int Size;
        internal IntPtr Reserved, Desktop, Title;
        internal uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        internal ushort ShowWindow, ReservedSize;
        internal IntPtr ReservedBytes, StdInput, StdOutput, StdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        internal StartupInfo StartupInfo;
        internal IntPtr Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        internal IntPtr Process, Thread;
        internal uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr process, out FileTime creation, out FileTime exit,
        out FileTime kernel, out FileTime user);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
        out IntPtr target, uint access, bool inheritHandle, uint options);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags,
        ref UIntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute,
        IntPtr value, UIntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder commandLine,
        IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags,
        IntPtr environment, string currentDirectory, ref StartupInfoEx startup, out ProcessInformation process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(ref SecurityAttributes attributes, string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr OpenJobObjectW(uint access, bool inheritHandle, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass,
        ref ExtendedLimitInformation information, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int informationClass,
        out BasicAccountingInformation information, int size, IntPtr returnLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll")]
    private static extern void SetLastError(int error);
    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string descriptor,
        uint revision, out IntPtr result, IntPtr size);

    private static Win32Exception Failure(string operation)
    {
        return Failure(operation, Marshal.GetLastWin32Error());
    }

    private static Win32Exception Failure(string operation, int error)
    {
        return new Win32Exception(error, operation + " failed (Win32 " + error + ")");
    }

    private static void Close(IntPtr handle)
    {
        if (handle != IntPtr.Zero) CloseHandle(handle);
    }

    private static uint ParsePid(string value)
    {
        uint pid;
        if (!uint.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out pid) || pid == 0)
            throw new ArgumentException("Invalid manager process ID");
        return pid;
    }

    private static IntPtr ManagerHandle(string pid)
    {
        IntPtr process = OpenProcess(ProcessQueryLimitedInformation | Synchronize, false, ParsePid(pid));
        if (process == IntPtr.Zero) throw Failure("Open manager process");
        return process;
    }

    private static ulong CreationToken(IntPtr process)
    {
        FileTime creation, exit, kernel, user;
        if (!GetProcessTimes(process, out creation, out exit, out kernel, out user))
            throw Failure("Read manager process creation time");
        return ((ulong)creation.High << 32) | creation.Low;
    }

    private static void EnsureManagerAlive(IntPtr process)
    {
        uint result = WaitForSingleObject(process, 0);
        if (result == WaitObject) throw new InvalidOperationException("Manager process has exited");
        if (result != WaitTimeout) throw Failure("Check manager process");
    }

    private static IntPtr CreateOwnedJob(string name)
    {
        string sid;
        using (WindowsIdentity identity = WindowsIdentity.GetCurrent())
            sid = identity.User.Value;
        IntPtr descriptor;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW("D:P(A;;GA;;;SY)(A;;GA;;;" + sid + ")",
            1, out descriptor, IntPtr.Zero)) throw Failure("Create job access descriptor");
        try
        {
            var attributes = new SecurityAttributes
            {
                Length = Marshal.SizeOf(typeof(SecurityAttributes)),
                Descriptor = descriptor
            };
            SetLastError(0);
            IntPtr job = CreateJobObjectW(ref attributes, name);
            int error = Marshal.GetLastWin32Error();
            if (job == IntPtr.Zero) throw Failure("Create producer job", error);
            if (error != ErrorAlreadyExists) return job;
            Close(job);
            throw new InvalidOperationException("Producer job name is already in use");
        }
        finally { LocalFree(descriptor); }
    }

    private static uint ActiveProcesses(IntPtr job)
    {
        BasicAccountingInformation info;
        if (!QueryInformationJobObject(job, JobObjectBasicAccounting, out info,
            Marshal.SizeOf(typeof(BasicAccountingInformation)), IntPtr.Zero)) throw Failure("Query producer job");
        return info.ActiveProcesses;
    }

    private static uint TerminateAndDrain(IntPtr job)
    {
        if (!TerminateJobObject(job, TerminatedExitCode)) throw Failure("Terminate producer job");
        var elapsed = Stopwatch.StartNew();
        for (;;)
        {
            uint active = ActiveProcesses(job);
            if (active == 0) return active;
            if (elapsed.ElapsedMilliseconds >= DrainMilliseconds)
                throw new TimeoutException("Producer job still contains active processes");
            Thread.Sleep(25);
        }
    }

    private static uint InspectJob(string name, bool terminate)
    {
        uint access = terminate ? JobObjectQuery | JobObjectTerminate : JobObjectQuery;
        IntPtr job = OpenJobObjectW(access, false, name);
        if (job == IntPtr.Zero)
        {
            int error = Marshal.GetLastWin32Error();
            if (error == ErrorFileNotFound) return 0;
            throw Failure("Open producer job", error);
        }
        try { return terminate ? TerminateAndDrain(job) : ActiveProcesses(job); }
        finally { Close(job); }
    }

    private static bool IsAbsolutePath(string value)
    {
        return value.StartsWith(@"\\", StringComparison.Ordinal) ||
            (value.Length > 2 && char.IsLetter(value[0]) && value[1] == ':' &&
                (value[2] == '\\' || value[2] == '/'));
    }

    private static void VerifyTicket(FileStream stream, string nonce)
    {
        if (stream.Length != nonce.Length) throw new InvalidOperationException("Producer launch ticket was revoked or changed");
        foreach (char expected in nonce)
        {
            if (expected < '!' || expected > '~' || stream.ReadByte() != expected)
                throw new InvalidOperationException("Producer launch ticket was revoked or changed");
        }
    }

    private static StringBuilder ChildCommandLine(string[] args, int first)
    {
        var command = new StringBuilder();
        for (int i = first; i < args.Length; i++)
        {
            if (i != first) command.Append(' ');
            command.Append('"');
            int slashes = 0;
            foreach (char c in args[i])
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') command.Append('\\', slashes + 1);
                command.Append('\\', slashes).Append(c);
                slashes = 0;
            }
            command.Append('\\', slashes * 2).Append('"');
        }
        return command;
    }

    private static ProcessInformation CreateContainedProcess(IntPtr job, string[] args, int first)
    {
        var handles = new IntPtr[3];
        IntPtr attributes = IntPtr.Zero, inherited = IntPtr.Zero, jobList = IntPtr.Zero;
        bool initialized = false;
        try
        {
            IntPtr current = GetCurrentProcess();
            for (int i = 0; i < handles.Length; i++)
            {
                IntPtr original = GetStdHandle(-10 - i);
                if (original == IntPtr.Zero || original == new IntPtr(-1) ||
                    !DuplicateHandle(current, original, current, out handles[i], 0, true, DuplicateSameAccess))
                    throw Failure("Duplicate producer standard handle");
            }
            UIntPtr size = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
            int error = Marshal.GetLastWin32Error();
            if (error != ErrorInsufficientBuffer || size == UIntPtr.Zero)
                throw Failure("Size process attributes", error);
            attributes = Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            if (!InitializeProcThreadAttributeList(attributes, 2, 0, ref size))
                throw Failure("Initialize process attributes");
            initialized = true;

            inherited = Marshal.AllocHGlobal(IntPtr.Size * handles.Length);
            Marshal.Copy(handles, 0, inherited, handles.Length);
            if (!UpdateProcThreadAttribute(attributes, 0, AttributeHandleList, inherited,
                new UIntPtr((uint)(IntPtr.Size * handles.Length)), IntPtr.Zero, IntPtr.Zero))
                throw Failure("Set standard handle inheritance");
            jobList = Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobList, job);
            if (!UpdateProcThreadAttribute(attributes, 0, AttributeJobList, jobList,
                new UIntPtr((uint)IntPtr.Size), IntPtr.Zero, IntPtr.Zero))
                throw Failure("Set creation-time producer job");

            var startup = new StartupInfoEx
            {
                Attributes = attributes,
                StartupInfo = new StartupInfo
                {
                    Size = Marshal.SizeOf(typeof(StartupInfoEx)),
                    Flags = StartfUseStdHandles,
                    StdInput = handles[0], StdOutput = handles[1], StdError = handles[2]
                }
            };
            ProcessInformation child;
            if (!CreateProcessW(args[first], ChildCommandLine(args, first), IntPtr.Zero, IntPtr.Zero,
                true, ExtendedStartupInfoPresent | CreateSuspended | CreateNoWindow, IntPtr.Zero, null,
                ref startup, out child)) throw Failure("Launch producer in its job");
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(inherited);
            Marshal.FreeHGlobal(jobList);
            foreach (IntPtr handle in handles) Close(handle);
        }
    }

    private static int SuperviseChild(IntPtr job, IntPtr manager, string[] args)
    {
        EnsureManagerAlive(manager);
        ProcessInformation child = CreateContainedProcess(job, args, 6);
        try
        {
            bool assigned;
            if (!IsProcessInJob(child.Process, job, out assigned) || !assigned)
            {
                // The exact newly created process has never been resumed.
                if (!TerminateProcess(child.Process, TerminatedExitCode))
                    throw Failure("Terminate unverified suspended producer");
                if (WaitForSingleObject(child.Process, DrainMilliseconds) != WaitObject)
                    throw new TimeoutException("Could not confirm suspended producer exit");
                throw new InvalidOperationException("Could not verify the producer belongs to its job");
            }

            EnsureManagerAlive(manager);
            if (ResumeThread(child.Thread) == uint.MaxValue) throw Failure("Resume contained producer");
            uint result = WaitForMultipleObjects(2, new[] { manager, child.Process }, false, Infinite);
            if (result == WaitObject) return (int)TerminatedExitCode;
            if (result != WaitObject + 1) throw Failure("Wait for manager or producer");
            uint exit;
            if (!GetExitCodeProcess(child.Process, out exit)) throw Failure("Read producer exit");
            return unchecked((int)exit);
        }
        finally
        {
            Close(child.Thread);
            Close(child.Process);
        }
    }

    private static int Run(string[] args)
    {
        ulong expected;
        if (!ulong.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out expected) || expected == 0)
            throw new ArgumentException("Invalid manager process creation token");
        if (!IsAbsolutePath(args[4]) || !IsAbsolutePath(args[6]) || args[5].Length == 0 || args[5].Length > 128)
            throw new ArgumentException("Expected absolute launch paths and a valid ticket nonce");

        // Holding this handle prevents recovery from revoking another launch in progress.
        using (var ticket = new FileStream(args[4], FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            VerifyTicket(ticket, args[5]);
            IntPtr manager = ManagerHandle(args[2]);
            try
            {
                if (CreationToken(manager) != expected)
                    throw new InvalidOperationException("Manager process creation token does not match");
                EnsureManagerAlive(manager);
                IntPtr job = CreateOwnedJob(args[1]);
                try
                {
                    var limits = new ExtendedLimitInformation();
                    limits.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnClose;
                    if (!SetInformationJobObject(job, JobObjectExtendedLimit, ref limits,
                        Marshal.SizeOf(typeof(ExtendedLimitInformation)))) throw Failure("Configure producer job");
                    try { return SuperviseChild(job, manager, args); }
                    finally { TerminateAndDrain(job); }
                }
                finally { Close(job); }
            }
            finally { Close(manager); }
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length == 2 && args[0] == "identity")
            {
                IntPtr process = ManagerHandle(args[1]);
                try
                {
                    EnsureManagerAlive(process);
                    Console.WriteLine(CreationToken(process).ToString(CultureInfo.InvariantCulture));
                    return 0;
                }
                finally { Close(process); }
            }
            if (args.Length >= 2 && JobName.IsMatch(args[1]))
            {
                if (args.Length == 2 && (args[0] == "query" || args[0] == "terminate"))
                {
                    Console.WriteLine(InspectJob(args[1], args[0] == "terminate").ToString(CultureInfo.InvariantCulture));
                    return 0;
                }
                if (args.Length >= 7 && args[0] == "run") return Run(args);
            }
            throw new ArgumentException("Invalid producer job command");
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.Message);
            return 1;
        }
    }
}
