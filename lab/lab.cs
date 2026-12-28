// An experiment, not part of the app: which desktop and which token let a program in an app container start, and which of
// them keep it from the person's screen. Prints one block per combination.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

internal static class Lab
{
    [StructLayout(LayoutKind.Sequential)] struct SA { public int nLength; public IntPtr sd; public int inherit; }
    [StructLayout(LayoutKind.Sequential)] struct SIDATTR { public IntPtr Sid; public int Attributes; }
    [StructLayout(LayoutKind.Sequential)] struct CAPS { public IntPtr sid; public IntPtr caps; public int count; public int reserved; }
    [StructLayout(LayoutKind.Sequential)] struct SI { public int cb; public IntPtr r; public IntPtr lpDesktop; public IntPtr title; public int x, y, xs, ys, xc, yc, fill, flags; public short show, cb2; public IntPtr r2, hin, hout, herr; }
    [StructLayout(LayoutKind.Sequential)] struct SIEX { public SI si; public IntPtr attrs; }
    [StructLayout(LayoutKind.Sequential)] struct PI { public IntPtr p, t; public int pid, tid; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowStationW(string n, uint f, uint a, ref SA sa);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseWindowStation(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessWindowStation(IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetThreadDesktop(uint t);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateDesktopW(string n, IntPtr d, IntPtr m, uint f, uint a, ref SA sa);
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr h);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool GetUserObjectInformationW(IntPtr h, int i, StringBuilder b, int n, out int need);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string s, uint r, out IntPtr sd, IntPtr z);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr sd, uint r, uint i, out IntPtr s, IntPtr z);
    [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr h, int k, uint i, IntPtr o, IntPtr g, IntPtr d, IntPtr s, out IntPtr sd);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool def);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint a, out IntPtr t);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr t, int c, IntPtr b, int n, out int need);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool SetTokenInformation(IntPtr t, int c, IntPtr b, int n);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr t, uint f, int dc, IntPtr d, int pc, IntPtr p, int rc, IntPtr r, out IntPtr n);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessAsUserW(IntPtr t, string a, StringBuilder c, IntPtr pa, IntPtr ta, bool inh, uint f, IntPtr e, string cwd, ref SIEX si, out PI pi);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcessW(string a, StringBuilder c, IntPtr pa, IntPtr ta, bool inh, uint f, IntPtr e, string cwd, ref SIEX si, out PI pi);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr l, int c, int f, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr l, uint f, IntPtr a, IntPtr v, IntPtr s, IntPtr p, IntPtr r);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint c);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint c);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, string n);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref uint v, int n);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int CreateAppContainerProfile(string n, string d, string e, IntPtr c, uint k, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string n, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeleteAppContainerProfile(string n);

    static string me = WindowsIdentity.GetCurrent().User.Value, logon = "", box;
    static IntPtr boxSid;
    static string Err() { int e = Marshal.GetLastWin32Error(); return "error " + e + " " + new Win32Exception(e).Message; }
    static string Name(IntPtr h) { int n; var b = new StringBuilder(300); return GetUserObjectInformationW(h, 2, b, 600, out n) ? b.ToString() : Err(); }
    static string Sddl(IntPtr h) { IntPtr sd, s; uint e = GetSecurityInfo(h, 7, 0x17, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out sd); if (e != 0) return "error " + e; return ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, 0x17, out s, IntPtr.Zero) ? Marshal.PtrToStringUni(s) : Err(); }
    static SA Allow(string text) { IntPtr sd; if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(text, 1, out sd, IntPtr.Zero)) throw new Exception(text + ": " + Err()); var sa = new SA(); sa.nLength = Marshal.SizeOf(typeof(SA)); sa.sd = sd; return sa; }

    static IntPtr Own() { IntPtr t; if (!OpenProcessToken(GetCurrentProcess(), 0x1 | 0x2 | 0x8 | 0x80 | 0x100 | 0x20 | 0x40, out t)) throw new Exception("OpenProcessToken " + Err()); return t; }

    static IntPtr Token(string kind)
    {
        IntPtr own = Own(), token, groups; int size;
        GetTokenInformation(own, 2, IntPtr.Zero, 0, out size); groups = Marshal.AllocHGlobal(size); GetTokenInformation(own, 2, groups, size, out size);
        int count = Marshal.ReadInt32(groups), entry = Marshal.SizeOf(typeof(SIDATTR)), found = 0; IntPtr off = Marshal.AllocHGlobal(entry * (count + 1));
        for (int i = 0; i < count; i++)
        {
            var g = (SIDATTR)Marshal.PtrToStructure(new IntPtr(groups.ToInt64() + IntPtr.Size + (long)i * entry), typeof(SIDATTR));
            string s = new SecurityIdentifier(g.Sid).Value; bool isLogon = ((uint)g.Attributes & 0xC0000000) == 0xC0000000;
            if (kind == "list") { Console.WriteLine("  group " + s + " " + ((uint)g.Attributes).ToString("x")); if (isLogon) logon = s; continue; }
            if ((isLogon && kind.Contains("L")) || (s == "S-1-5-32-544" && kind.Contains("A"))) { g.Attributes = 0; Marshal.StructureToPtr(g, new IntPtr(off.ToInt64() + (long)found * entry), false); found++; }
        }
        if (kind == "list") return IntPtr.Zero;
        if (!CreateRestrictedToken(own, 0, found, off, 0, IntPtr.Zero, 0, IntPtr.Zero, out token)) throw new Exception("CreateRestrictedToken " + Err());
        if (kind.Contains("D") || kind.Contains("E"))
        {
            // What this token's own objects allow: the person and the system (and, E, the container).
            var sa = Allow("D:(A;;GA;;;" + me + ")(A;;GA;;;SY)" + (kind.Contains("E") ? "(A;;GA;;;" + box + ")" : "")); bool p, d; IntPtr dacl; GetSecurityDescriptorDacl(sa.sd, out p, out dacl, out d);
            IntPtr v = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(v, dacl);
            if (!SetTokenInformation(token, 6, v, IntPtr.Size)) Console.WriteLine("  default dacl: " + Err());
        }
        if (kind.Contains("O"))
        {
            var sid = new SecurityIdentifier(me); var b = new byte[sid.BinaryLength]; sid.GetBinaryForm(b, 0); IntPtr m = Marshal.AllocHGlobal(b.Length); Marshal.Copy(b, 0, m, b.Length); IntPtr v = Marshal.AllocHGlobal(IntPtr.Size); Marshal.WriteIntPtr(v, m);
            if (!SetTokenInformation(token, 4, v, IntPtr.Size)) Console.WriteLine("  owner: " + Err());
        }
        return token;
    }

    /// <summary>lpDesktop for a kind of place; "" is the person's own. What is made stays open until the end.</summary>
    static string Desk(string kind)
    {
        if (kind == "person") return null;
        string low = "S:(ML;;NW;;;LW)";
        string all = "D:P(A;;GA;;;WD)(A;;GA;;;AC)(A;;GA;;;S-1-15-2-2)(A;;GA;;;" + logon + ")(A;;GA;;;" + me + ")(A;;GA;;;SY)(A;;GA;;;" + box + ")" + low;
        string boxAll = "D:P(A;;GA;;;" + me + ")(A;;GA;;;SY)(A;;GA;;;" + box + ")" + low;
        IntPtr before = GetProcessWindowStation(), station = before, desktop; string name = "lab-" + Guid.NewGuid().ToString("N").Substring(0, 8);
        string s = all, d = all;
        if (kind == "own-box") { s = boxAll; d = boxAll; }
        // The station all starts of a person share is opened when it is there already, with the rights of whoever made it first.
        if (kind == "own-narrow") { s = "D:P(A;;GA;;;" + me + ")(A;;GA;;;SY)(A;;0x20323;;;AC)" + low; d = "D:P(A;;GA;;;" + me + ")(A;;GA;;;SY)(A;;0x200ff;;;" + box + ")" + low; }
        if (kind == "own-no-create") { s = "D:P(A;;GA;;;" + me + ")(A;;GA;;;SY)(A;;0x20327;;;AC)" + low; d = boxAll; }
        if (kind == "own-no-label") { s = all.Replace(low, ""); d = s; }
        if (kind != "person-station")
        {
            var sa = Allow(s);
            station = CreateWindowStationW(null, 0, 0x10000000, ref sa);
            if (station == IntPtr.Zero) station = CreateWindowStationW(null, 0, 0x02000000, ref sa);
            if (station == IntPtr.Zero) throw new Exception("CreateWindowStation " + Err());
            if (!SetProcessWindowStation(station)) throw new Exception("SetProcessWindowStation " + Err());
        }
        try { var da = Allow(d); desktop = CreateDesktopW(name, IntPtr.Zero, IntPtr.Zero, 0, 0x10000000, ref da); if (desktop == IntPtr.Zero) throw new Exception("CreateDesktop " + Err()); held.Add(desktop); }
        finally { if (station != before) SetProcessWindowStation(before); }
        if (station != before) stations.Add(station);
        string full = Name(station) + "\\" + name;
        Console.WriteLine("  place " + full + "\n    station " + Sddl(station) + "\n    desktop " + Sddl(desktop));
        return full;
    }
    static readonly List<IntPtr> held = new List<IntPtr>(), stations = new List<IntPtr>();
    static void LetGo() { foreach (var d in held) CloseDesktop(d); foreach (var s in stations) CloseWindowStation(s); held.Clear(); stations.Clear(); }

    static string Start(string token, string desk, string command, bool uiLimits, bool contained, out string output, uint waitMs)
    {
        string file = Path.Combine(@"C:\lab", "out-" + Guid.NewGuid().ToString("N") + ".txt"); output = "";
        var si = new SIEX(); si.si.cb = Marshal.SizeOf(typeof(SIEX)); if (desk != null) si.si.lpDesktop = Marshal.StringToHGlobalUni(desk);
        IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size); IntPtr list = Marshal.AllocHGlobal(size); InitializeProcThreadAttributeList(list, 1, 0, ref size);
        var caps = new CAPS(); caps.sid = boxSid; IntPtr c = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(CAPS))); Marshal.StructureToPtr(caps, c, false);
        if (contained) { if (!UpdateProcThreadAttribute(list, 0, new IntPtr(0x20009), c, new IntPtr(Marshal.SizeOf(typeof(CAPS))), IntPtr.Zero, IntPtr.Zero)) return "attribute " + Err(); si.attrs = list; } else si.si.cb = Marshal.SizeOf(typeof(SI));
        using (var o = new FileStream(file, FileMode.Create, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Inheritable))
        {
            si.si.flags = 0x100; si.si.hout = si.si.herr = o.SafeFileHandle.DangerousGetHandle();
            PI pi; uint flags = 0x08000000 | 0x4 | (contained ? 0x80000u : 0u); bool ok; string how = "";
            if (token == "own") ok = CreateProcessW(null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, @"C:\lab", ref si, out pi);
            else { IntPtr t = Token(token); ok = CreateProcessAsUserW(t, null, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, @"C:\lab", ref si, out pi); }
            if (!ok) return "not started, " + Err();
            if (uiLimits) { IntPtr job = CreateJobObjectW(IntPtr.Zero, null); uint all = 0xFF; if (!SetInformationJobObject(job, 4, ref all, 4)) how += "limits " + Err() + " "; if (!AssignProcessToJobObject(job, pi.p)) how += "job " + Err() + " "; }
            ResumeThread(pi.t);
            if (WaitForSingleObject(pi.p, waitMs) != 0) { TerminateProcess(pi.p, 99); how += "stopped after its time "; }
            uint code; GetExitCodeProcess(pi.p, out code); how += "exit 0x" + code.ToString("x"); CloseHandle(pi.p); CloseHandle(pi.t);
            o.Flush(); output = null; 
            using (var r = new StreamReader(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))) output = r.ReadToEnd();
            return how;
        }
    }

    static void Try(string desk, string token, bool uiLimits, string probe)
    {
        Console.WriteLine("== desktop " + desk + ", token " + token + (uiLimits ? ", limits of the job" : ""));
        try
        {
            string place = Desk(desk), said;
            Console.WriteLine("  cmd: " + Start(token, place, "cmd.exe /d /c exit 7", uiLimits, true, out said, 15000) + " " + said.Trim());
            string how = Start(token, place, probe, uiLimits, true, out said, 60000);
            Console.WriteLine("  probe: " + how);
            int same = 0; string last = null;
            foreach (string raw in said.Split('\n')) { string line = raw.Trim(); if (line == "") continue; string answer = line.Substring(line.IndexOf('=') + 1); if (line.StartsWith("station ") || line.StartsWith("as started")) { if (answer == last) { same++; continue; } if (same > 0) Console.WriteLine("      (" + same + " more like it)"); same = 0; last = answer; } Console.WriteLine("    " + line); }
            if (same > 0) Console.WriteLine("      (" + same + " more like it)");
        }
        catch (Exception e) { Console.WriteLine("  " + e.Message); }
        finally { LetGo(); }
    }

    static int Main(string[] args)
    {
        // args: the probe's command line behind the program, that is colour, title and window number.
        string probe = @"C:\lab\probe.exe " + string.Join(" ", args), said;
        Console.WriteLine("me " + me); Token("list");
        IntPtr station = GetProcessWindowStation(), desktop = GetThreadDesktop(GetCurrentThreadId());
        Console.WriteLine("here " + Name(station) + "\\" + Name(desktop) + "\n  station " + Sddl(station) + "\n  desktop " + Sddl(desktop));
        DeleteAppContainerProfile("waivebot.lab");
        int hr = CreateAppContainerProfile("waivebot.lab", "lab", "lab", IntPtr.Zero, 0, out boxSid);
        if (hr != 0) { Console.WriteLine("profile 0x" + hr.ToString("x")); DeriveAppContainerSidFromAppContainerName("waivebot.lab", out boxSid); }
        box = new SecurityIdentifier(boxSid).Value; Console.WriteLine("box " + box);
        try
        {
            Console.WriteLine("== outside: " + Start("own", null, probe, false, false, out said, 60000)); foreach (string l in said.Split('\n')) if (l.StartsWith("screen") || l.Contains("picture")) Console.WriteLine("    " + l.Trim());
            foreach (string token in new[] { "own", "-", "L", "A", "LA", "LAD", "LADO", "LAEO", "LDO", "ADO" }) foreach (string desk in new[] { "person", "own-open" }) Try(desk, token, false, probe);
            foreach (string desk in new[] { "own-box", "own-narrow", "own-no-create", "own-no-label", "person-station" }) foreach (string token in new[] { "own", "LADO" }) Try(desk, token, false, probe);
            Try("person", "own", true, probe); Try("own-open", "LADO", true, probe);
            foreach (string desk in new[] { "own-open", "own-box", "own-narrow" })
            {
                Console.WriteLine("== programs on " + desk + " with LADO");
                try
                {
                    string place = Desk(desk);
                    foreach (string line in new[] { "powershell.exe -NoProfile -Command \"'hello ' + $PSVersionTable.PSVersion; cmd /c echo inner; whoami /groups | Select-String 'S-1-5-5|S-1-5-32-544'\"", "python.exe -c \"import subprocess,sys; print(sys.version); print(subprocess.run(['cmd','/c','echo','inner'],capture_output=True,text=True))\"", "node.exe -e \"console.log(process.version, require('child_process').execSync('echo inner').toString())\"", "git.exe --version" })
                    {
                        var clock = Stopwatch.StartNew(); string how = Start("LADO", place, line, false, true, out said, 60000);
                        Console.WriteLine("  " + line.Split(' ')[0] + ": " + how + " " + clock.ElapsedMilliseconds + " ms\n    " + said.Trim().Replace("\n", "\n    "));
                    }
                }
                catch (Exception e) { Console.WriteLine("  " + e.Message); }
                finally { LetGo(); }
            }
        }
        finally { DeleteAppContainerProfile("waivebot.lab"); }
        return 0;
    }
}
