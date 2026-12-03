using System;
using System.ComponentModel;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

internal static class ProjectTestRunner
{
    private static string Stage="SETUP";
    private static string ProfileFolder;
    private static bool TreeStopped=true, ProfileRemoved=true;
    private static string ReceiptFile;
    private static int ProfileCleanupStatus;

    private static void PublishResult(string json) {
        if(ReceiptFile!=null && !File.Exists(ReceiptFile)) {
            byte[] bytes=new UTF8Encoding(false).GetBytes(json+"\n");
            using(var stream=new FileStream(ReceiptFile,FileMode.CreateNew,FileAccess.Write,FileShare.Read)) {
                stream.Write(bytes,0,bytes.Length);stream.Flush(true);
            }
        }
        try {Console.WriteLine(json);} catch(IOException) { }
    }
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
    private static readonly IntPtr AttributeSecurityCapabilities = new IntPtr(0x00020009);
    private static readonly IntPtr AttributeAllApplicationPackagesPolicy = new IntPtr(0x0002000f);
    private static readonly Regex JobName = new Regex(
        @"\AGlobal\\HookAI-Test-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z",
        RegexOptions.CultureInvariant);
    private static readonly Regex ContainerName = new Regex(@"\Ahookai-test-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z");

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityCapabilities {
        internal IntPtr AppContainerSid, Capabilities;
        internal uint CapabilityCount, Reserved;
    }
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr capabilities,uint count,out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern int GetAppContainerFolderPath(string sid,out IntPtr folder);
    [DllImport("advapi32.dll")]
    private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)]
    private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr value, uint length, out uint required);
    [StructLayout(LayoutKind.Sequential)]
    private struct GenericMapping {internal uint Read,Write,Execute,All;}
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool DuplicateToken(IntPtr token,int level,out IntPtr duplicate);
    [DllImport("advapi32.dll",SetLastError=true)]
    private static extern bool AccessCheck(IntPtr descriptor,IntPtr token,uint desired,ref GenericMapping mapping,
        IntPtr privileges,ref uint privilegeLength,out uint granted,out bool accessStatus);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern IntPtr CreateFileW(string name, uint access, uint share, ref SecurityAttributes security,
        uint disposition, uint flags, IntPtr template);

    private static IntPtr ContainerSid(string name) {
        if (!ContainerName.IsMatch(name)) throw new ArgumentException("Invalid test container name");
        IntPtr sid;
        if (DeriveAppContainerSidFromAppContainerName(name,out sid) != 0 || sid == IntPtr.Zero)
            throw new InvalidOperationException("AppContainer SID derivation failed");
        return sid;
    }

    private static string ProfilePath(IntPtr sid) {
        IntPtr folder;
        int result=GetAppContainerFolderPath(new SecurityIdentifier(sid).Value,out folder);
        if(result!=0) return null;
        try {return Marshal.PtrToStringUni(folder);}
        finally {Marshal.FreeCoTaskMem(folder);}
    }

    private static IntPtr TokenValue(IntPtr token, int informationClass) {
        uint size;
        GetTokenInformation(token,informationClass,IntPtr.Zero,0,out size);
        if (size == 0 || size > 65536) throw new InvalidOperationException("Token verification unavailable");
        IntPtr buffer=Marshal.AllocHGlobal((int)size);
        if (!GetTokenInformation(token,informationClass,buffer,size,out size)) {
            Marshal.FreeHGlobal(buffer);throw Failure("Read container token");
        }
        return buffer;
    }

    private static bool GrantsRead(IntPtr token,string package) {
        IntPtr descriptor;
        if(!ConvertStringSecurityDescriptorToSecurityDescriptorW("O:SYG:SYD:(A;;0x1;;;WD)"+
            (package==null?"":"(A;;0x1;;;"+package+")"),1,out descriptor,IntPtr.Zero)) throw Failure("Build token access probe");
        IntPtr privileges=Marshal.AllocHGlobal(1024);
        try {
            uint size=1024,granted;bool allowed;var mapping=new GenericMapping {Read=1,Write=2,Execute=4,All=7};
            if(!AccessCheck(descriptor,token,1,ref mapping,privileges,ref size,out granted,out allowed))
                throw Failure("Verify LPAC effective access");
            return allowed && (granted&1)==1;
        } finally {Marshal.FreeHGlobal(privileges);LocalFree(descriptor);}
    }

    private static void VerifyContainer(IntPtr process, IntPtr expectedSid) {
        Stage="TOKEN_OPEN";
        IntPtr token;
        if (!OpenProcessToken(process,10,out token)) throw Failure("Open container token");
        try {
            Stage="TOKEN_APPCONTAINER";IntPtr value=TokenValue(token,29);
            try {if (Marshal.ReadInt32(value)!=1) throw new InvalidOperationException("Child is not an AppContainer");}
            finally {Marshal.FreeHGlobal(value);}
            Stage="TOKEN_SID";value=TokenValue(token,31);
            try {
                if (new SecurityIdentifier(Marshal.ReadIntPtr(value)).Value!=new SecurityIdentifier(expectedSid).Value)
                    throw new InvalidOperationException("Container identity mismatch");
            } finally {Marshal.FreeHGlobal(value);}
            Stage="TOKEN_LOW_INTEGRITY";value=TokenValue(token,25);
            try {
                if(new SecurityIdentifier(Marshal.ReadIntPtr(value)).Value!="S-1-16-4096")
                    throw new InvalidOperationException("Container integrity is not Low");
            } finally {Marshal.FreeHGlobal(value);}
            Stage="TOKEN_CAPABILITIES";value=TokenValue(token,30);
            try {if (Marshal.ReadInt32(value)!=0) throw new InvalidOperationException("Unexpected container capabilities");}
            finally {Marshal.FreeHGlobal(value);}
            Stage="TOKEN_PACKAGE_ACCESS";
            IntPtr duplicate;
            if(!DuplicateToken(token,1,out duplicate)) throw Failure("Duplicate token for access proof");
            try {
                // This mode is explicitly an ordinary zero-capability AppContainer,
                // not LPAC. Verify both package-side grants and the denied control.
                if(!GrantsRead(duplicate,"AC") || !GrantsRead(duplicate,new SecurityIdentifier(expectedSid).Value) ||
                    GrantsRead(duplicate,null)) throw new InvalidOperationException("Container access proof failed");
            } finally {Close(duplicate);}
        } finally {Close(token);}
    }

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

    private static ProcessInformation CreateContainedProcess(IntPtr job, string[] args, IntPtr sid)
    {
        var handles = new IntPtr[3];
        IntPtr attributes=IntPtr.Zero,inherited=IntPtr.Zero,jobList=IntPtr.Zero,capabilities=IntPtr.Zero,policy=IntPtr.Zero,environment=IntPtr.Zero;
        bool initialized = false;
        try
        {
            var security=new SecurityAttributes {Length=Marshal.SizeOf(typeof(SecurityAttributes)),InheritHandle=1};
            for (int i = 0; i < handles.Length; i++)
            {
                handles[i]=CreateFileW("NUL",i==0?0x80000000:0x40000000,3,ref security,3,0,IntPtr.Zero);
                if (handles[i]==new IntPtr(-1)) {handles[i]=IntPtr.Zero;throw Failure("Open isolated standard handle");}
            }
            UIntPtr size = UIntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 4, 0, ref size);
            int error = Marshal.GetLastWin32Error();
            if (error != ErrorInsufficientBuffer || size == UIntPtr.Zero)
                throw Failure("Size process attributes", error);
            attributes = Marshal.AllocHGlobal(checked((int)size.ToUInt64()));
            if (!InitializeProcThreadAttributeList(attributes, 4, 0, ref size))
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

            capabilities=Marshal.AllocHGlobal(Marshal.SizeOf(typeof(SecurityCapabilities)));
            Marshal.StructureToPtr(new SecurityCapabilities {AppContainerSid=sid},capabilities,false);
            if (!UpdateProcThreadAttribute(attributes,0,AttributeSecurityCapabilities,capabilities,
                new UIntPtr((uint)Marshal.SizeOf(typeof(SecurityCapabilities))),IntPtr.Zero,IntPtr.Zero))
                throw Failure("Set capability-free container");
            policy=Marshal.AllocHGlobal(4);Marshal.WriteInt32(policy,0);
            if (!UpdateProcThreadAttribute(attributes,0,AttributeAllApplicationPackagesPolicy,policy,
                new UIntPtr(4),IntPtr.Zero,IntPtr.Zero)) throw Failure("Set container application package policy");

            string system=Environment.GetEnvironmentVariable("SystemRoot");
            var variables=new SortedDictionary<string,string>(StringComparer.OrdinalIgnoreCase) {
                {"SystemRoot",system},{"WINDIR",system},{"PATH",Path.GetDirectoryName(args[7])+";"+Path.Combine(system,"System32")},
                {"TEMP",args[9]},{"TMP",args[9]},{"USERPROFILE",args[9]},{"HOME",args[9]},
                {"APPDATA",args[9]},{"LOCALAPPDATA",Environment.GetEnvironmentVariable("LOCALAPPDATA")}
            };
            var block=new StringBuilder();foreach(var item in variables) block.Append(item.Key).Append('=').Append(item.Value).Append('\0');
            block.Append('\0');environment=Marshal.StringToHGlobalUni(block.ToString());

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
            // Constant trusted launcher: project data is only a literal argv file.
            // Direct files avoids CLI glob expansion; symlink preservation avoids
            // probing ancestors outside the already alias-free captured tree.
            const string launcher="for(const k of ['TEMP','TMP','HOME','USERPROFILE','APPDATA','LOCALAPPDATA'])process.env[k]=process.argv[2];"+
                "const s=require('node:test').run({files:[process.argv[1]],isolation:'none'});"+
                "s.on('data',()=>{});s.on('test:fail',()=>{process.exitCode=1});s.on('error',()=>{process.exitCode=1});";
            string[] command={args[7],"--preserve-symlinks","--preserve-symlinks-main","-e",launcher,"--",args[8],args[9]};
            Stage="CREATE_APPCONTAINER";
            if (!CreateProcessW(args[7], ChildCommandLine(command, 0), IntPtr.Zero, IntPtr.Zero,
                true, ExtendedStartupInfoPresent | CreateSuspended | CreateNoWindow | 0x400, environment, args[10],
                ref startup, out child)) throw Failure("Launch producer in its job");
            TreeStopped=false;
            return child;
        }
        finally
        {
            if (initialized) DeleteProcThreadAttributeList(attributes);
            Marshal.FreeHGlobal(attributes);
            Marshal.FreeHGlobal(inherited);
            Marshal.FreeHGlobal(jobList);
            Marshal.FreeHGlobal(capabilities);Marshal.FreeHGlobal(policy);Marshal.FreeHGlobal(environment);
            foreach (IntPtr handle in handles) Close(handle);
        }
    }

    private static long SuperviseChild(IntPtr job, IntPtr manager, string[] args, IntPtr sid)
    {
        EnsureManagerAlive(manager);
        ProcessInformation child = CreateContainedProcess(job, args, sid);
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

            VerifyContainer(child.Process,sid);
            EnsureManagerAlive(manager);
            if (ResumeThread(child.Thread) == uint.MaxValue) throw Failure("Resume contained producer");
            uint result = WaitForMultipleObjects(2, new[] { manager, child.Process }, false,UInt32.Parse(args[11],CultureInfo.InvariantCulture));
            if (result == WaitObject) return -1;
            if (result == WaitTimeout) return -2;
            if (result != WaitObject + 1) throw Failure("Wait for manager or producer");
            uint exit;
            if (!GetExitCodeProcess(child.Process, out exit)) throw Failure("Read producer exit");
            return exit;
        }
        finally
        {
            Close(child.Thread);
            Close(child.Process);
        }
    }

    private static void Run(string[] args)
    {
        ulong expected;
        if (!ulong.TryParse(args[3], NumberStyles.None, CultureInfo.InvariantCulture, out expected) || expected == 0)
            throw new ArgumentException("Invalid manager process creation token");
        uint timeout;
        if (!IsAbsolutePath(args[4]) || !IsAbsolutePath(args[7]) || !IsAbsolutePath(args[8]) || !IsAbsolutePath(args[9]) ||
            !IsAbsolutePath(args[10]) || args[5].Length == 0 || args[5].Length > 128 || !UInt32.TryParse(args[11],out timeout) || timeout<100 || timeout>120000)
            throw new ArgumentException("Expected absolute launch paths and a valid ticket nonce");
        ReceiptFile=Path.Combine(Path.GetDirectoryName(args[4]),"container-result.json");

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
                    long exit=-1;bool verified=false,owned=false;
                    IntPtr sid=ContainerSid(args[6]);
                    try {
                        Stage="PROFILE_CREATE";
                        if(ProfilePath(sid)!=null) throw new InvalidOperationException("Container identity already exists");
                        IntPtr createdSid;
                        int creation=CreateAppContainerProfile(args[6],args[6],"Disposable HookAI project test",IntPtr.Zero,0,out createdSid);
                        if(creation!=0) throw new InvalidOperationException("Fresh container profile creation unavailable");
                        owned=true;ProfileRemoved=false;
                        try {
                            if(new SecurityIdentifier(createdSid).Value!=new SecurityIdentifier(sid).Value)
                                throw new InvalidOperationException("Created profile identity mismatch");
                        } finally {FreeSid(createdSid);}
                        ProfileFolder=ProfilePath(sid);
                        if(String.IsNullOrEmpty(ProfileFolder)) throw new InvalidOperationException("Created profile unavailable");
                        try {exit=SuperviseChild(job,manager,args,sid);verified=true;}
                        finally {TerminateAndDrain(job);TreeStopped=true;}
                    } finally {
                        try {
                            if(owned && TreeStopped) {
                                ProfileCleanupStatus=DeleteAppContainerProfile(args[6]);
                                if(ProfileCleanupStatus!=0 || ProfilePath(sid)!=null) {
                                    Stage="PROFILE_CLEANUP";
                                    throw new InvalidOperationException("Owned profile cleanup unconfirmed");
                                }
                                ProfileRemoved=true;
                            }
                        } finally {FreeSid(sid);}
                    }
                    bool unavailable=exit<0 || exit>1;
                    PublishResult("{\"status\":\""+(exit==0?"passed":unavailable?"unavailable":"failed")+
                        "\",\"exitCode\":"+(exit<0?"null":exit.ToString(CultureInfo.InvariantCulture))+
                        (unavailable?",\"reason\":\""+(exit==-1?"manager-exited":exit==-2?"timeout":"test-runtime-unavailable")+"\"":"")+
                        ",\"isolation\":\"appcontainer-offline\""+
                        ",\"appContainer\":"+verified.ToString().ToLowerInvariant()+",\"lowPrivilege\":"+verified.ToString().ToLowerInvariant()+
                        ",\"profileRemoved\":"+ProfileRemoved.ToString().ToLowerInvariant()+
                        ",\"processTreeStopped\":"+TreeStopped.ToString().ToLowerInvariant()+"}");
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
            if(args.Length==2 && args[0]=="profile-state") {
                IntPtr sid=ContainerSid(args[1]);
                try {Console.WriteLine(ProfilePath(sid)==null?"absent":"present");return 0;}
                finally {FreeSid(sid);}
            }
            if(args.Length==2 && args[0]=="sid") {
                IntPtr sid=ContainerSid(args[1]);
                try {Console.WriteLine(new SecurityIdentifier(sid).Value);return 0;}
                finally {FreeSid(sid);}
            }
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
                if (args.Length == 12 && args[0] == "run") {Run(args);return 0;}
            }
            throw new ArgumentException("Invalid producer job command");
        }
        catch (Exception error)
        {
            PublishResult("{\"status\":\"unavailable\",\"reason\":\""+Stage+"\",\"nativeCode\":"+
                (error is Win32Exception?((Win32Exception)error).NativeErrorCode:0).ToString(CultureInfo.InvariantCulture)+
                ",\"profileRemoved\":"+ProfileRemoved.ToString().ToLowerInvariant()+
                ",\"profileCleanupStatus\":"+ProfileCleanupStatus+
                ",\"processTreeStopped\":"+TreeStopped.ToString().ToLowerInvariant()+"}");
            return 1;
        }
    }
}
