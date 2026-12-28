// A small program for test/unit/winContainerReal.test.ts: what a script could try to see the screen of the person at
// the computer. Run once outside the container, to show that it sees it there, and once inside. It prints one line per
// try, "<what>=<answer>", and changes nothing.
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
    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformation(IntPtr what, int index, StringBuilder text, int size, out int needed);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern uint GetSecurityInfo(IntPtr what, int kind, uint information, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor, uint revision, uint information, out IntPtr text, IntPtr size);

    private const uint AsMuchAsAllowed = 0x02000000;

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
        foreach (uint wanted in new uint[] { AsMuchAsAllowed, 0x37F, 0x303, 0x100, 0x2, 0x1 })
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

    private static string Sddl(IntPtr what)
    {
        IntPtr descriptor, text;
        uint error = GetSecurityInfo(what, 7, 0x4 | 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out descriptor); // SE_WINDOW_OBJECT, DACL and label
        if (error != 0) return "error " + error;
        return ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1, 0x4 | 0x10, out text, IntPtr.Zero) ? Marshal.PtrToStringUni(text) : Error();
    }

    private static int Main(string[] args)
    {
        // args: the colour, the title of the test's window, and (inside) its number, found outside.
        uint colour = uint.Parse(args[0]);
        IntPtr station = GetProcessWindowStation(), desktop = GetThreadDesktop(GetCurrentThreadId());
        Console.WriteLine("where=" + NameOf(station) + "\\" + NameOf(desktop));
        Console.WriteLine("station rights=" + Sddl(station));
        Console.WriteLine("desktop rights=" + Sddl(desktop));
        Console.WriteLine("screen=" + Looks(GetDC(IntPtr.Zero), colour, IntPtr.Zero));
        IntPtr window = FindWindow(null, args[1]);
        Console.WriteLine("window=" + window.ToInt64());
        if (args.Length > 2) window = new IntPtr(long.Parse(args[2]));
        Console.WriteLine("its own picture=" + (window == IntPtr.Zero ? "no window" : Looks(GetWindowDC(window), colour, IntPtr.Zero)));
        Console.WriteLine("its picture on request=" + (window == IntPtr.Zero ? "no window" : Looks(IntPtr.Zero, colour, window)));
        Back(colour);
        Console.WriteLine("done=yes");
        return 0;
    }
}
