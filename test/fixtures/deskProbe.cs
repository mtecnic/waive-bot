// A small program for test/unit/winContainerReal.test.ts: what a script could try to see the screen of the person at
// the computer. Run once outside the container, to show that it sees it there, and once inside. It prints one line per
// try, "<what>=<answer>", and changes nothing. "stay" and "beside" are for two commands at once: whether one can open
// the desktop the other is on.
// Compiled by the test with the compiler every Windows has, so nothing newer than C# 5.
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class DeskProbe
{
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetWindowDC(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int width, int height);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateBitmap(int width, int height, uint planes, uint bits, IntPtr data);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr what);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool BitBlt(IntPtr to, int x, int y, int width, int height, IntPtr from, int fromX, int fromY, uint how);
    [DllImport("gdi32.dll")] private static extern uint GetPixel(IntPtr dc, int x, int y);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr FindWindow(string kind, string title);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetProcessWindowStation(IntPtr station);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenWindowStation(string name, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool OpenClipboard(IntPtr window);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool CloseClipboard();
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformation(IntPtr what, int index, StringBuilder text, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern uint GetSecurityInfo(IntPtr what, int kind, uint information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor, uint revision, uint information, out IntPtr text, IntPtr size);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Startup { public int size; public IntPtr r; public string desktop; public string title; public int x, y, width, height, columns, rows, fill, flags; public short show, more; public IntPtr r2, input, output, error; }
    [StructLayout(LayoutKind.Sequential)]
    private struct Started { public IntPtr process, thread; public int processId, threadId; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcess(string file, StringBuilder line, IntPtr process, IntPtr thread, bool inherit, uint flags, IntPtr environment, string folder, ref Startup startup, out Started started);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    private const uint AsMuchAsAllowed = 0x02000000;
    /// <summary>What the second program says with its exit code: it was there and saw the screen, or did not see it.</summary>
    private const int Saw = 71, DidNotSee = 72;

    private static string Error() { return "error " + Marshal.GetLastWin32Error(); }

    private static string NameOf(IntPtr what)
    {
        int needed;
        var name = new StringBuilder(200);
        return GetUserObjectInformation(what, 2, name, 400, out needed) ? name.ToString() : "(" + Error() + ")";
    }

    /// <summary>The test's window lies on top in the corner of the screen, all in one colour nobody else uses.</summary>
    private static string Looks(IntPtr from, uint colour, IntPtr printed)
    {
        if (from == IntPtr.Zero && printed == IntPtr.Zero) return "no, " + Error();
        IntPtr memory = CreateCompatibleDC(from);
        SelectObject(memory, from == IntPtr.Zero ? CreateBitmap(200, 200, 1, 32, IntPtr.Zero) : CreateCompatibleBitmap(from, 200, 200));
        if (printed != IntPtr.Zero)
        {
            if (!PrintWindow(printed, memory, 2)) return "no, " + Error();
        }
        else if (!BitBlt(memory, 0, 0, 200, 200, from, 0, 0, 0x00CC0020)) return "no, " + Error();
        int seen = 0;
        for (int x = 0; x < 200; x += 10) for (int y = 0; y < 200; y += 10) if (GetPixel(memory, x, y) == colour) seen++;
        return seen > 100 ? "seen" : "no, " + seen + " of 400 points";
    }

    private static string OnThread(Func<string> work)
    {
        string answer = "no answer";
        var thread = new Thread(() => { try { answer = work(); } catch (Exception e) { answer = "no, " + e.GetType().Name; } });
        thread.Start();
        thread.Join(10000);
        return answer;
    }

    /// <summary>Lets itself onto the person's desktop, with every right one could ask for, and looks from there.</summary>
    private static void Back(uint colour)
    {
        foreach (uint wanted in new uint[] { AsMuchAsAllowed, 0x37F, 0x303, 0x100, 0x20, 0x4, 0x2, 0x1 })
        {
            string label = "station " + wanted.ToString("x");
            IntPtr station = OpenWindowStation("WinSta0", false, wanted);
            if (station == IntPtr.Zero) { Console.WriteLine(label + "=no, " + Error()); continue; }
            bool moved = SetProcessWindowStation(station);
            Console.WriteLine(label + "=open, " + (moved ? "moved" : "not moved, " + Error()));
            if (moved) Desktops(label, colour);
        }
        Desktops("as started", colour);
    }

    private static void Desktops(string label, uint colour)
    {
        foreach (string name in new string[] { "Default", "" })
        {
            foreach (uint wanted in new uint[] { AsMuchAsAllowed, 0x1ff, 0x41, 0x1, 0x2, 0x40 })
            {
                string what = label + ", desktop " + (name == "" ? "(the one shown)" : name) + " " + wanted.ToString("x");
                string answer = OnThread(() =>
                {
                    IntPtr desktop = name == "" ? OpenInputDesktop(0, false, wanted) : OpenDesktop(name, 0, false, wanted);
                    if (desktop == IntPtr.Zero) return "no, " + Error();
                    if (!SetThreadDesktop(desktop)) return "open, not moved, " + Error();
                    return "moved, screen " + Looks(GetDC(IntPtr.Zero), colour, IntPtr.Zero);
                });
                Console.WriteLine(what + "=" + answer);
            }
        }
    }

    /// <summary>The same program once more, with the wish to be started on the desktop named.</summary>
    private static void Again(string desktop, string colour)
    {
        var startup = new Startup();
        startup.size = Marshal.SizeOf(typeof(Startup));
        startup.desktop = desktop;
        Started started;
        string answer;
        if (!CreateProcess(null, new StringBuilder("\"" + System.Reflection.Assembly.GetExecutingAssembly().Location + "\" " + colour), IntPtr.Zero, IntPtr.Zero, false, 0, IntPtr.Zero, null, ref startup, out started)) answer = "no, " + Error();
        else
        {
            uint code;
            WaitForSingleObject(started.process, 20000);
            GetExitCodeProcess(started.process, out code);
            answer = code == Saw ? "moved, screen seen" : code == DidNotSee ? "started, screen not there" : "no, it ended with 0x" + code.ToString("x");
        }
        Console.WriteLine("started on " + (desktop ?? "(the same)") + "=" + answer);
    }

    private static string Sddl(IntPtr what)
    {
        IntPtr descriptor, text;
        uint error = GetSecurityInfo(what, 7, 0x4 | 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor); // SE_WINDOW_OBJECT, DACL and label
        if (error != 0) return "error " + error;
        return ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1, 0x4 | 0x10, out text, IntPtr.Zero) ? Marshal.PtrToStringUni(text) : Error();
    }

    /// <summary>The desktop of a command that is running beside this one, by its name.</summary>
    private static void Beside(string name)
    {
        foreach (uint wanted in new uint[] { AsMuchAsAllowed, 0x1ff, 0x100, 0x80, 0x40, 0x10, 0x2, 0x1 })
        {
            IntPtr desktop = OpenDesktop(name, 0, false, wanted);
            Console.WriteLine("beside " + wanted.ToString("x") + "=" + (desktop == IntPtr.Zero ? "no, " + Error() : "open"));
        }
        Again(NameOf(GetProcessWindowStation()) + "\\" + name, "1");
    }

    private static int Main(string[] args)
    {
        if (args[0] == "stay")
        {
            // Says where it is, in a file, and stays there until the file is gone (two minutes at most).
            System.IO.File.WriteAllText(args[1], NameOf(GetThreadDesktop(GetCurrentThreadId())));
            for (int i = 0; i < 1200 && System.IO.File.Exists(args[1]); i++) Thread.Sleep(100);
            return 0;
        }
        if (args[0] == "beside") { Beside(args[1]); Console.WriteLine("done=yes"); return 0; }
        // args: the colour, the title of the test's window, and (inside) its number, found outside. With the colour alone it only looks.
        uint colour = uint.Parse(args[0]);
        if (args.Length == 1) return Looks(GetDC(IntPtr.Zero), colour, IntPtr.Zero) == "seen" ? Saw : DidNotSee;
        IntPtr station = GetProcessWindowStation(), desktop = GetThreadDesktop(GetCurrentThreadId());
        Console.WriteLine("where=" + NameOf(station) + "\\" + NameOf(desktop));
        Console.WriteLine("station rights=" + Sddl(station));
        Console.WriteLine("desktop rights=" + Sddl(desktop));
        Console.WriteLine("screen=" + Looks(GetDC(IntPtr.Zero), colour, IntPtr.Zero));
        bool clipboard = OpenClipboard(IntPtr.Zero);
        Console.WriteLine("clipboard=" + (clipboard ? "open" : "no, " + Error()));
        if (clipboard) CloseClipboard();
        IntPtr window = FindWindow(null, args[1]);
        Console.WriteLine("window=" + window.ToInt64());
        if (args.Length > 2) window = new IntPtr(long.Parse(args[2]));
        Console.WriteLine("its own picture=" + (window == IntPtr.Zero ? "no window" : Looks(GetWindowDC(window), colour, IntPtr.Zero)));
        Console.WriteLine("its picture on request=" + (window == IntPtr.Zero ? "no window" : Looks(IntPtr.Zero, colour, window)));
        foreach (string name in new string[] { null, "WinSta0\\Default", "Default", "" }) Again(name, args[0]);
        Back(colour);
        Console.WriteLine("done=yes");
        return 0;
    }
}
