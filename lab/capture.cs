// An experiment, not part of the app: the newer ways to a picture of the screen, and what a job's limits change for programs.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Text;
using System.Threading;
using Windows.Graphics;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;

internal static class Capture
{
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
    [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags, IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);
    [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr device);
    [StructLayout(LayoutKind.Sequential)] struct Desc { public uint Width, Height, Mips, Array, Format, Samples, Quality, Usage, Bind, Cpu, Misc; }
    [StructLayout(LayoutKind.Sequential)] struct Mapped { public IntPtr data; public uint row, depth; }
    delegate int Enum(IntPtr self, uint at, out IntPtr found);
    delegate int DescOf(IntPtr self, IntPtr desc);
    delegate int Duplicate(IntPtr self, IntPtr device, out IntPtr duplication);
    delegate int Acquire(IntPtr self, uint ms, IntPtr info, out IntPtr resource);
    delegate int Simple(IntPtr self);
    delegate void GetDescD(IntPtr self, out Desc desc);
    delegate int CreateTex(IntPtr self, ref Desc desc, IntPtr data, out IntPtr texture);
    delegate void Copy(IntPtr self, IntPtr to, IntPtr from);
    delegate int Map(IntPtr self, IntPtr what, uint sub, uint type, uint flags, out Mapped mapped);
    static T Slot<T>(IntPtr o, int slot) { return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(o), slot * IntPtr.Size), typeof(T)); }
    static IntPtr As(IntPtr o, string iid) { Guid g = new Guid(iid); IntPtr r; int hr = Marshal.QueryInterface(o, ref g, out r); if (hr != 0) throw new COMException("QueryInterface", hr); return r; }
    const string Tex = "6f15aaf2-d208-4e89-9ab4-489535d34f9c";

    [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IItemInterop { IntPtr CreateForWindow(IntPtr window, [In] ref Guid iid); IntPtr CreateForMonitor(IntPtr monitor, [In] ref Guid iid); }
    [ComImport, Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAccess { IntPtr GetInterface([In] ref Guid iid); }

    static int colour;
    static string Points(IntPtr device, IntPtr context, IntPtr texture)
    {
        Desc d; Slot<GetDescD>(texture, 10)(texture, out d);
        d.Usage = 3; d.Bind = 0; d.Cpu = 0x20000; d.Misc = 0; d.Mips = 1; d.Array = 1;
        IntPtr staging; int hr = Slot<CreateTex>(device, 5)(device, ref d, IntPtr.Zero, out staging);
        if (hr != 0) return "no, staging 0x" + hr.ToString("x");
        Slot<Copy>(context, 47)(context, staging, texture);
        Mapped m; hr = Slot<Map>(context, 14)(context, staging, 0, 1, 0, out m);
        if (hr != 0) return "no, map 0x" + hr.ToString("x");
        int seen = 0;
        for (int x = 0; x < 200 && x < d.Width; x += 10) for (int y = 0; y < 200 && y < d.Height; y += 10)
        {
            int p = Marshal.ReadInt32(new IntPtr(m.data.ToInt64() + (long)y * m.row + x * 4));
            if ((p & 0xff) == ((colour >> 16) & 0xff) && ((p >> 8) & 0xff) == ((colour >> 8) & 0xff) && ((p >> 16) & 0xff) == (colour & 0xff)) seen++;
        }
        return (seen > 100 ? "seen" : "no, " + seen + " of 400 points") + " (" + d.Width + "x" + d.Height + ")";
    }

    static void Duplication()
    {
        Guid f1 = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); IntPtr factory; int hr = CreateDXGIFactory1(ref f1, out factory);
        if (hr != 0) { Console.WriteLine("duplication=no, factory 0x" + hr.ToString("x")); return; }
        IntPtr adapter, output; int outputs = 0;
        for (uint a = 0; Slot<Enum>(factory, 7)(factory, a, out adapter) == 0; a++)
        {
            for (uint o = 0; (hr = Slot<Enum>(adapter, 7)(adapter, o, out output)) == 0; o++)
            {
                outputs++; string label = "duplication " + a + "." + o + "=";
                IntPtr device, context, dup; int level;
                hr = D3D11CreateDevice(adapter, 0, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
                if (hr != 0) { Console.WriteLine(label + "no, device 0x" + hr.ToString("x")); continue; }
                IntPtr one = As(output, "00cddea8-939b-4b83-a340-a685226666cc");
                hr = Slot<Duplicate>(one, 22)(one, device, out dup);
                if (hr != 0) { Console.WriteLine(label + "no, duplicate 0x" + hr.ToString("x")); continue; }
                string said = "no frame"; IntPtr info = Marshal.AllocHGlobal(256);
                for (int i = 0; i < 10 && !said.StartsWith("seen"); i++)
                {
                    IntPtr resource; hr = Slot<Acquire>(dup, 8)(dup, 500, info, out resource);
                    if (hr != 0) { said = "no, frame 0x" + hr.ToString("x"); continue; }
                    said = Points(device, context, As(resource, Tex)); Slot<Simple>(dup, 14)(dup);
                }
                Console.WriteLine(label + said);
            }
            Console.WriteLine("adapter " + a + ": outputs end with 0x" + hr.ToString("x"));
        }
        if (outputs == 0) Console.WriteLine("duplication=no, no output");
    }

    static void Item(string label, Func<GraphicsCaptureItem> make)
    {
        try
        {
            GraphicsCaptureItem item = make();
            if (item == null) { Console.WriteLine(label + "=no, no item"); return; }
            IntPtr device, context, wrapped; int level;
            int hr = D3D11CreateDevice(IntPtr.Zero, 1, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
            if (hr != 0) hr = D3D11CreateDevice(IntPtr.Zero, 5, IntPtr.Zero, 0x20, IntPtr.Zero, 0, 7, out device, out level, out context);
            if (hr != 0) { Console.WriteLine(label + "=item, device 0x" + hr.ToString("x")); return; }
            hr = CreateDirect3D11DeviceFromDXGIDevice(As(device, "54ec77fa-1377-44e6-8c32-88fd5f44c84c"), out wrapped);
            if (hr != 0) { Console.WriteLine(label + "=item, wrapped device 0x" + hr.ToString("x")); return; }
            var direct = (IDirect3DDevice)Marshal.GetObjectForIUnknown(wrapped);
            using (var pool = Direct3D11CaptureFramePool.CreateFreeThreaded(direct, DirectXPixelFormat.B8G8R8A8UIntNormalized, 2, item.Size))
            using (var session = pool.CreateCaptureSession(item))
            {
                session.StartCapture(); string said = "no frame";
                for (int i = 0; i < 50 && !said.StartsWith("seen"); i++)
                {
                    using (var frame = pool.TryGetNextFrame())
                    {
                        if (frame == null) { Thread.Sleep(100); continue; }
                        Guid tex = new Guid(Tex);
                        said = Points(device, context, ((IAccess)(object)frame.Surface).GetInterface(ref tex));
                    }
                }
                Console.WriteLine(label + "=" + said);
            }
        }
        catch (Exception e) { Console.WriteLine(label + "=no, " + e.GetType().Name + " 0x" + Marshal.GetHRForException(e).ToString("x") + " " + e.Message.Split('\n')[0].Trim()); }
    }

    static void Graphics(long monitor, long window)
    {
        try { Console.WriteLine("graphics capture supported=" + GraphicsCaptureSession.IsSupported()); } catch (Exception e) { Console.WriteLine("graphics capture supported=" + e.GetType().Name + " " + e.Message.Trim()); }
        Guid iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
        Item("graphics capture, the monitor", () => { var i = (IItemInterop)(object)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem)); return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(i.CreateForMonitor(new IntPtr(monitor), ref iid)); });
        Item("graphics capture, the window", () => { var i = (IItemInterop)(object)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem)); return (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(i.CreateForWindow(new IntPtr(window), ref iid)); });
        Item("graphics capture, the display by its number", () => { var id = new DisplayId(); id.Value = (ulong)monitor; return GraphicsCaptureItem.TryCreateFromDisplayId(id); });
    }

    // --- what a job's limits change
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr MonitorFromPoint(long point, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr FindWindow(string kind, string title);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort GlobalAddAtom(string name);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern ushort GlobalFindAtom(string name);
    [DllImport("user32.dll", SetLastError = true)] static extern bool OpenClipboard(IntPtr w);
    [DllImport("user32.dll", SetLastError = true)] static extern bool EmptyClipboard();
    [DllImport("user32.dll", SetLastError = true)] static extern bool CloseClipboard();
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetClipboardData(uint f, IntPtr h);
    [DllImport("user32.dll", SetLastError = true)] static extern IntPtr GetClipboardData(uint f);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr sa, string n);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr j, IntPtr p);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr j, int c, ref uint v, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateWindowExW(uint ex, string kind, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    static string Err() { return "error " + Marshal.GetLastWin32Error(); }

    static void Put(string word)
    {
        Console.WriteLine("atom put=" + (GlobalAddAtom(word) != 0 ? "yes" : "no, " + Err()));
        if (!OpenClipboard(IntPtr.Zero)) Console.WriteLine("clipboard put=no, open " + Err());
        else { EmptyClipboard(); Console.WriteLine("clipboard put=" + (SetClipboardData(13, Marshal.StringToHGlobalUni(word)) != IntPtr.Zero ? "yes" : "no, " + Err())); CloseClipboard(); }
    }
    static void Get(string word)
    {
        Console.WriteLine("atom of the other=" + (GlobalFindAtom(word) != 0 ? "seen" : "no, " + Err()));
        if (!OpenClipboard(IntPtr.Zero)) { Console.WriteLine("clipboard of the other=no, open " + Err()); return; }
        IntPtr h = GetClipboardData(13); Console.WriteLine("clipboard of the other=" + (h == IntPtr.Zero ? "no, " + Err() : Marshal.PtrToStringUni(h) == word ? "seen" : "something else")); CloseClipboard();
    }
    static void Job()
    {
        foreach (uint limits in new uint[] { 0, 0xFE })
        {
            var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(typeof(Capture).Assembly.Location, "sit 3") { UseShellExecute = false, CreateNoWindow = true });
            IntPtr job = CreateJobObjectW(IntPtr.Zero, null); uint l = limits; string said = "";
            if (limits != 0 && !SetInformationJobObject(job, 4, ref l, 4)) said = "limits " + Err() + ", ";
            Console.WriteLine("a job of its own" + (limits != 0 ? " with limits" : "") + "=" + said + (AssignProcessToJobObject(job, p.Handle) ? "yes" : "no, " + Err())); p.WaitForExit();
        }
    }
    static void Many(int count, bool window)
    {
        var all = new List<System.Diagnostics.Process>(); string stopped = "";
        for (int i = 0; i < count; i++)
        {
            try { all.Add(System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(typeof(Capture).Assembly.Location, "sit 45") { UseShellExecute = false, CreateNoWindow = window })); }
            catch (Exception e) { stopped = ", stopped at " + i + ": " + e.Message; break; }
        }
        Thread.Sleep(4000); int alive = 0; var codes = new Dictionary<int, int>();
        foreach (var p in all) { if (!p.HasExited) { alive++; try { p.Kill(); } catch (Exception) { } } else { int n; codes.TryGetValue(p.ExitCode, out n); codes[p.ExitCode] = n + 1; } }
        var text = new StringBuilder(); foreach (var c in codes) text.Append(", " + c.Value + " ended with 0x" + c.Key.ToString("x"));
        Console.WriteLine("many " + count + (window ? " (a console each)" : " (one console)") + "=" + alive + " run at once" + text + stopped);
    }

    [MTAThread]
    static int Main(string[] args)
    {
        if (args[0] == "see")
        {
            colour = int.Parse(args[1]);
            long monitor = args.Length > 3 ? long.Parse(args[3]) : MonitorFromPoint(0, 1).ToInt64(), window = args.Length > 4 ? long.Parse(args[4]) : FindWindow(null, args[2]).ToInt64();
            Console.WriteLine("monitor=" + monitor); Console.WriteLine("window=" + window); Console.WriteLine("monitor here=" + MonitorFromPoint(0, 1).ToInt64());
            try { Duplication(); } catch (Exception e) { Console.WriteLine("duplication=no, " + e.GetType().Name + " " + e.Message); }
            Graphics(monitor, window);
        }
        if (args[0] == "put") { Put(args[1]); Thread.Sleep(int.Parse(args[2]) * 1000); }
        if (args[0] == "get") Get(args[1]);
        if (args[0] == "job") Job();
        if (args[0] == "many") Many(int.Parse(args[1]), args[2] == "each");
        if (args[0] == "sit") { if (CreateWindowExW(0, "STATIC", "sit", 0, 0, 0, 1, 1, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero) == IntPtr.Zero) return 1000 + Marshal.GetLastWin32Error(); Thread.Sleep(int.Parse(args[1]) * 1000); }
        Console.WriteLine("done=yes");
        return 0;
    }
}
