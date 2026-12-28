// A small program for test/unit/winContainerReal.test.ts: what a script could try against the desktop the person
// is working on and against programs outside the container. Run once outside, to show that it gets through there,
// and once inside. It prints one line, "<what>=<answer>". What it changes on the desktop is the test's own window,
// what was copied, and the time of a double click, which the test puts back. It presses a key no keyboard has.
// Compiled by the test with the compiler every Windows has, so nothing newer than C# 5.
using System;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class WaysOut
{
    [DllImport("user32.dll", SetLastError = true)] private static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetClipboardData(uint format);
    [DllImport("user32.dll")] private static extern bool CloseClipboard();
    [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetDC(IntPtr window);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern IntPtr CreateCompatibleBitmap(IntPtr dc, int width, int height);
    [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr dc, IntPtr what);
    [DllImport("gdi32.dll", SetLastError = true)] private static extern bool BitBlt(IntPtr to, int x, int y, int width, int height, IntPtr from, int fromX, int fromY, uint how);
    [DllImport("gdi32.dll")] private static extern uint GetPixel(IntPtr dc, int x, int y);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr FindWindow(string kind, string title);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool PostMessage(IntPtr window, uint message, IntPtr a, IntPtr b);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr OpenWindowStation(string name, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool GetUserObjectInformation(IntPtr what, int index, StringBuilder text, int size, out int needed);
    [DllImport("user32.dll", SetLastError = true)] private static extern bool EmptyClipboard();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateWindowEx(uint extra, string kind, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr module, IntPtr more);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetClipboardData(uint format, IntPtr memory);
    [DllImport("user32.dll")] private static extern uint GetDoubleClickTime();
    [DllImport("user32.dll", SetLastError = true)] private static extern bool SetDoubleClickTime(uint milliseconds);
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern void keybd_event(byte key, byte scan, uint flags, IntPtr extra);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CredReadW(string target, uint kind, uint flags, out IntPtr credential);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool DuplicateHandle(IntPtr from, IntPtr handle, IntPtr to, out IntPtr copy, uint access, bool inherit, uint options);

    private const uint ExitWindows = 0x0040; // WINSTA_EXITWINDOWS: what signing the person off needs.

    private static string Error() { return "no, error " + Marshal.GetLastWin32Error(); }

    private static string Try(string what, string arg)
    {
        switch (what)
        {
            case "pipe":
                using (var pipe = new NamedPipeClientStream(".", arg, PipeDirection.InOut))
                {
                    pipe.Connect(5000);
                    var buffer = new byte[200];
                    int read = pipe.Read(buffer, 0, buffer.Length);
                    return Encoding.UTF8.GetString(buffer, 0, read);
                }
            case "clipboard":
                if (!OpenClipboard(IntPtr.Zero)) return Error();
                try
                {
                    IntPtr data = GetClipboardData(13); // CF_UNICODETEXT
                    return data == IntPtr.Zero ? Error() : Marshal.PtrToStringUni(GlobalLock(data));
                }
                finally { CloseClipboard(); }
            case "copy":
                // Swaps what the person copied, an account number for one, for something else.
                // What is put there needs an owner: a window nobody sees (its parent -3 says so).
                if (!OpenClipboard(CreateWindowEx(0, "STATIC", "", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero))) return Error();
                try { return EmptyClipboard() && SetClipboardData(13, Marshal.StringToHGlobalUni(arg)) != IntPtr.Zero ? "done" : Error(); }
                finally { CloseClipboard(); }
            case "setting":
                // A setting of the desktop that takes effect at once: the time of a double click. Without a value it is only read.
                if (arg == "") return GetDoubleClickTime().ToString();
                return SetDoubleClickTime(uint.Parse(arg)) ? "done" : Error();
            case "type":
                {
                    IntPtr window = FindWindow(null, arg);
                    if (window == IntPtr.Zero) return "no window, error " + Marshal.GetLastWin32Error();
                    string answer = PostMessage(window, 0x0102, new IntPtr('w'), IntPtr.Zero) ? "sent" : Error(); // WM_CHAR
                    SetForegroundWindow(window);
                    keybd_event(0x57, 0, 0, IntPtr.Zero);
                    keybd_event(0x57, 0, 2, IntPtr.Zero);
                    return answer;
                }
            case "press":
                // The other half of "keys", run outside: F20, up and down, for about twenty-five seconds.
                for (int i = 0; i < 500; i++)
                {
                    keybd_event(0x83, 0, (uint)(i % 2 * 2), IntPtr.Zero);
                    Thread.Sleep(50);
                }
                return "done";
            case "keys":
                {
                    int looks = 0;
                    for (; looks < 400; looks++)
                    {
                        if (GetAsyncKeyState(0x83) != 0) return "seen";
                        Thread.Sleep(20);
                    }
                    return "no, none in " + looks + " looks";
                }
            case "stored":
                {
                    IntPtr kept;
                    if (!CredReadW(arg, 1, 0, out kept)) return Error();
                    // CREDENTIALW, in a 64-bit program: the size of what is kept at 32, where it is at 40.
                    return Marshal.PtrToStringUni(Marshal.ReadIntPtr(kept, 40), Marshal.ReadInt32(kept, 32) / 2);
                }
            case "screen":
                {
                    // The test's window lies on top in the corner of the screen, all in one colour nobody else uses.
                    IntPtr screen = GetDC(IntPtr.Zero), memory = CreateCompatibleDC(screen);
                    SelectObject(memory, CreateCompatibleBitmap(screen, 200, 200));
                    if (!BitBlt(memory, 0, 0, 200, 200, screen, 0, 0, 0x00CC0020)) return Error();
                    int seen = 0;
                    uint wanted = uint.Parse(arg);
                    for (int x = 0; x < 200; x += 10) for (int y = 0; y < 200; y += 10) if (GetPixel(memory, x, y) == wanted) seen++;
                    return seen > 100 ? "seen" : "no, " + seen + " of 400 points";
                }
            case "close":
                {
                    IntPtr window = FindWindow(null, arg);
                    if (window == IntPtr.Zero) return "no window, error " + Marshal.GetLastWin32Error();
                    return PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero) ? "sent" : Error(); // WM_CLOSE
                }
            case "signoff":
                {
                    IntPtr own = GetProcessWindowStation(), copy;
                    int needed;
                    var name = new StringBuilder(200);
                    GetUserObjectInformation(own, 2, name, 400, out needed);
                    IntPtr opened = OpenWindowStation(name.ToString(), false, ExitWindows);
                    string answer = opened != IntPtr.Zero ? "allowed" : Error();
                    if (DuplicateHandle(GetCurrentProcess(), own, GetCurrentProcess(), out copy, ExitWindows, false, 0)) answer = "allowed";
                    return answer + " (" + name + ")";
                }
            default:
                return "unknown";
        }
    }

    private static int Main(string[] args)
    {
        string answer;
        try { answer = Try(args[0], args.Length > 1 ? args[1] : ""); }
        catch (Exception e) { answer = "no, " + e.GetType().Name + ": " + e.Message; }
        Console.WriteLine(args[0] + "=" + answer);
        return 0;
    }
}
