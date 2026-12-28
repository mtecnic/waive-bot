// A small program for test/unit/winContainerReal.test.ts: the helper as it would find another PC. It starts the real
// helper (real.exe beside it) with the words it was given and ends as that ends. Its own file name says which PC:
//   noDesktops.exe   nobody can make a desktop there (it runs in a job that forbids it)
//   ordinary.exe     the person is no administrator, and the app runs at the ordinary level
// When it is ended itself, its job closes and the helper goes with it, as if the two were one program.
// Compiled by the test with the compiler every Windows has, so nothing newer than C# 5.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class OtherPc
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public long processTime, jobTime; public uint flags; public UIntPtr min, max; public uint processes; public UIntPtr affinity; public uint priority, scheduling;
        public ulong readOps, writeOps, otherOps, read, written, other; public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Group { public IntPtr sid; public int attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct Startup { public int size; public IntPtr r, desktop, title; public int x, y, width, height, columns, rows, fill, flags; public short show, more; public IntPtr r2, input, output, error; }
    [StructLayout(LayoutKind.Sequential)] private struct Started { public IntPtr process, thread; public int processId, threadId; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObjectW(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref uint value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref Limits value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool CreateRestrictedToken(IntPtr token, uint flags, int disabled, IntPtr disable, int deleted, IntPtr delete, int restricted, IntPtr restrict, out IntPtr made);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool SetTokenInformation(IntPtr token, int kind, IntPtr value, int size);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcessAsUserW(IntPtr token, string file, StringBuilder line, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string folder, ref Startup startup, out Started started);

    private static void Must(bool ok, string what)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), what);
    }

    /// <summary>What Windows gives somebody who is no administrator, and an administrator whose programs were not started "as administrator".</summary>
    private static IntPtr OrdinaryToken()
    {
        IntPtr own, token;
        Must(OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80 | 0x100, out own), "the token");
        Must(CreateRestrictedToken(own, 4, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out token), "the lesser token");
        var level = new SecurityIdentifier("S-1-16-8192");
        var bytes = new byte[level.BinaryLength];
        level.GetBinaryForm(bytes, 0);
        IntPtr sid = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, sid, bytes.Length);
        var label = new Group();
        label.sid = sid;
        label.attributes = 0x20;
        int size = Marshal.SizeOf(typeof(Group));
        IntPtr value = Marshal.AllocHGlobal(size);
        Marshal.StructureToPtr(label, value, false);
        Must(SetTokenInformation(token, 25, value, size + bytes.Length), "the ordinary level");
        // Its own things name the person, not the administrators.
        var list = new RawAcl(GenericAcl.AclRevision, 2);
        foreach (SecurityIdentifier who in new SecurityIdentifier[] { WindowsIdentity.GetCurrent().User, new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null) }) list.InsertAce(list.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, 0x10000000, who, false, null));
        var acl = new byte[list.BinaryLength];
        list.GetBinaryForm(acl, 0);
        IntPtr allow = Marshal.AllocHGlobal(IntPtr.Size + acl.Length), at = new IntPtr(allow.ToInt64() + IntPtr.Size);
        Marshal.Copy(acl, 0, at, acl.Length);
        Marshal.WriteIntPtr(allow, at);
        Must(SetTokenInformation(token, 6, allow, IntPtr.Size + acl.Length), "its own list");
        return token;
    }

    private static int Main(string[] args)
    {
        bool ordinary = string.Equals(AppDomain.CurrentDomain.FriendlyName, "ordinary.exe", StringComparison.OrdinalIgnoreCase);
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        uint noDesktops = 0x40;
        if (!ordinary) Must(SetInformationJobObject(job, 4, ref noDesktops, 4), "the limit");
        var limits = new Limits();
        limits.flags = 0x2000; // ends with the job
        Must(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(Limits))), "the end with the job");
        Must(AssignProcessToJobObject(job, GetCurrentProcess()), "the job");
        var line = new StringBuilder("\"" + Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "real.exe") + "\"");
        // No word the app hands over holds a quotation mark or ends with a backslash.
        foreach (string arg in args) line.Append(" \"").Append(arg).Append('"');
        IntPtr token;
        if (ordinary) token = OrdinaryToken();
        else Must(OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8, out token), "the token");
        var startup = new Startup();
        startup.size = Marshal.SizeOf(typeof(Startup));
        startup.flags = 0x100;
        startup.input = GetStdHandle(-10);
        startup.output = GetStdHandle(-11);
        startup.error = GetStdHandle(-12);
        foreach (IntPtr handle in new IntPtr[] { startup.input, startup.output, startup.error }) SetHandleInformation(handle, 1, 1);
        Started started;
        Must(CreateProcessAsUserW(token, null, line, IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, null, ref startup, out started), "the helper");
        WaitForSingleObject(started.process, 0xFFFFFFFF);
        uint code;
        Must(GetExitCodeProcess(started.process, out code), "how the helper ended");
        return unchecked((int)code);
    }
}
