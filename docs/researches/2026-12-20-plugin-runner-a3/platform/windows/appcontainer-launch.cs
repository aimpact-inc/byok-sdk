// A3 research (#3413), Windows only. Written on Linux; run by the hosted-runner evidence workflow.
// Starts one runner in a Job Object (memory, process count and CPU budgets, killed with the job) and,
// with --appcontainer, inside an AppContainer with no capabilities (no network, no user files unless an
// ACL grants the container SID). The runner inherits only the three standard handles and gets an
// environment holding SystemRoot alone, plus in an AppContainer the folder variables CreateProcess
// redirects into the container. After the runner exits, one JSON line on stderr reports the
// applied boundary, the job's peak memory, CPU time and process count; the exit code is the runner's.
//
//   appcontainer-launch.exe --sid
//   appcontainer-launch.exe [--appcontainer] [--memory-mib N] [--processes N] [--cpu-cores N] -- <program>
using System;
using System.Runtime.InteropServices;
using System.Text;

static class AppContainerLaunch
{
    const string ContainerName = "byok.a3.runner";
    const int PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002;
    const int PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = 0x00020009;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000, CREATE_SUSPENDED = 0x4, CREATE_UNICODE_ENVIRONMENT = 0x400;
    const int STARTF_USESTDHANDLES = 0x100;
    const uint JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x8, JOB_OBJECT_LIMIT_PROCESS_MEMORY = 0x100;
    const uint JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
    const int JobObjectBasicAccountingInformation = 1, JobObjectExtendedLimitInformation = 9, JobObjectCpuRateControlInformation = 15;
    const uint JOB_OBJECT_CPU_RATE_CONTROL_ENABLE = 0x1, JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP = 0x4;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO
    {
        public int cb; public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid, Capabilities; public uint CapabilityCount, Reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_CPU_RATE_CONTROL_INFORMATION { public uint ControlFlags, CpuRate; }
    [StructLayout(LayoutKind.Sequential)]
    struct JOBOBJECT_BASIC_ACCOUNTING_INFORMATION
    {
        public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
        public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertSidToStringSid(IntPtr sid, out string text);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit, uint flags,
        IntPtr environment, string directory, ref STARTUPINFOEX startup, out PROCESS_INFORMATION info);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr info, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    static IntPtr ContainerSid()
    {
        IntPtr sid;
        int hr = CreateAppContainerProfile(ContainerName, ContainerName, "A3 runner research", IntPtr.Zero, 0, out sid);
        if (hr == unchecked((int)0x800700B7)) hr = DeriveAppContainerSidFromAppContainerName(ContainerName, out sid);
        if (hr != 0) throw new Exception("AppContainer profile failed: 0x" + hr.ToString("X8"));
        return sid;
    }

    static IntPtr Pinned<T>(T value)
    {
        IntPtr memory = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(T)));
        Marshal.StructureToPtr(value, memory, false);
        return memory;
    }

    static int Main(string[] args)
    {
        bool appContainer = false; long memoryMiB = 0; uint processes = 0; int cpuCores = 0; int i = 0;
        for (; i < args.Length && args[i] != "--"; i++)
        {
            if (args[i] == "--sid") { string text; ConvertSidToStringSid(ContainerSid(), out text); Console.WriteLine(text); return 0; }
            else if (args[i] == "--appcontainer") appContainer = true;
            else if (args[i] == "--memory-mib") memoryMiB = long.Parse(args[++i]);
            else if (args[i] == "--processes") processes = uint.Parse(args[++i]);
            else if (args[i] == "--cpu-cores") cpuCores = int.Parse(args[++i]);
            else { Console.Error.WriteLine("unknown argument " + args[i]); return 64; }
        }
        if (i + 1 >= args.Length) { Console.Error.WriteLine("usage: appcontainer-launch [options] -- <program>"); return 64; }
        string program = args[i + 1];

        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        limits.Basic.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
        if (memoryMiB > 0) { limits.Basic.LimitFlags |= JOB_OBJECT_LIMIT_PROCESS_MEMORY; limits.ProcessMemoryLimit = (UIntPtr)(ulong)(memoryMiB << 20); }
        if (processes > 0) { limits.Basic.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS; limits.Basic.ActiveProcessLimit = processes; }
        if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, Pinned(limits), Marshal.SizeOf(limits)))
            throw new Exception("job limits failed: " + Marshal.GetLastWin32Error());
        if (cpuCores > 0)
        {
            // CpuRate is the share of all processors in hundredths of a percent.
            var rate = new JOBOBJECT_CPU_RATE_CONTROL_INFORMATION {
                ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP,
                CpuRate = (uint)Math.Min(10000, 10000 * cpuCores / Environment.ProcessorCount) };
            if (!SetInformationJobObject(job, JobObjectCpuRateControlInformation, Pinned(rate), Marshal.SizeOf(rate)))
                throw new Exception("cpu rate failed: " + Marshal.GetLastWin32Error());
        }

        int attributes = appContainer ? 2 : 1;
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, attributes, 0, ref size);
        IntPtr list = Marshal.AllocHGlobal(size);
        if (!InitializeProcThreadAttributeList(list, attributes, 0, ref size)) throw new Exception("attribute list failed");
        // Only the standard handles cross into the runner.
        IntPtr[] std = { GetStdHandle(-10), GetStdHandle(-11), GetStdHandle(-12) };
        IntPtr handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
        Marshal.Copy(std, 0, handles, 3);
        if (!UpdateProcThreadAttribute(list, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles, (IntPtr)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero))
            throw new Exception("handle list failed: " + Marshal.GetLastWin32Error());
        string sidText = null;
        if (appContainer)
        {
            IntPtr sid = ContainerSid();
            ConvertSidToStringSid(sid, out sidText);
            var caps = new SECURITY_CAPABILITIES { AppContainerSid = sid, Capabilities = IntPtr.Zero, CapabilityCount = 0 };
            if (!UpdateProcThreadAttribute(list, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, Pinned(caps), (IntPtr)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero))
                throw new Exception("security capabilities failed: " + Marshal.GetLastWin32Error());
        }

        var startup = new STARTUPINFOEX();
        startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = std[0]; startup.StartupInfo.hStdOutput = std[1]; startup.StartupInfo.hStdError = std[2];
        startup.lpAttributeList = list;
        // The runner gets no environment of the Host's. Creating an AppContainer process failed with
        // ERROR_ENVVAR_NOT_FOUND (203) on a block of SystemRoot alone: CreateProcess redirects LOCALAPPDATA, TEMP and
        // TMP into the container's folder, so the block carries them. The procedure records what the runner sees.
        var block = new StringBuilder();
        if (appContainer)
        {
            string temp = System.IO.Path.GetTempPath().TrimEnd('\\');
            block.Append("LOCALAPPDATA=" + Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) + "\0");
            block.Append("SystemRoot=" + Environment.GetEnvironmentVariable("SystemRoot") + "\0");
            block.Append("TEMP=" + temp + "\0TMP=" + temp + "\0");
        }
        else block.Append("SystemRoot=" + Environment.GetEnvironmentVariable("SystemRoot") + "\0");
        IntPtr environment = Marshal.StringToHGlobalUni(block.ToString() + "\0");
        PROCESS_INFORMATION info;
        if (!CreateProcess(null, new StringBuilder("\"" + program + "\""), IntPtr.Zero, IntPtr.Zero, true,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT, environment, null, ref startup, out info))
        {
            Console.Error.WriteLine("{\"launcher\":\"windows\",\"error\":\"sandbox_unavailable\",\"win32\":" + Marshal.GetLastWin32Error() + "}");
            return 69;
        }
        if (!AssignProcessToJobObject(job, info.hProcess)) throw new Exception("job assignment failed: " + Marshal.GetLastWin32Error());
        var wall = System.Diagnostics.Stopwatch.StartNew();
        ResumeThread(info.hThread);
        WaitForSingleObject(info.hProcess, 0xFFFFFFFF);
        wall.Stop();
        uint code;
        GetExitCodeProcess(info.hProcess, out code);
        IntPtr query = Marshal.AllocHGlobal(Marshal.SizeOf(limits));
        QueryInformationJobObject(job, JobObjectExtendedLimitInformation, query, Marshal.SizeOf(limits), IntPtr.Zero);
        var after = (JOBOBJECT_EXTENDED_LIMIT_INFORMATION)Marshal.PtrToStructure(query, typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        // CPU time over wall time gives the cores the job used; TotalProcesses shows whether a child started.
        IntPtr accountingMemory = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)));
        QueryInformationJobObject(job, JobObjectBasicAccountingInformation, accountingMemory, Marshal.SizeOf(typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)), IntPtr.Zero);
        var accounting = (JOBOBJECT_BASIC_ACCOUNTING_INFORMATION)Marshal.PtrToStructure(accountingMemory, typeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION));
        long cpuMs = (accounting.TotalUserTime + accounting.TotalKernelTime) / 10000;
        Console.Error.WriteLine("{\"launcher\":\"windows\",\"appContainer\":" + (appContainer ? "true" : "false")
            + ",\"sid\":\"" + (sidText ?? "") + "\",\"memoryLimitMiB\":" + memoryMiB + ",\"processLimit\":" + processes
            + ",\"cpuCores\":" + cpuCores + ",\"peakProcessMemoryBytes\":" + after.PeakProcessMemoryUsed
            + ",\"cpuMs\":" + cpuMs + ",\"wallMs\":" + wall.ElapsedMilliseconds + ",\"totalProcesses\":" + accounting.TotalProcesses
            + ",\"exitCode\":" + code + "}");
        return (int)code;
    }
}
