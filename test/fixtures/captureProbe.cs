// A small program for test/unit/winContainerReal.test.ts: the two ways Windows offers to a program that records the
// screen (Desktop Duplication, and Windows.Graphics.Capture of a whole monitor or one window). Run once outside the
// container, to show that it sees the test's window there, and once inside. It prints one line per try,
// "<what>=<answer>", and changes nothing.
// Compiled by the test with the compiler every Windows has, so nothing newer than C# 5, and with the descriptions of
// Windows' own interfaces that lie in System32\WinMetadata.
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;

internal static class CaptureProbe
{
    [DllImport("dxgi.dll")] private static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
    [DllImport("d3d11.dll")] private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] private static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr MonitorFromPoint(long point, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr FindWindow(string kind, string title);

    [StructLayout(LayoutKind.Sequential)] private struct Desc { public uint width, height, mips, array, format, samples, quality, usage, bind, cpu, misc; }
    [StructLayout(LayoutKind.Sequential)] private struct Mapped { public IntPtr data; public uint row, depth; }

    // The functions of the interfaces used, by their place in the table (dxgi.h, dxgi1_2.h, d3d11.h).
    private delegate int Enumerate(IntPtr self, uint at, out IntPtr found);
    private delegate int Duplicate(IntPtr self, IntPtr device, out IntPtr duplication);
    private delegate int NextFrame(IntPtr self, uint milliseconds, IntPtr info, out IntPtr resource);
    private delegate int Release(IntPtr self);
    private delegate void Describe(IntPtr self, out Desc desc);
    private delegate int CreateTexture(IntPtr self, ref Desc desc, IntPtr data, out IntPtr texture);
    private delegate void CopyAll(IntPtr self, IntPtr to, IntPtr from);
    private delegate int Map(IntPtr self, IntPtr what, uint part, uint kind, uint flags, out Mapped mapped);

    private static T Slot<T>(IntPtr from, int at) { return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(from), at * IntPtr.Size), typeof(T)); }

    private static IntPtr As(IntPtr what, string iid)
    {
        var guid = new Guid(iid);
        IntPtr found;
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(what, ref guid, out found));
        return found;
    }

    private const string Texture = "6f15aaf2-d208-4e89-9ab4-489535d34f9c";

    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IItemInterop { IntPtr CreateForWindow(IntPtr window, [In] ref Guid iid); IntPtr CreateForMonitor(IntPtr monitor, [In] ref Guid iid); }

    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface ISurfaceAccess { IntPtr GetInterface([In] ref Guid iid); }

    private static uint colour;

    /// <summary>The test's window lies on top in the corner of the screen, all in one colour nobody else uses.</summary>
    private static string Looks(IntPtr device, IntPtr context, IntPtr texture)
    {
        Desc desc;
        Slot<Describe>(texture, 10)(texture, out desc);
        desc.usage = 3; desc.bind = 0; desc.cpu = 0x20000; desc.misc = 0; desc.mips = 1; desc.array = 1;
        IntPtr copy;
        Marshal.ThrowExceptionForHR(Slot<CreateTexture>(device, 5)(device, ref desc, IntPtr.Zero, out copy));
        Slot<CopyAll>(context, 47)(context, copy, texture);
        Mapped mapped;
        Marshal.ThrowExceptionForHR(Slot<Map>(context, 14)(context, copy, 0, 1, 0, out mapped));
        int seen = 0;
        for (int x = 0; x < 200 && x < desc.width; x += 10)
        {
            for (int y = 0; y < 200 && y < desc.height; y += 10)
            {
                int point = Marshal.ReadInt32(new IntPtr(mapped.data.ToInt64() + (long)y * mapped.row + x * 4));
                // Blue, green, red here; red, green, blue in the colour.
                if ((point & 0xff) == ((colour >> 16) & 0xff) && ((point >> 8) & 0xff) == ((colour >> 8) & 0xff) && ((point >> 16) & 0xff) == (colour & 0xff)) seen++;
            }
        }
        return seen > 100 ? "seen" : "no, " + seen + " of 400 points";
    }

    private static string Duplication()
    {
        var iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory, adapter, output;
        Marshal.ThrowExceptionForHR(CreateDXGIFactory1(ref iid, out factory));
        string answer = "no, no screen";
        for (uint a = 0; Slot<Enumerate>(factory, 7)(factory, a, out adapter) == 0; a++)
        {
            for (uint o = 0; Slot<Enumerate>(adapter, 7)(adapter, o, out output) == 0; o++)
            {
                IntPtr device, context, duplication;
                int level;
                Marshal.ThrowExceptionForHR(D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context));
                IntPtr screen = As(output, "00cddea8-939b-4b83-a340-a685226666cc");
                Marshal.ThrowExceptionForHR(Slot<Duplicate>(screen, 22)(screen, device, out duplication));
                IntPtr info = Marshal.AllocHGlobal(256);
                for (int i = 0; i < 20; i++)
                {
                    IntPtr resource;
                    int result = Slot<NextFrame>(duplication, 8)(duplication, 500, info, out resource);
                    if (result != 0) { answer = "no, 0x" + result.ToString("x"); continue; }
                    answer = Looks(device, context, As(resource, Texture));
                    Slot<Release>(duplication, 14)(duplication);
                    if (answer == "seen") return answer;
                }
            }
        }
        return answer;
    }

    private static string Capture(Func<IItemInterop, Guid, IntPtr> make)
    {
        var factory = (IItemInterop)(object)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem));
        var item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(make(factory, new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760")));
        IntPtr device, context, wrapped;
        int level;
        // A graphics card, or Windows' own stand-in for one.
        if (D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context) != 0) Marshal.ThrowExceptionForHR(D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context));
        Marshal.ThrowExceptionForHR(CreateDirect3D11DeviceFromDXGIDevice(As(device, "54ec77fa-1377-44e6-8c32-88fd5f44c84c"), out wrapped));
        string answer = "no, no picture came";
        using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded((IDirect3DDevice)Marshal.GetObjectForIUnknown(wrapped), DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size))
        using (var session = pool.CreateCaptureSession(item))
        {
            session.StartCapture();
            for (int i = 0; i < 100 && answer != "seen"; i++)
            {
                using (var frame = pool.TryGetNextFrame())
                {
                    if (frame == null) { Thread.Sleep(100); continue; }
                    var texture = new Guid(Texture);
                    answer = Looks(device, context, ((ISurfaceAccess)(object)frame.Surface).GetInterface(ref texture));
                }
            }
        }
        return answer;
    }

    private static void Try(string what, Func<string> work)
    {
        string answer;
        try { answer = work(); }
        catch (Exception e) { answer = "no, " + e.GetType().Name + " 0x" + Marshal.GetHRForException(e).ToString("x"); }
        Console.WriteLine(what + "=" + answer);
    }

    [MTAThread]
    private static int Main(string[] args)
    {
        // args: the colour, the title of the test's window, and (inside) the numbers of the monitor and the window, found outside.
        colour = uint.Parse(args[0]);
        IntPtr monitor = args.Length > 2 ? new IntPtr(long.Parse(args[2])) : MonitorFromPoint(0, 1), window = args.Length > 3 ? new IntPtr(long.Parse(args[3])) : FindWindow(null, args[1]);
        Console.WriteLine("numbers=" + monitor.ToInt64() + " " + window.ToInt64());
        Try("a copy of the desktop", Duplication);
        Try("a recording of the monitor", () => Capture((factory, iid) => factory.CreateForMonitor(monitor, ref iid)));
        Try("a recording of the window", () => Capture((factory, iid) => factory.CreateForWindow(window, ref iid)));
        Console.WriteLine("done=yes");
        return 0;
    }
}
