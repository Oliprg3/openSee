// openSee Desktop Helper — a tiny, fast .NET Framework helper that gives openSee eyes and hands.
// Speaks newline-delimited JSON on stdin/stdout. C# 5 compatible (compiled by the csc.exe that ships with Windows).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;
using Microsoft.Win32;
using System.Reflection;

namespace OpenSee
{
    [StructLayout(LayoutKind.Sequential)] internal struct POINT { public int X; public int Y; }
    [StructLayout(LayoutKind.Sequential)] internal struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [StructLayout(LayoutKind.Sequential)] internal struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
    internal delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    internal delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    internal struct MSG
    {
        public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; public uint lPrivate;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct INPUT
    {
        public uint type;
        public InputUnion u;
    }

    [StructLayout(LayoutKind.Explicit)]
    internal struct InputUnion
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct MOUSEINPUT
    {
        public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct KEYBDINPUT
    {
        public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }

    internal static class Native
    {
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        [DllImport("user32.dll")] public static extern IntPtr CreateCursor(IntPtr hInst, int xHot, int yHot, int w, int h, byte[] andPlane, byte[] xorPlane);
        [DllImport("user32.dll")] public static extern bool SetSystemCursor(IntPtr hcur, uint id);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool SystemParametersInfo(uint action, uint param, IntPtr pvParam, uint winIni);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
        [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out RECT rect);
        [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT pt);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder sb, int max);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out int value, int size);
        [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] public static extern int DwmGetWindowAttributeRect(IntPtr hwnd, int attr, out RECT rect, int size);
        [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint threadId);
        [DllImport("user32.dll")] public static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr GetModuleHandle(string name);
        [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint period);
        [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint period);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
        [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, uint rop);

        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_UNICODE = 0x0004;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
    }

    // Shell app activation (used by the Start menu) — launches Store/UWP apps reliably and foreground-friendly.
    [ComImport, Guid("2e941141-7f97-4756-ba1d-9decde894a3d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IApplicationActivationManager
    {
        [PreserveSig]
        int ActivateApplication(
            [In, MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
            [In, MarshalAs(UnmanagedType.LPWStr)] string arguments,
            [In] int options,
            [Out] out uint processId);
    }

    [ComImport, Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C")]
    internal class ApplicationActivationManager
    {
    }

    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue, RecursionLimit = 100 };
        private static IntPtr remembered = IntPtr.Zero;
        private static HashSet<int> ignorePids = new HashSet<int>();
        private static int lastShotOriginX;
        private static int lastShotOriginY;
        private static double lastShotScale = 1.0;
        private static StreamWriter outWriter;
        private static readonly object writeLock = new object();
        private static IntPtr hookHandle = IntPtr.Zero;
        private static HookProc hookProcRef;
        private static readonly Random Rng = new Random();
        private static int lastEscTick = 0;
        private static readonly int myPid = Process.GetCurrentProcess().Id;
        private static ImageCodecInfo jpegCodec;

        // Background screen-change monitor (watchStart / watchStop / watchState): a tiny thread samples
        // a downscaled thumbnail of the desktop with StretchBlt and emits "screenChange" events, so the
        // agent can wait for the screen to settle without taking or uploading repeated screenshots.
        private static readonly object watchLock = new object();
        private static volatile bool watchRunning = false;
        private static int watchGen = 0;
        private static int watchCols = 80;
        private static int watchRows = 45;
        private static int watchIntervalMs = 150;
        private static int watchThreshold = 1;
        private static int watchVersion = 0;
        private static long watchLastChangeMs = 0;
        private static int watchScore = 0;
        private static int watchSamples = 0;
        private static long watchLastEmitMs = 0;
        private static int watchChangedPx = 0;
        private static int watchTotalPx = 0;

        // Shared geometry for a screenshot (and the UIA tree captured against the same image).
        private class ShotGeom
        {
            public int OriginX;
            public int OriginY;
            public double Scale = 1.0;
            public Rectangle Region;
            public int ImgW;
            public int ImgH;
            public int ScreenW;
            public int ScreenH;
        }

        private class UiaBox
        {
            public Dictionary<string, object> Result;
            public string Error;
        }

        private class ElementFacts
        {
            public System.Windows.Rect Rect;
            public string Role;
            public string FullName;
            public bool Focusable;
            public bool Focused;
            public bool Enabled = true;
            public string Value;
            public bool HasToggle;
            public ToggleState Toggle;
            public bool HasSelection;
            public bool Selected;
            public bool HasRange;
            public double RangeValue;
        }

        private static void WriteEvent(string name, Dictionary<string, object> data)
        {
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["event"] = name;
            if (data != null) foreach (KeyValuePair<string, object> kv in data) ev[kv.Key] = kv.Value;
            lock (writeLock) { try { outWriter.WriteLine(Json.Serialize(ev)); } catch { } }
        }

        private static IntPtr EscHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    int msg = wParam.ToInt32();
                    if (msg == 0x0100 || msg == 0x0104)
                    {
                        int vk = Marshal.ReadInt32(lParam);
                        if (vk == 0x1B)
                        {
                            int now = Environment.TickCount;
                            if (lastEscTick != 0 && unchecked(now - lastEscTick) >= 0 && unchecked(now - lastEscTick) < 650)
                            {
                                lastEscTick = 0;
                                WriteEvent("doubleEscape", new Dictionary<string, object> { { "at", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() } });
                            }
                            else lastEscTick = now;
                        }
                        else
                        {
                            lastEscTick = 0;
                        }
                    }
                }
            }
            catch { }
            return Native.CallNextHookEx(hookHandle, nCode, wParam, lParam);
        }

        private static void EscHookThread()
        {
            try
            {
                hookProcRef = new HookProc(EscHookCallback);
                IntPtr mod = Native.GetModuleHandle(null);
                hookHandle = Native.SetWindowsHookEx(13, hookProcRef, mod, 0);
                if (hookHandle == IntPtr.Zero) { WriteEvent("hookFailed", new Dictionary<string, object> { { "err", Marshal.GetLastWin32Error() } }); return; }
                WriteEvent("hookReady", null);
                MSG msg;
                while (Native.GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { }
            }
            catch { }
        }

        [STAThread]
        private static int Main()
        {
            try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); }
            catch { try { Native.SetProcessDPIAware(); } catch { } }
            try { Native.timeBeginPeriod(1); } catch { }
            // Recover the user's cursors if a previous helper exited while the agent pointer was active.
            try { Native.SystemParametersInfo(SPI_SETCURSORS, 0, IntPtr.Zero, 0); } catch { }
            AppDomain.CurrentDomain.ProcessExit += delegate { try { RestoreSystemCursor(); } catch { } };
            ignorePids.Add(myPid);
            try { Thread hookThread = new Thread(EscHookThread); hookThread.IsBackground = true; hookThread.Start(); } catch { }
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = new UTF8Encoding(false);
            outWriter = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            outWriter.AutoFlush = true;
            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (line.Trim().Length == 0) continue;
                object id = null;
                Dictionary<string, object> response = new Dictionary<string, object>();
                try
                {
                    Dictionary<string, object> req = Json.Deserialize<Dictionary<string, object>>(line);
                    id = req.ContainsKey("id") ? req["id"] : null;
                    string cmd = req.ContainsKey("cmd") ? Convert.ToString(req["cmd"]) : "";
                    Dictionary<string, object> args = req.ContainsKey("args") && req["args"] != null
                        ? (Dictionary<string, object>)req["args"] : new Dictionary<string, object>();
                    if (cmd == "exit") { response["id"] = id; response["ok"] = true; response["result"] = new Dictionary<string, object>(); Write(response); break; }
                    object result = Handle(cmd, args);
                    response["id"] = id; response["ok"] = true; response["result"] = result;
                }
                catch (Exception ex)
                {
                    response["id"] = id; response["ok"] = false; response["error"] = ex.Message;
                }
                Write(response);
            }
            return 0;
        }

        private static void Write(object obj)
        {
            lock (writeLock) { try { outWriter.WriteLine(Json.Serialize(obj)); } catch { } }
        }

        // ---------- background screen-change monitor ----------
        private static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        /** Grab a small downscaled thumbnail of the virtual screen as 32-bit pixels (BGRA). */
        private static byte[] SampleScreen(int cols, int rows)
        {
            try
            {
                Rectangle vs = SystemInformation.VirtualScreen;
                if (vs.Width <= 0 || vs.Height <= 0) return null;
                using (Bitmap tiny = new Bitmap(cols, rows, PixelFormat.Format32bppRgb))
                {
                    using (Graphics gfx = Graphics.FromImage(tiny))
                    {
                        IntPtr dst = gfx.GetHdc();
                        IntPtr src = Native.GetDC(IntPtr.Zero);
                        try
                        {
                            // HALFTONE averages pixels while shrinking, so small text changes still register.
                            Native.SetStretchBltMode(dst, 4);
                            Native.StretchBlt(dst, 0, 0, cols, rows, src, vs.X, vs.Y, vs.Width, vs.Height, 0x00CC0020);
                        }
                        finally
                        {
                            if (src != IntPtr.Zero) Native.ReleaseDC(IntPtr.Zero, src);
                            gfx.ReleaseHdc(dst);
                        }
                    }
                    BitmapData bd = tiny.LockBits(new Rectangle(0, 0, cols, rows), ImageLockMode.ReadOnly, PixelFormat.Format32bppRgb);
                    try
                    {
                        int len = Math.Abs(bd.Stride) * rows;
                        byte[] buf = new byte[len];
                        Marshal.Copy(bd.Scan0, buf, 0, len);
                        return buf;
                    }
                    finally { tiny.UnlockBits(bd); }
                }
            }
            catch { return null; }
        }

        private static void WatchLoop(int gen)
        {
            byte[] prev = null;
            while (true)
            {
                int cols, rows, interval, threshold;
                lock (watchLock)
                {
                    if (!watchRunning || gen != watchGen) return;
                    cols = watchCols; rows = watchRows; interval = watchIntervalMs; threshold = watchThreshold;
                }
                byte[] cur = SampleScreen(cols, rows);
                if (cur != null && cur.Length >= 4)
                {
                    if (prev != null && prev.Length == cur.Length)
                    {
                        int total = cur.Length / 4;
                        int changed = 0;
                        for (int i = 0; i + 3 < cur.Length; i += 4)
                        {
                            int db = Math.Abs(cur[i] - prev[i]);
                            int dg = Math.Abs(cur[i + 1] - prev[i + 1]);
                            int dr = Math.Abs(cur[i + 2] - prev[i + 2]);
                            if (db + dg + dr >= 24) changed++;
                        }
                        int score = total > 0 ? (int)Math.Round(changed * 1000.0 / total) : 0;
                        long now = NowMs();
                        bool emit = false;
                        int version = 0;
                        int emitScore = 0;
                        int emitChanged = 0;
                        lock (watchLock)
                        {
                            if (!watchRunning || gen != watchGen) return;
                            watchScore = score;
                            watchChangedPx = changed;
                            watchTotalPx = total;
                            watchSamples++;
                            if (score >= threshold)
                            {
                                watchVersion++;
                                watchLastChangeMs = now;
                                if (now - watchLastEmitMs >= 220)
                                {
                                    watchLastEmitMs = now;
                                    emit = true;
                                    version = watchVersion;
                                    emitScore = score;
                                    emitChanged = changed;
                                }
                            }
                        }
                        if (emit)
                        {
                            Dictionary<string, object> data = new Dictionary<string, object>();
                            data["version"] = version;
                            data["score"] = emitScore;
                            data["changedPx"] = emitChanged;
                            data["totalPx"] = total;
                            data["cols"] = cols;
                            data["rows"] = rows;
                            data["at"] = now;
                            WriteEvent("screenChange", data);
                        }
                    }
                    prev = cur;
                }
                int sleepMs = Math.Max(60, interval);
                int slept = 0;
                while (slept < sleepMs)
                {
                    if (!watchRunning) return;
                    int step = Math.Min(50, sleepMs - slept);
                    Thread.Sleep(step);
                    slept += step;
                }
            }
        }

        private static Dictionary<string, object> WatchStart(Dictionary<string, object> args)
        {
            int interval = Math.Max(80, Math.Min(1000, Int(args, "intervalMs", 150)));
            int cols = Math.Max(24, Math.Min(160, Int(args, "cols", 80)));
            int rows = Math.Max(14, Math.Min(120, Int(args, "rows", 45)));
            int threshold = Math.Max(0, Math.Min(100, Int(args, "threshold", 1)));
            int gen;
            lock (watchLock)
            {
                watchIntervalMs = interval;
                watchCols = cols;
                watchRows = rows;
                watchThreshold = threshold;
                watchRunning = true;
                gen = ++watchGen;
                watchVersion = 0;
                watchLastChangeMs = 0;
                watchLastEmitMs = 0;
                watchScore = 0;
                watchSamples = 0;
                watchChangedPx = 0;
                watchTotalPx = 0;
            }
            Thread t = new Thread(delegate() { WatchLoop(gen); });
            t.IsBackground = true;
            t.Name = "openSee-watch";
            t.Start();
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["running"] = true;
            res["cols"] = cols;
            res["rows"] = rows;
            res["intervalMs"] = interval;
            res["threshold"] = threshold;
            return res;
        }

        private static Dictionary<string, object> WatchStop()
        {
            lock (watchLock)
            {
                watchRunning = false;
                watchGen++;
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["running"] = false;
            return res;
        }

        private static Dictionary<string, object> WatchState()
        {
            lock (watchLock)
            {
                long now = NowMs();
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["running"] = watchRunning;
                res["version"] = watchVersion;
                res["lastChangeAt"] = watchLastChangeMs;
                res["lastChangeAgeMs"] = watchLastChangeMs > 0 ? Math.Max(0, now - watchLastChangeMs) : -1;
                res["score"] = watchScore;
                res["samples"] = watchSamples;
                res["cols"] = watchCols;
                res["rows"] = watchRows;
                res["changedPx"] = watchChangedPx;
                res["totalPx"] = watchTotalPx;
                return res;
            }
        }

        // Keep the last foreground window that does not belong to openSee, so openSee can hand focus back.
        private static void TrackForeground()
        {
            try
            {
                IntPtr fg = Native.GetForegroundWindow();
                if (fg == IntPtr.Zero) return;
                uint pid; Native.GetWindowThreadProcessId(fg, out pid);
                if (ignorePids.Contains((int)pid)) return;
                if (Native.IsWindow(fg)) remembered = fg;
            }
            catch { }
        }

        // ---------- arg helpers ----------
        private static string Str(Dictionary<string, object> a, string key, string fallback)
        {
            if (a == null || !a.ContainsKey(key) || a[key] == null) return fallback;
            return Convert.ToString(a[key]);
        }
        private static int Int(Dictionary<string, object> a, string key, int fallback)
        {
            if (a == null || !a.ContainsKey(key) || a[key] == null) return fallback;
            try { return Convert.ToInt32(a[key]); } catch { return fallback; }
        }
        private static double Dbl(Dictionary<string, object> a, string key, double fallback)
        {
            if (a == null || !a.ContainsKey(key) || a[key] == null) return fallback;
            try { return Convert.ToDouble(a[key]); } catch { return fallback; }
        }
        private static bool Bool(Dictionary<string, object> a, string key, bool fallback)
        {
            if (a == null || !a.ContainsKey(key) || a[key] == null) return fallback;
            try { return Convert.ToBoolean(a[key]); } catch { return fallback; }
        }
        private static object[] Arr(Dictionary<string, object> a, string key)
        {
            if (a == null || !a.ContainsKey(key) || a[key] == null) return new object[0];
            object[] arr = a[key] as object[];
            if (arr != null) return arr;
            System.Collections.IEnumerable seq = a[key] as System.Collections.IEnumerable;
            if (seq == null || a[key] is string) return new object[0];
            List<object> list = new List<object>();
            foreach (object o in seq) list.Add(o);
            return list.ToArray();
        }

        // While the agent acts, the real arrow/hand/text pointers are replaced by invisible cursors so
        // only the agent's pink pointer (drawn by the overlay) is visible. Restored from the user's scheme.
        private const uint SPI_SETCURSORS = 0x0057;
        private static readonly uint[] HiddenCursorIds = new uint[] { 32512, 32513, 32514, 32515, 32649, 32650 };
        private static bool systemCursorHidden;

        private static Dictionary<string, object> HideSystemCursor()
        {
            if (!systemCursorHidden)
            {
                byte[] andPlane = new byte[128];
                for (int i = 0; i < andPlane.Length; i++) andPlane[i] = 0xFF;
                byte[] xorPlane = new byte[128];
                foreach (uint id in HiddenCursorIds)
                {
                    IntPtr c = Native.CreateCursor(IntPtr.Zero, 0, 0, 32, 32, andPlane, xorPlane);
                    if (c != IntPtr.Zero) Native.SetSystemCursor(c, id); // the system takes ownership of the handle
                }
                systemCursorHidden = true;
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hidden"] = true;
            return r;
        }

        private static Dictionary<string, object> RestoreSystemCursor()
        {
            if (systemCursorHidden)
            {
                // SPI_SETCURSORS reloads every cursor from the user's current scheme.
                Native.SystemParametersInfo(SPI_SETCURSORS, 0, IntPtr.Zero, 0);
                systemCursorHidden = false;
            }
            Dictionary<string, object> r = new Dictionary<string, object>();
            r["hidden"] = false;
            return r;
        }

        private static object Handle(string cmd, Dictionary<string, object> args)
        {
            TrackForeground();
            switch (cmd)
            {
                case "info": return Info();
                case "watchStart": return WatchStart(args);
                case "watchStop": return WatchStop();
                case "cursorHide": return HideSystemCursor();
                case "cursorShow": return RestoreSystemCursor();
                case "watchState": return WatchState();
                case "windows": return WindowsList();
                case "remember": return Remember(args);
                case "restore": return Restore();
                case "focus": return Focus(args);
                case "shot": return Shot(args);
                case "observe": return Observe(args);
                case "uia": return Uia(args);
                case "move": return Move(args);
                case "click": return Click(args);
                case "drag": return Drag(args);
                case "scroll": return Scroll(args);
                case "type": return TypeText(args);
                case "key": return KeyCombo(args);
                case "draw": return Draw(args);
                case "canvas": return Canvas(args);
                case "clipboardImage": return ClipboardImage(args);
                case "open": return OpenTarget(args);
                default: throw new Exception("Unknown command: " + cmd);
            }
        }

        private static Dictionary<string, object> WindowInfo(IntPtr hwnd)
        {
            Dictionary<string, object> w = new Dictionary<string, object>();
            StringBuilder title = new StringBuilder(512);
            Native.GetWindowText(hwnd, title, 512);
            StringBuilder cls = new StringBuilder(256);
            Native.GetClassName(hwnd, cls, 256);
            uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
            string process = "";
            try { process = Process.GetProcessById((int)pid).ProcessName; } catch { }
            RECT r = new RECT();
            bool got = false;
            try { got = Native.DwmGetWindowAttributeRect(hwnd, 9, out r, Marshal.SizeOf(typeof(RECT))) == 0; } catch { got = false; }
            if (!got || r.Right - r.Left <= 0 || r.Bottom - r.Top <= 0) { Native.GetWindowRect(hwnd, out r); }
            w["hwnd"] = hwnd.ToInt64();
            w["title"] = title.ToString();
            w["process"] = process;
            w["className"] = cls.ToString();
            w["x"] = r.Left; w["y"] = r.Top; w["w"] = r.Right - r.Left; w["h"] = r.Bottom - r.Top;
            w["minimized"] = Native.IsIconic(hwnd);
            w["foreground"] = hwnd == Native.GetForegroundWindow();
            return w;
        }

        private static Dictionary<string, object> Info()
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            Rectangle vs = SystemInformation.VirtualScreen;
            res["screen"] = new Dictionary<string, object> { { "x", vs.X }, { "y", vs.Y }, { "w", vs.Width }, { "h", vs.Height } };
            List<object> monitors = new List<object>();
            foreach (Screen s in Screen.AllScreens)
            {
                Dictionary<string, object> m = new Dictionary<string, object>();
                m["x"] = s.Bounds.X; m["y"] = s.Bounds.Y; m["w"] = s.Bounds.Width; m["h"] = s.Bounds.Height;
                m["primary"] = s.Primary;
                monitors.Add(m);
            }
            res["monitors"] = monitors;
            POINT p; Native.GetCursorPos(out p);
            res["cursor"] = new Dictionary<string, object> { { "x", p.X }, { "y", p.Y } };
            res["pid"] = Process.GetCurrentProcess().Id;
            LASTINPUTINFO lii = new LASTINPUTINFO(); lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (Native.GetLastInputInfo(ref lii)) res["idleMs"] = unchecked((int)(Environment.TickCount - (int)lii.dwTime));
            IntPtr fg = Native.GetForegroundWindow();
            if (fg != IntPtr.Zero) res["foreground"] = WindowInfo(fg);
            return res;
        }

        private static Dictionary<string, object> Remember(Dictionary<string, object> args)
        {
            ignorePids = new HashSet<int>();
            ignorePids.Add(myPid);
            foreach (object o in Arr(args, "ignorePids"))
            {
                try { ignorePids.Add(Convert.ToInt32(o)); } catch { }
            }
            TrackForeground();
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["remembered"] = remembered != IntPtr.Zero && Native.IsWindow(remembered);
            if (remembered != IntPtr.Zero && Native.IsWindow(remembered)) res["window"] = WindowInfo(remembered);
            return res;
        }

        private static void ForceForeground(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return;
            if (Native.IsIconic(hwnd)) Native.ShowWindow(hwnd, 9);
            uint fgPid;
            IntPtr fg = Native.GetForegroundWindow();
            Native.GetWindowThreadProcessId(fg, out fgPid);
            // A tap of ALT lets this process hand foreground rights to the target window.
            INPUT[] alt = new INPUT[2];
            for (int i = 0; i < 2; i++)
            {
                alt[i].type = Native.INPUT_KEYBOARD;
                alt[i].u.ki.wVk = 0x12;
                alt[i].u.ki.wScan = (ushort)Native.MapVirtualKey(0x12, 0);
                alt[i].u.ki.dwFlags = i == 1 ? Native.KEYEVENTF_KEYUP : 0;
            }
            Native.SendInput(2, alt, Marshal.SizeOf(typeof(INPUT)));
            Native.SetForegroundWindow(hwnd);
        }

        private static Dictionary<string, object> Restore()
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            bool ok = false;
            if (remembered != IntPtr.Zero && Native.IsWindow(remembered))
            {
                ForceForeground(remembered);
                Thread.Sleep(8);
                ok = Native.GetForegroundWindow() == remembered;
            }
            res["ok"] = ok;
            res["remembered"] = remembered != IntPtr.Zero;
            if (remembered != IntPtr.Zero && Native.IsWindow(remembered)) res["window"] = WindowInfo(remembered);
            return res;
        }

        private static Dictionary<string, object> Focus(Dictionary<string, object> args)
        {
            IntPtr hwnd = new IntPtr(Convert.ToInt64(args.ContainsKey("hwnd") ? args["hwnd"] : 0));
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) throw new Exception("Window not found");
            ForceForeground(hwnd);
            Thread.Sleep(8);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["ok"] = Native.GetForegroundWindow() == hwnd;
            res["window"] = WindowInfo(hwnd);
            return res;
        }

        private static Dictionary<string, object> WindowsList()
        {
            List<object> list = new List<object>();
            IntPtr fg = Native.GetForegroundWindow();
            Native.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (!Native.IsWindowVisible(hwnd)) return true;
                if (hwnd == fg) return true;
                int cloaked = 0;
                try { if (Native.DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true; } catch { }
                int len = Native.GetWindowTextLength(hwnd);
                if (len <= 0) return true;
                StringBuilder title = new StringBuilder(len + 2);
                Native.GetWindowText(hwnd, title, title.Capacity);
                string t = title.ToString();
                if (t.Length == 0) return true;
                uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
                string process = "";
                try { process = Process.GetProcessById((int)pid).ProcessName; } catch { }
                if (ignorePids.Contains((int)pid)) return true;
                if (process == "openSee" || process == "electron" || process == "opensee") return true;
                RECT r;
                if (Native.GetWindowRect(hwnd, out r))
                {
                    int w = r.Right - r.Left, h = r.Bottom - r.Top;
                    if (w < 60 || h < 40) return true;
                    Dictionary<string, object> d = new Dictionary<string, object>();
                    d["hwnd"] = hwnd.ToInt64();
                    d["title"] = t.Length > 90 ? t.Substring(0, 90) : t;
                    d["process"] = process;
                    d["x"] = r.Left; d["y"] = r.Top; d["w"] = w; d["h"] = h;
                    d["minimized"] = Native.IsIconic(hwnd);
                    list.Add(d);
                }
                return list.Count < 30;
            }, IntPtr.Zero);
            Dictionary<string, object> res = new Dictionary<string, object>();
            IntPtr f = Native.GetForegroundWindow();
            if (f != IntPtr.Zero) res["foreground"] = WindowInfo(f);
            res["windows"] = list;
            return res;
        }

        private static ImageCodecInfo JpegCodec()
        {
            if (jpegCodec != null) return jpegCodec;
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
            {
                if (c.MimeType == "image/jpeg") { jpegCodec = c; break; }
            }
            return jpegCodec;
        }

        private static ShotGeom ComputeGeom(Dictionary<string, object> args, int maxWidth)
        {
            Rectangle vs = SystemInformation.VirtualScreen;
            if (vs.Width <= 0 || vs.Height <= 0) throw new Exception("No screen available");
            // Optional crop/magnify region (physical pixels relative to the virtual screen top-left).
            bool crop = false;
            int rx = 0, ry = 0, rw = vs.Width, rh = vs.Height;
            if (args.ContainsKey("w") && args.ContainsKey("h") && args["w"] != null && args["h"] != null)
            {
                int aw = Int(args, "w", 0), ah = Int(args, "h", 0);
                if (aw > 0 && ah > 0)
                {
                    rx = Math.Max(0, Math.Min(vs.Width - 1, Int(args, "x", 0)));
                    ry = Math.Max(0, Math.Min(vs.Height - 1, Int(args, "y", 0)));
                    rw = Math.Max(1, Math.Min(aw, vs.Width - rx));
                    rh = Math.Max(1, Math.Min(ah, vs.Height - ry));
                    crop = true;
                }
            }
            double scale;
            if (crop) scale = maxWidth > 0 ? Math.Min(4.0, (double)maxWidth / rw) : 1.0;
            else scale = maxWidth > 0 && rw > maxWidth ? (double)maxWidth / rw : 1.0;
            int iw = Math.Max(1, (int)Math.Round(rw * scale));
            int ih = Math.Max(1, (int)Math.Round(rh * scale));
            ShotGeom g = new ShotGeom();
            g.OriginX = vs.X + rx; g.OriginY = vs.Y + ry;
            g.Region = new Rectangle(rx, ry, rw, rh);
            g.ScreenW = vs.Width; g.ScreenH = vs.Height;
            g.ImgW = iw; g.ImgH = ih;
            g.Scale = (double)iw / rw;
            return g;
        }

        private static Dictionary<string, object> CaptureShot(ShotGeom g, int quality)
        {
            using (Bitmap region = new Bitmap(g.Region.Width, g.Region.Height, PixelFormat.Format24bppRgb))
            {
                using (Graphics gfx = Graphics.FromImage(region))
                {
                    gfx.CopyFromScreen(g.OriginX, g.OriginY, 0, 0, new Size(g.Region.Width, g.Region.Height), CopyPixelOperation.SourceCopy);
                }
                Bitmap target = region;
                if (g.ImgW != region.Width || g.ImgH != region.Height)
                {
                    target = new Bitmap(g.ImgW, g.ImgH, PixelFormat.Format24bppRgb);
                    using (Graphics gfx = Graphics.FromImage(target))
                    {
                        // Full-screen shots are downscaled (bilinear is much faster than bicubic and looks
                        // clean at these ratios); zoom crops may upscale, where bicubic stays sharper.
                        bool upscale = g.ImgW > region.Width || g.ImgH > region.Height;
                        gfx.InterpolationMode = upscale ? InterpolationMode.HighQualityBicubic : InterpolationMode.HighQualityBilinear;
                        gfx.PixelOffsetMode = upscale ? PixelOffsetMode.HighQuality : PixelOffsetMode.Half;
                        gfx.SmoothingMode = upscale ? SmoothingMode.HighQuality : SmoothingMode.None;
                        gfx.DrawImage(region, new Rectangle(0, 0, g.ImgW, g.ImgH));
                    }
                }
                ImageCodecInfo jpeg = JpegCodec();
                EncoderParameters ep = new EncoderParameters(1);
                ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality);
                string b64;
                using (MemoryStream ms = new MemoryStream(32768))
                {
                    if (jpeg != null) target.Save(ms, jpeg, ep); else target.Save(ms, ImageFormat.Png);
                    b64 = Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
                }
                if (target != region) target.Dispose();
                lastShotOriginX = g.OriginX; lastShotOriginY = g.OriginY; lastShotScale = g.Scale;
                Dictionary<string, object> res = new Dictionary<string, object>();
                res["image"] = b64;
                res["mime"] = "image/jpeg";
                res["originX"] = g.OriginX; res["originY"] = g.OriginY;
                res["screenW"] = g.ScreenW; res["screenH"] = g.ScreenH;
                res["imgW"] = g.ImgW; res["imgH"] = g.ImgH;
                res["scale"] = g.Scale;
                return res;
            }
        }

        private static Dictionary<string, object> Shot(Dictionary<string, object> args)
        {
            int maxWidth = Int(args, "maxWidth", 1024);
            int quality = Int(args, "quality", 64);
            ShotGeom g = ComputeGeom(args, maxWidth);
            return CaptureShot(g, quality);
        }

        private static ShotGeom LastShotGeom()
        {
            ShotGeom g = new ShotGeom();
            g.OriginX = lastShotOriginX; g.OriginY = lastShotOriginY; g.Scale = lastShotScale;
            return g;
        }

        private static int[] ShotRect(Rectangle r, ShotGeom g)
        {
            double s = g == null || g.Scale <= 0 ? 1 : g.Scale;
            int ox = g != null ? g.OriginX : lastShotOriginX;
            int oy = g != null ? g.OriginY : lastShotOriginY;
            return new int[] {
                (int)Math.Round((r.X - ox) * s),
                (int)Math.Round((r.Y - oy) * s),
                Math.Max(1, (int)Math.Round(r.Width * s)),
                Math.Max(1, (int)Math.Round(r.Height * s))
            };
        }

        private static Dictionary<string, object> Uia(Dictionary<string, object> args)
        {
            int maxElements = Int(args, "maxElements", 60);
            int maxDepth = Int(args, "maxDepth", 12);
            int budgetMs = Int(args, "budgetMs", 160);
            IntPtr hwnd = args.ContainsKey("hwnd") && args["hwnd"] != null ? new IntPtr(Convert.ToInt64(args["hwnd"])) : Native.GetForegroundWindow();
            return UiaWithGeom(hwnd, LastShotGeom(), maxElements, maxDepth, budgetMs);
        }

        // Screenshot + UIA tree in one command: the capture runs on this thread while the UIA walk runs
        // on an MTA worker against the same precomputed geometry, then info overlaps any remaining UIA work.
        private static Dictionary<string, object> Observe(Dictionary<string, object> args)
        {
            int maxWidth = Int(args, "maxWidth", 1024);
            int quality = Int(args, "quality", 64);
            bool wantUi = Bool(args, "includeUi", true) && Bool(args, "ui", true);
            int maxElements = Int(args, "maxElements", 60);
            int maxDepth = Int(args, "maxDepth", 12);
            int budgetMs = Int(args, "budgetMs", 160);
            if (maxElements <= 0 || maxDepth < 0) wantUi = false;
            if (budgetMs < 0) budgetMs = 0;
            ShotGeom g = ComputeGeom(args, maxWidth);
            IntPtr hwnd = args.ContainsKey("hwnd") && args["hwnd"] != null
                ? new IntPtr(Convert.ToInt64(args["hwnd"]))
                : Native.GetForegroundWindow();
            UiaBox box = new UiaBox();
            Thread worker = null;
            if (wantUi && hwnd != IntPtr.Zero)
            {
                IntPtr obsHwnd = hwnd;
                worker = new Thread(delegate()
                {
                    try { box.Result = UiaWithGeom(obsHwnd, g, maxElements, maxDepth, budgetMs); }
                    catch (Exception ex) { box.Error = ex.Message; }
                });
                worker.IsBackground = true;
                worker.SetApartmentState(ApartmentState.MTA);
                worker.Start();
            }
            Dictionary<string, object> shot = CaptureShot(g, quality);
            Dictionary<string, object> info = null;
            try { info = Info(); } catch { info = null; }
            if (worker != null)
            {
                // Budget is checked between UIA elements; a single hung COM call can outlast it.
                // Cap the wait so one frozen app cannot stall every observation for a full second.
                int joinMs = Math.Max(250, Math.Min(500, budgetMs + 180));
                try { worker.Join(joinMs); } catch { }
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["shot"] = shot;
            if (info != null) res["info"] = info;
            if (box.Result != null) res["uia"] = box.Result;
            return res;
        }

        private static Dictionary<string, object> UiaWithGeom(IntPtr hwnd, ShotGeom g, int maxElements, int maxDepth, int budgetMs)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            if (hwnd == IntPtr.Zero) throw new Exception("No foreground window");
            DateTime started = DateTime.UtcNow;
            AutomationElement root = AutomationElement.FromHandle(hwnd);
            if (root == null) throw new Exception("Cannot read that window");
            StringBuilder sb = new StringBuilder();
            List<object> elems = new List<object>();
            int count = 0;
            bool truncated = false;
            TreeWalker walker = TreeWalker.ControlViewWalker;
            Stack<KeyValuePair<AutomationElement, int>> stack = new Stack<KeyValuePair<AutomationElement, int>>();
            stack.Push(new KeyValuePair<AutomationElement, int>(root, 0));
            while (stack.Count > 0)
            {
                if ((DateTime.UtcNow - started).TotalMilliseconds > budgetMs || count >= maxElements) { truncated = true; break; }
                KeyValuePair<AutomationElement, int> cur = stack.Pop();
                AutomationElement el = cur.Key; int depth = cur.Value;
                if (depth > maxDepth) continue;
                ElementFacts facts = ReadFacts(el);
                string line = DescribeFacts(facts, depth, g);
                if (line != null)
                {
                    sb.AppendLine(line);
                    count++;
                    int[] eb = ShotRect(new Rectangle((int)facts.Rect.X, (int)facts.Rect.Y, (int)facts.Rect.Width, (int)facts.Rect.Height), g);
                    Dictionary<string, object> ed = new Dictionary<string, object>();
                    ed["role"] = facts.Role;
                    ed["name"] = facts.FullName;
                    ed["x"] = eb[0]; ed["y"] = eb[1]; ed["w"] = eb[2]; ed["h"] = eb[3];
                    elems.Add(ed);
                }
                List<AutomationElement> kids = new List<AutomationElement>();
                try
                {
                    AutomationElement child = walker.GetFirstChild(el);
                    int guard = 0;
                    while (child != null && guard < 80)
                    {
                        kids.Add(child);
                        child = walker.GetNextSibling(child);
                        guard++;
                        if ((DateTime.UtcNow - started).TotalMilliseconds > budgetMs) break;
                    }
                }
                catch { }
                for (int i = kids.Count - 1; i >= 0; i--) stack.Push(new KeyValuePair<AutomationElement, int>(kids[i], depth + 1));
            }
            // Foreground window facts
            res["hwnd"] = hwnd.ToInt64();
            try { res["title"] = root.Current.Name ?? ""; } catch { res["title"] = ""; }
            try { res["className"] = root.Current.ClassName ?? ""; } catch { }
            try
            {
                AutomationElement focused = AutomationElement.FocusedElement;
                if (focused != null)
                {
                    System.Windows.Rect fr = focused.Current.BoundingRectangle;
                    string frole = RoleOf(focused);
                    string fname = focused.Current.Name ?? "";
                    int[] fb = ShotRect(new Rectangle((int)fr.X, (int)fr.Y, (int)fr.Width, (int)fr.Height), g);
                    Dictionary<string, object> f = new Dictionary<string, object>();
                    f["role"] = frole;
                    f["name"] = fname;
                    f["x"] = fb[0]; f["y"] = fb[1]; f["w"] = fb[2]; f["h"] = fb[3];
                    res["focused"] = f;
                }
            }
            catch { }
            res["text"] = sb.ToString().TrimEnd();
            res["elements"] = elems;
            res["count"] = count;
            res["truncated"] = truncated;
            return res;
        }

        private static string RoleOf(AutomationElement el)
        {
            try
            {
                ControlType ct = el.Current.ControlType;
                if (ct == null) return "element";
                return (ct.ProgrammaticName ?? "ControlType.Custom").Replace("ControlType.", "").ToLowerInvariant();
            }
            catch { return "element"; }
        }

        // Read every property we need exactly once: each AutomationElement.Current getter is a cross-process
        // UIA call, so re-reading rect/role/name for the text tree and the elements list doubled the cost.
        private static ElementFacts ReadFacts(AutomationElement el)
        {
            try
            {
                ElementFacts f = new ElementFacts();
                System.Windows.Rect rect = el.Current.BoundingRectangle;
                if (rect.IsEmpty || rect.Width <= 0 || rect.Height <= 0) return null;
                f.Rect = rect;
                bool offscreen; try { offscreen = el.Current.IsOffscreen; } catch { offscreen = false; }
                if (offscreen) return null;
                f.Role = RoleOf(el);
                f.FullName = (el.Current.Name ?? "").Trim();
                string role = f.Role;
                bool structuralRole = role == "pane" || role == "group" || role == "custom" || role == "window" || role == "client" || role == "document";
                if (structuralRole && f.FullName.Length == 0) return null;
                try { f.Focusable = el.Current.IsKeyboardFocusable; } catch { }
                try { f.Focused = el.Current.HasKeyboardFocus; } catch { }
                try { f.Enabled = el.Current.IsEnabled; } catch { }
                object val;
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out val))
                {
                    try { f.Value = ((ValuePattern)val).Current.Value ?? ""; } catch { }
                }
                if (el.TryGetCurrentPattern(TogglePattern.Pattern, out val))
                {
                    try { f.Toggle = ((TogglePattern)val).Current.ToggleState; f.HasToggle = true; } catch { }
                }
                if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out val))
                {
                    try { f.Selected = ((SelectionItemPattern)val).Current.IsSelected; f.HasSelection = true; } catch { }
                }
                if (el.TryGetCurrentPattern(RangeValuePattern.Pattern, out val))
                {
                    try { f.RangeValue = ((RangeValuePattern)val).Current.Value; f.HasRange = true; } catch { }
                }
                return f;
            }
            catch { return null; }
        }

        private static string DescribeFacts(ElementFacts f, int depth, ShotGeom g)
        {
            if (f == null) return null;
            string name = f.FullName;
            if (name.Length > 70) name = name.Substring(0, 70) + "…";
            StringBuilder sb = new StringBuilder();
            sb.Append(new string(' ', Math.Min(depth, 10) * 2));
            sb.Append("- ").Append(f.Role);
            if (name.Length > 0) sb.Append(" \"").Append(name.Replace("\r", " ").Replace("\n", " ")).Append("\"");
            int[] b = ShotRect(new Rectangle((int)f.Rect.X, (int)f.Rect.Y, (int)f.Rect.Width, (int)f.Rect.Height), g);
            // Give the model the CENTER point of the element directly, so clicks do not need box math.
            int cx = b[0] + b[2] / 2;
            int cy = b[1] + b[3] / 2;
            sb.Append(" @ (").Append(cx).Append(",").Append(cy).Append(") [").Append(b[2]).Append("x").Append(b[3]).Append("]");
            if (f.Focusable) sb.Append(" focusable");
            if (f.Focused) sb.Append(" FOCUSED");
            if (!f.Enabled) sb.Append(" disabled");
            if (!string.IsNullOrEmpty(f.Value))
            {
                string v = f.Value;
                sb.Append(" value=\"").Append(v.Length > 60 ? v.Substring(0, 60) + "…" : v).Append("\"");
            }
            if (f.HasToggle)
            {
                ToggleState st = f.Toggle;
                sb.Append(" ").Append(st == ToggleState.On ? "[on]" : st == ToggleState.Off ? "[off]" : "[indeterminate]");
            }
            if (f.HasSelection && f.Selected) sb.Append(" [selected]");
            if (f.HasRange) sb.Append(" value=").Append(f.RangeValue);
            return sb.ToString();
        }

        // ---------- input ----------
        private static void EmitCursor(string kind, Dictionary<string, object> data)
        {
            if (data == null) data = new Dictionary<string, object>();
            data["kind"] = kind;
            WriteEvent("cursor", data);
        }

        // Smooth, fast ease-out glide of the real cursor. Emits a cursor event so the overlay can
        // draw its spotlight/ripple in step with the motion.
        private static void PlaceCursor(int x, int y, int durationMs)
        {
            POINT from; Native.GetCursorPos(out from);
            int dx = x - from.X, dy = y - from.Y;
            double dist = Math.Sqrt((double)dx * dx + (double)dy * dy);
            int dur = durationMs;
            if (dur <= 0) dur = (int)Math.Round(Math.Max(0.0, Math.Min(36.0, 8.0 + Math.Sqrt(dist) * 0.3)));
            if (dist < 1.5) dur = 0;
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["fromX"] = from.X; ev["fromY"] = from.Y; ev["toX"] = x; ev["toY"] = y; ev["durationMs"] = dur;
            EmitCursor("glide", ev);
            if (dur <= 0 || dist < 1.5)
            {
                Native.SetCursorPos(x, y);
                return;
            }
            Stopwatch sw = Stopwatch.StartNew();
            while (true)
            {
                long elapsed = sw.ElapsedMilliseconds;
                double t = elapsed >= dur ? 1.0 : (double)elapsed / dur;
                double inv = 1.0 - t;
                double ease = 1.0 - inv * inv * inv;
                int cx = (int)Math.Round(from.X + dx * ease);
                int cy = (int)Math.Round(from.Y + dy * ease);
                Native.SetCursorPos(cx, cy);
                if (t >= 1.0) break;
                Thread.Sleep(1);
            }
            Native.SetCursorPos(x, y);
        }

        private static Dictionary<string, object> Move(Dictionary<string, object> args)
        {
            int x = Int(args, "x", 0), y = Int(args, "y", 0);
            PlaceCursor(x, y, 0);
            Thread.Sleep(1);
            return new Dictionary<string, object> { { "x", x }, { "y", y } };
        }

        private static Dictionary<string, object> Click(Dictionary<string, object> args)
        {
            int x = Int(args, "x", 0), y = Int(args, "y", 0);
            string button = Str(args, "button", "left").ToLowerInvariant();
            int clicks = Math.Max(1, Math.Min(3, Int(args, "clicks", 1)));
            POINT before; Native.GetCursorPos(out before);
            PlaceCursor(x, y, 0);
            Thread.Sleep(2);
            uint down = button == "right" ? Native.MOUSEEVENTF_RIGHTDOWN : button == "middle" ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_LEFTDOWN;
            uint up = button == "right" ? Native.MOUSEEVENTF_RIGHTUP : button == "middle" ? Native.MOUSEEVENTF_MIDDLEUP : Native.MOUSEEVENTF_LEFTUP;
            for (int i = 0; i < clicks; i++)
            {
                Dictionary<string, object> ev = new Dictionary<string, object>();
                ev["x"] = x; ev["y"] = y; ev["button"] = button; ev["index"] = i; ev["count"] = clicks;
                EmitCursor("click", ev);
                Native.mouse_event(down, 0, 0, 0, UIntPtr.Zero);
                Thread.Sleep(1);
                Native.mouse_event(up, 0, 0, 0, UIntPtr.Zero);
                if (i < clicks - 1) Thread.Sleep(16);
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["x"] = x; res["y"] = y; res["button"] = button; res["clicks"] = clicks;
            res["fromX"] = before.X; res["fromY"] = before.Y;
            return res;
        }

        private static Dictionary<string, object> Drag(Dictionary<string, object> args)
        {
            int fx = Int(args, "fromX", 0), fy = Int(args, "fromY", 0), tx = Int(args, "toX", 0), ty = Int(args, "toY", 0);
            int duration = Math.Max(30, Math.Min(3000, Int(args, "durationMs", 120)));
            string button = Str(args, "button", "left").ToLowerInvariant();
            uint down = button == "right" ? Native.MOUSEEVENTF_RIGHTDOWN : button == "middle" ? Native.MOUSEEVENTF_MIDDLEDOWN : Native.MOUSEEVENTF_LEFTDOWN;
            uint up = button == "right" ? Native.MOUSEEVENTF_RIGHTUP : button == "middle" ? Native.MOUSEEVENTF_MIDDLEUP : Native.MOUSEEVENTF_LEFTUP;
            PlaceCursor(fx, fy, 0);
            Thread.Sleep(2);
            Native.mouse_event(down, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(2);
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["fromX"] = fx; ev["fromY"] = fy; ev["toX"] = tx; ev["toY"] = ty; ev["durationMs"] = duration;
            EmitCursor("glide", ev);
            int steps = 16;
            int stepMs = Math.Max(1, duration / steps);
            for (int i = 1; i <= steps; i++)
            {
                double t = (double)i / steps;
                double inv = 1.0 - t;
                double ease = 1.0 - inv * inv * inv;
                int cx = (int)Math.Round(fx + (tx - fx) * ease);
                int cy = (int)Math.Round(fy + (ty - fy) * ease);
                Native.SetCursorPos(cx, cy);
                Thread.Sleep(stepMs);
            }
            Native.SetCursorPos(tx, ty);
            Thread.Sleep(2);
            Native.mouse_event(up, 0, 0, 0, UIntPtr.Zero);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["fromX"] = fx; res["fromY"] = fy; res["toX"] = tx; res["toY"] = ty;
            return res;
        }

        private static Dictionary<string, object> Scroll(Dictionary<string, object> args)
        {
            int x = Int(args, "x", int.MinValue), y = Int(args, "y", int.MinValue);
            string dir = Str(args, "direction", "down").ToLowerInvariant();
            int amount = Math.Max(1, Math.Min(25, Int(args, "amount", 3)));
            if (x != int.MinValue && y != int.MinValue) { Native.SetCursorPos(x, y); Thread.Sleep(1); }
            for (int i = 0; i < amount; i++)
            {
                if (dir == "up") Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, 120, UIntPtr.Zero);
                else if (dir == "down") Native.mouse_event(Native.MOUSEEVENTF_WHEEL, 0, 0, -120, UIntPtr.Zero);
                else if (dir == "left") Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, -120, UIntPtr.Zero);
                else if (dir == "right") Native.mouse_event(Native.MOUSEEVENTF_HWHEEL, 0, 0, 120, UIntPtr.Zero);
                Thread.Sleep(1);
            }
            return new Dictionary<string, object> { { "direction", dir }, { "amount", amount } };
        }

        private static void SendUnicode(char ch)
        {
            INPUT[] a = new INPUT[2];
            a[0].type = Native.INPUT_KEYBOARD; a[0].u.ki.wVk = 0; a[0].u.ki.wScan = (ushort)ch; a[0].u.ki.dwFlags = Native.KEYEVENTF_UNICODE;
            a[1].type = Native.INPUT_KEYBOARD; a[1].u.ki.wVk = 0; a[1].u.ki.wScan = (ushort)ch; a[1].u.ki.dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP;
            Native.SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
        }

        // Send a whole chunk of unicode characters in one SendInput call (fast, ordered).
        private static void SendUnicodeBatch(string chunk)
        {
            if (string.IsNullOrEmpty(chunk)) return;
            INPUT[] a = new INPUT[chunk.Length * 2];
            for (int i = 0; i < chunk.Length; i++)
            {
                char ch = chunk[i];
                a[i * 2].type = Native.INPUT_KEYBOARD; a[i * 2].u.ki.wVk = 0; a[i * 2].u.ki.wScan = (ushort)ch; a[i * 2].u.ki.dwFlags = Native.KEYEVENTF_UNICODE;
                a[i * 2 + 1].type = Native.INPUT_KEYBOARD; a[i * 2 + 1].u.ki.wVk = 0; a[i * 2 + 1].u.ki.wScan = (ushort)ch; a[i * 2 + 1].u.ki.dwFlags = Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP;
            }
            Native.SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
        }

        private static string Snippet(string text, int max)
        {
            if (string.IsNullOrEmpty(text)) return "";
            StringBuilder sb = new StringBuilder();
            bool pendingSpace = false;
            foreach (char c in text)
            {
                if (char.IsWhiteSpace(c)) { if (sb.Length > 0) pendingSpace = true; continue; }
                if (pendingSpace) { sb.Append(' '); pendingSpace = false; }
                sb.Append(c);
            }
            string s = sb.ToString();
            if (s.Length > max) s = s.Substring(0, Math.Max(1, max - 1)).TrimEnd() + "…";
            return s;
        }

        private static bool SetClipboardWithRetry(string text)
        {
            for (int i = 0; i < 8; i++)
            {
                try
                {
                    if (text == null) Clipboard.Clear(); else Clipboard.SetText(text);
                    return true;
                }
                catch { Thread.Sleep(6); }
            }
            return false;
        }

        private static string GetClipboardSafe()
        {
            for (int i = 0; i < 5; i++)
            {
                try { return Clipboard.ContainsText() ? Clipboard.GetText() : null; }
                catch { Thread.Sleep(5); }
            }
            return null;
        }

        private static void SendChord(int[] vks, int settleMs)
        {
            int n = vks.Length;
            if (n == 0) return;
            INPUT[] inputs = new INPUT[n * 2];
            for (int i = 0; i < n; i++)
            {
                int vk = vks[i];
                uint flag = IsExtended(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0;
                inputs[i].type = Native.INPUT_KEYBOARD; inputs[i].u.ki.wVk = (ushort)vk; inputs[i].u.ki.wScan = (ushort)Native.MapVirtualKey((uint)vk, 0); inputs[i].u.ki.dwFlags = flag;
                int j = n * 2 - 1 - i;
                inputs[j].type = Native.INPUT_KEYBOARD; inputs[j].u.ki.wVk = (ushort)vk; inputs[j].u.ki.wScan = (ushort)Native.MapVirtualKey((uint)vk, 0); inputs[j].u.ki.dwFlags = flag | Native.KEYEVENTF_KEYUP;
            }
            Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (settleMs > 0) Thread.Sleep(settleMs);
        }

        private static Dictionary<string, object> TypeText(Dictionary<string, object> args)
        {
            string text = Str(args, "text", "");
            bool clear = Bool(args, "clear", false);
            bool submit = Bool(args, "submit", false);
            bool paste = Bool(args, "paste", false);
            if (clear || paste || submit) Thread.Sleep(2); // let the clicked field take keyboard focus
            POINT at; Native.GetCursorPos(out at);
            int total = 0;
            foreach (char c in text) if (c != '\r') total++;
            // Announce the typing burst first so the overlay can show its typing indicator.
            int estimate = Math.Max(140, total * 2 + 130);
            if (paste) estimate = 240;
            if (clear) estimate += 70;
            if (submit) estimate += 100;
            Dictionary<string, object> ev = new Dictionary<string, object>();
            ev["x"] = at.X; ev["y"] = at.Y; ev["chars"] = total; ev["durationMs"] = estimate;
            string snip = Snippet(text, 60);
            if (snip.Length > 0) ev["text"] = snip;
            EmitCursor("typing", ev);
            int typed = 0;
            if (clear)
            {
                SendChord(new int[] { 0x11, 0x41 }, 2); // Ctrl+A
                TapVk(0x2E, true); // Delete
                Thread.Sleep(2);
            }
            bool didPaste = false;
            if (paste && total > 0)
            {
                string prev = GetClipboardSafe();
                bool ok = SetClipboardWithRetry(text);
                if (ok)
                {
                    Thread.Sleep(2);
                    SendChord(new int[] { 0x11, 0x56 }, 2); // Ctrl+V
                    typed = total;
                    didPaste = true;
                    Thread.Sleep(20);
                    bool restored = SetClipboardWithRetry(prev);
                    if (!restored) { /* clipboard stays on the pasted text; harmless */ }
                }
            }
            if (!didPaste)
            {
                // Send plain text in batches with no per-character sleep, so long text lands at once.
                StringBuilder batch = new StringBuilder();
                foreach (char c in text)
                {
                    if (c == '\r') continue;
                    if (c == '\n')
                    {
                        if (batch.Length > 0) { SendUnicodeBatch(batch.ToString()); batch.Length = 0; }
                        TapVk(0x0D, false);
                        typed++;
                        continue;
                    }
                    if (c == '\t')
                    {
                        if (batch.Length > 0) { SendUnicodeBatch(batch.ToString()); batch.Length = 0; }
                        TapVk(0x09, false);
                        typed++;
                        continue;
                    }
                    batch.Append(c);
                    if (batch.Length >= 64)
                    {
                        SendUnicodeBatch(batch.ToString());
                        typed += batch.Length;
                        batch.Length = 0;
                    }
                }
                if (batch.Length > 0)
                {
                    SendUnicodeBatch(batch.ToString());
                    typed += batch.Length;
                }
            }
            if (submit)
            {
                Thread.Sleep(6);
                TapVk(0x0D, false);
                Thread.Sleep(4);
            }
            Thread.Sleep(1);
            Dictionary<string, object> done = new Dictionary<string, object>();
            done["x"] = at.X; done["y"] = at.Y; done["chars"] = typed;
            EmitCursor("typed", done);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["typed"] = typed;
            if (didPaste) res["pasted"] = true;
            if (clear) res["cleared"] = true;
            if (submit) res["submitted"] = true;
            return res;
        }

        private static void TapVk(ushort vk, bool extended)
        {
            INPUT[] a = new INPUT[2];
            uint flag = extended ? Native.KEYEVENTF_EXTENDEDKEY : 0;
            a[0].type = Native.INPUT_KEYBOARD; a[0].u.ki.wVk = vk; a[0].u.ki.wScan = (ushort)Native.MapVirtualKey(vk, 0); a[0].u.ki.dwFlags = flag;
            a[1].type = Native.INPUT_KEYBOARD; a[1].u.ki.wVk = vk; a[1].u.ki.wScan = (ushort)Native.MapVirtualKey(vk, 0); a[1].u.ki.dwFlags = flag | Native.KEYEVENTF_KEYUP;
            Native.SendInput(2, a, Marshal.SizeOf(typeof(INPUT)));
        }

        private static bool IsExtended(int vk)
        {
            return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || (vk >= 0x5B && vk <= 0x5D) || vk == 0x90;
        }

        private static Dictionary<string, object> SendKeysOnce(int[] vks, int settleMs)
        {
            int n = vks.Length;
            if (n == 0) throw new Exception("No keys");
            INPUT[] inputs = new INPUT[n * 2];
            for (int i = 0; i < n; i++)
            {
                int vk = vks[i];
                uint flag = IsExtended(vk) ? Native.KEYEVENTF_EXTENDEDKEY : 0;
                inputs[i].type = Native.INPUT_KEYBOARD; inputs[i].u.ki.wVk = (ushort)vk; inputs[i].u.ki.wScan = (ushort)Native.MapVirtualKey((uint)vk, 0); inputs[i].u.ki.dwFlags = flag;
                int j = n * 2 - 1 - i;
                inputs[j].type = Native.INPUT_KEYBOARD; inputs[j].u.ki.wVk = (ushort)vk; inputs[j].u.ki.wScan = (ushort)Native.MapVirtualKey((uint)vk, 0); inputs[j].u.ki.dwFlags = flag | Native.KEYEVENTF_KEYUP;
            }
            uint sent = Native.SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
            if (settleMs > 0) Thread.Sleep(settleMs);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["count"] = n; res["sent"] = (int)sent; res["err"] = sent == 0 ? Marshal.GetLastWin32Error() : 0;
            return res;
        }

        private static Dictionary<string, object> KeyCombo(Dictionary<string, object> args)
        {
            object[] raw = Arr(args, "vks");
            List<int> vks = new List<int>();
            foreach (object o in raw) vks.Add(Convert.ToInt32(o));
            if (vks.Count == 0) throw new Exception("No keys");
            int repeat = Math.Max(1, Math.Min(25, Int(args, "repeat", 1)));
            int gapMs = Math.Max(0, Math.Min(500, Int(args, "gapMs", 8)));
            int[] arr = vks.ToArray();
            Dictionary<string, object> res = null;
            int totalSent = 0;
            for (int i = 0; i < repeat; i++)
            {
                bool last = i == repeat - 1;
                res = SendKeysOnce(arr, last ? 2 : gapMs);
                totalSent += Convert.ToInt32(res["sent"]);
                if (last) break;
            }
            res["repeat"] = repeat;
            res["sent"] = totalSent;
            return res;
        }

        private static List<POINT> AddIntermediates(List<POINT> pts, int spacing)
        {
            List<POINT> outp = new List<POINT>();
            if (pts.Count == 0) return outp;
            outp.Add(pts[0]);
            int gap = Math.Max(1, spacing);
            for (int i = 1; i < pts.Count; i++)
            {
                POINT a = pts[i - 1], b = pts[i];
                int dx = b.X - a.X, dy = b.Y - a.Y;
                double dist = Math.Sqrt((double)dx * dx + (double)dy * dy);
                int n = (int)Math.Ceiling(dist / gap);
                if (n < 1) n = 1;
                if (n > 160) n = 160;
                for (int k = 1; k <= n; k++)
                {
                    double t = (double)k / n;
                    POINT q = new POINT();
                    q.X = (int)Math.Round(a.X + dx * t); q.Y = (int)Math.Round(a.Y + dy * t);
                    POINT last = outp[outp.Count - 1];
                    if (q.X == last.X && q.Y == last.Y) continue;
                    outp.Add(q);
                }
            }
            return outp;
        }

        private static Dictionary<string, object> DrawPath(List<POINT> raw, bool closed, int durationMs)
        {
            Dictionary<string, object> info = new Dictionary<string, object>();
            List<POINT> pts = new List<POINT>();
            if (raw.Count > 520)
            {
                double step = (double)raw.Count / 520.0;
                for (double p = 0; p < raw.Count; p += step)
                {
                    int idx = Math.Min(raw.Count - 1, (int)Math.Round(p));
                    POINT q = raw[idx];
                    if (pts.Count == 0 || pts[pts.Count - 1].X != q.X || pts[pts.Count - 1].Y != q.Y) pts.Add(q);
                }
                POINT tail = raw[raw.Count - 1];
                if (pts[pts.Count - 1].X != tail.X || pts[pts.Count - 1].Y != tail.Y) pts.Add(tail);
            }
            else
            {
                pts.AddRange(raw);
            }
            if (closed && pts.Count > 1)
            {
                POINT first = pts[0], last = pts[pts.Count - 1];
                if (first.X != last.X || first.Y != last.Y) pts.Add(first);
            }
            pts = AddIntermediates(pts, 10);
            if (pts.Count == 0) { info["points"] = 0; info["ms"] = 0; return info; }
            int dur = Math.Max(20, Math.Min(4000, durationMs));
            Stopwatch sw = Stopwatch.StartNew();
            PlaceCursor(pts[0].X, pts[0].Y, 0);
            Native.mouse_event(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0, UIntPtr.Zero);
            int n = pts.Count;
            int chunks = Math.Max(1, Math.Min(12, (int)Math.Ceiling(dur / 25.0)));
            int chunkSize = Math.Max(1, (int)Math.Ceiling((double)n / chunks));
            int emitted = 0;
            POINT lastEmit = pts[0];
            int elapsedAtEmit = 0;
            for (int i = 1; i < n; i++)
            {
                Native.SetCursorPos(pts[i].X, pts[i].Y);
                double target = (double)i / Math.Max(1, n - 1) * dur;
                int wait = (int)Math.Round(target - sw.ElapsedMilliseconds);
                if (wait > 0) Thread.Sleep(Math.Min(wait, 4));
                bool chunkEnd = ((i + 1) % chunkSize == 0) || i == n - 1;
                if (chunkEnd)
                {
                    int now = (int)sw.ElapsedMilliseconds;
                    Dictionary<string, object> ev = new Dictionary<string, object>();
                    ev["fromX"] = lastEmit.X; ev["fromY"] = lastEmit.Y; ev["toX"] = pts[i].X; ev["toY"] = pts[i].Y;
                    ev["durationMs"] = Math.Max(16, Math.Min(400, now - elapsedAtEmit + 20));
                    EmitCursor("glide", ev);
                    lastEmit = pts[i]; elapsedAtEmit = now; emitted++;
                }
            }
            Native.SetCursorPos(pts[n - 1].X, pts[n - 1].Y);
            Thread.Sleep(2);
            Native.mouse_event(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0, UIntPtr.Zero);
            Thread.Sleep(2);
            info["points"] = n; info["ms"] = (int)sw.ElapsedMilliseconds; info["events"] = emitted;
            return info;
        }

        private static Dictionary<string, object> Draw(Dictionary<string, object> args)
        {
            object[] shapes = Arr(args, "shapes");
            Stopwatch sw = Stopwatch.StartNew();
            int paths = 0, labels = 0;
            for (int si = 0; si < shapes.Length; si++)
            {
                Dictionary<string, object> op = shapes[si] as Dictionary<string, object>;
                if (op == null) continue;
                string kind = Str(op, "kind", "");
                if (kind == "label")
                {
                    string label = Snippet(Str(op, "text", ""), 80);
                    if (label.Length == 0) continue;
                    int dur = Math.Max(300, Math.Min(4000, Int(op, "durationMs", 1600)));
                    Dictionary<string, object> ev = new Dictionary<string, object>();
                    ev["x"] = Int(op, "x", 0); ev["y"] = Int(op, "y", 0);
                    ev["text"] = label; ev["durationMs"] = dur;
                    EmitCursor("label", ev);
                    labels++;
                    continue;
                }
                if (kind == "path")
                {
                    object[] rawPts = Arr(op, "points");
                    List<POINT> pts = new List<POINT>();
                    foreach (object o in rawPts)
                    {
                        Dictionary<string, object> pd = o as Dictionary<string, object>;
                        if (pd == null) continue;
                        POINT q = new POINT();
                        q.X = Int(pd, "x", 0); q.Y = Int(pd, "y", 0);
                        pts.Add(q);
                    }
                    if (pts.Count < 2) continue;
                    DrawPath(pts, Bool(op, "closed", false), Int(op, "durationMs", 80));
                    paths++;
                    Thread.Sleep(2);
                }
            }
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["paths"] = paths; res["labels"] = labels; res["ms"] = (int)sw.ElapsedMilliseconds;
            return res;
        }

        // ---------- canvas detection (Paint): largest near-white block inside the foreground window ----------

        private static Dictionary<string, object> Canvas(Dictionary<string, object> args)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["found"] = false; res["x"] = 0; res["y"] = 0; res["w"] = 0; res["h"] = 0;
            IntPtr hwnd = args.ContainsKey("hwnd") && args["hwnd"] != null
                ? new IntPtr(Convert.ToInt64(args["hwnd"]))
                : Native.GetForegroundWindow();
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return res;
            RECT cr;
            if (!Native.GetClientRect(hwnd, out cr)) return res;
            POINT tl = new POINT(); tl.X = 0; tl.Y = 0;
            if (!Native.ClientToScreen(hwnd, ref tl)) return res;
            int cw = cr.Right - cr.Left, ch = cr.Bottom - cr.Top;
            if (cw < 80 || ch < 80) return res;
            const int STEP = 2;
            int nCols = (cw + STEP - 1) / STEP, nRows = (ch + STEP - 1) / STEP;
            int[] colCount = new int[nCols];
            int[] rowCount = new int[nRows];
            using (Bitmap bmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb))
            {
                using (Graphics gfx = Graphics.FromImage(bmp))
                {
                    gfx.CopyFromScreen(tl.X, tl.Y, 0, 0, new Size(cw, ch), CopyPixelOperation.SourceCopy);
                }
                for (int sy = 0; sy < nRows; sy++)
                {
                    int y = sy * STEP;
                    for (int sx = 0; sx < nCols; sx++)
                    {
                        int x = sx * STEP;
                        Color c = bmp.GetPixel(x, y);
                        if (c.R >= 242 && c.G >= 242 && c.B >= 242) { colCount[sx]++; rowCount[sy]++; }
                    }
                }
            }
            // A canvas column is mostly white down its height; a canvas row is mostly white across its width.
            bool[] colOk = new bool[nCols];
            bool[] rowOk = new bool[nRows];
            for (int i = 0; i < nCols; i++) colOk[i] = colCount[i] >= nRows * 0.35;
            for (int i = 0; i < nRows; i++) rowOk[i] = rowCount[i] >= nCols * 0.25;
            int bx = 0, bw = 0, by = 0, bh = 0;
            int runStart = -1;
            for (int i = 0; i <= nCols; i++)
            {
                bool on = i < nCols && colOk[i];
                if (on && runStart < 0) runStart = i;
                if (!on && runStart >= 0) { if (i - runStart > bw) { bw = i - runStart; bx = runStart; } runStart = -1; }
            }
            runStart = -1;
            for (int i = 0; i <= nRows; i++)
            {
                bool on = i < nRows && rowOk[i];
                if (on && runStart < 0) runStart = i;
                if (!on && runStart >= 0) { if (i - runStart > bh) { bh = i - runStart; by = runStart; } runStart = -1; }
            }
            int px = bx * STEP, py = by * STEP, pw = bw * STEP, ph = bh * STEP;
            // Keep the detected block inside the window and away from the very edges (window chrome).
            if (pw < 120 || ph < 120) return res;
            res["found"] = true;
            res["x"] = tl.X + px; res["y"] = tl.Y + py; res["w"] = pw; res["h"] = ph;
            res["screenW"] = cw; res["screenH"] = ch;
            return res;
        }

        // ---------- clipboard image (paste a rendered picture into Paint) ----------

        private static Dictionary<string, object> ClipboardImage(Dictionary<string, object> args)
        {
            string path = Str(args, "path", "");
            if (path.Length == 0 || !File.Exists(path)) throw new Exception("Image file not found");
            Dictionary<string, object> res = new Dictionary<string, object>();
            using (Bitmap bmp = new Bitmap(path))
            {
                int lastErr = 0;
                for (int i = 0; i < 8; i++)
                {
                    try
                    {
                        Clipboard.SetImage(bmp);
                        res["ok"] = true;
                        res["w"] = bmp.Width; res["h"] = bmp.Height;
                        return res;
                    }
                    catch (Exception ex)
                    {
                        lastErr = Marshal.GetHRForException(ex);
                        Thread.Sleep(60);
                    }
                }
                throw new Exception("Clipboard is busy (0x" + lastErr.ToString("X8") + ")");
            }
        }

        // ---------- launching apps, files, folders and URLs ----------

        private class LaunchEntry
        {
            public string Name;
            public string Path;
        }

        private static readonly object LaunchLock = new object();
        private static List<LaunchEntry> shortcutCache = null;
        private static List<LaunchEntry> appsFolderCache = null;
        private static readonly Dictionary<string, string[]> OpenAliases = BuildOpenAliases();

        private static Dictionary<string, string[]> BuildOpenAliases()
        {
            Dictionary<string, string[]> d = new Dictionary<string, string[]>();
            d["notepad"] = new string[] { "notepad.exe" };
            d["notepad++"] = new string[] { "notepad++.exe", "Notepad++" };
            d["calculator"] = new string[] { "calc.exe", "Calculator" };
            d["calc"] = new string[] { "calc.exe", "Calculator" };
            d["paint"] = new string[] { "mspaint.exe", "Paint" };
            d["mspaint"] = new string[] { "mspaint.exe", "Paint" };
            d["ms paint"] = new string[] { "mspaint.exe", "Paint" };
            d["microsoft paint"] = new string[] { "mspaint.exe", "Paint" };
            d["wordpad"] = new string[] { "write.exe", "WordPad" };
            d["chrome"] = new string[] { "chrome.exe", "Google Chrome" };
            d["google chrome"] = new string[] { "chrome.exe", "Google Chrome" };
            d["edge"] = new string[] { "msedge.exe", "Microsoft Edge" };
            d["microsoft edge"] = new string[] { "msedge.exe", "Microsoft Edge" };
            d["firefox"] = new string[] { "firefox.exe", "Firefox" };
            d["mozilla firefox"] = new string[] { "firefox.exe", "Firefox" };
            d["brave"] = new string[] { "brave.exe", "Brave" };
            d["brave browser"] = new string[] { "brave.exe", "Brave" };
            d["opera"] = new string[] { "opera.exe", "Opera" };
            d["explorer"] = new string[] { "explorer.exe" };
            d["file explorer"] = new string[] { "explorer.exe" };
            d["files"] = new string[] { "explorer.exe" };
            d["file manager"] = new string[] { "explorer.exe" };
            d["this pc"] = new string[] { "explorer.exe" };
            d["cmd"] = new string[] { "cmd.exe" };
            d["command prompt"] = new string[] { "cmd.exe" };
            d["powershell"] = new string[] { "powershell.exe" };
            d["windows powershell"] = new string[] { "powershell.exe" };
            d["terminal"] = new string[] { "wt.exe", "Windows Terminal" };
            d["windows terminal"] = new string[] { "wt.exe", "Windows Terminal" };
            d["wt"] = new string[] { "wt.exe", "Windows Terminal" };
            d["task manager"] = new string[] { "taskmgr.exe" };
            d["taskmgr"] = new string[] { "taskmgr.exe" };
            d["control panel"] = new string[] { "control.exe" };
            d["control"] = new string[] { "control.exe" };
            d["settings"] = new string[] { "ms-settings:", "Settings" };
            d["windows settings"] = new string[] { "ms-settings:", "Settings" };
            d["snipping tool"] = new string[] { "SnippingTool.exe", "Snipping Tool" };
            d["snip"] = new string[] { "SnippingTool.exe", "Snipping Tool" };
            d["snip and sketch"] = new string[] { "SnippingTool.exe", "Snipping Tool" };
            d["vs code"] = new string[] { "Code.exe", "Visual Studio Code" };
            d["vscode"] = new string[] { "Code.exe", "Visual Studio Code" };
            d["visual studio code"] = new string[] { "Code.exe", "Visual Studio Code" };
            d["regedit"] = new string[] { "regedit.exe" };
            d["registry editor"] = new string[] { "regedit.exe" };
            d["device manager"] = new string[] { "devmgmt.msc" };
            d["disk management"] = new string[] { "diskmgmt.msc" };
            d["services"] = new string[] { "services.msc" };
            d["event viewer"] = new string[] { "eventvwr.msc" };
            d["system information"] = new string[] { "msinfo32.exe" };
            d["resource monitor"] = new string[] { "resmon.exe" };
            d["character map"] = new string[] { "charmap.exe" };
            d["on-screen keyboard"] = new string[] { "osk.exe" };
            d["magnifier"] = new string[] { "Magnify.exe" };
            d["windows security"] = new string[] { "windowsdefender:", "Windows Security" };
            d["security"] = new string[] { "windowsdefender:", "Windows Security" };
            d["defender"] = new string[] { "windowsdefender:", "Windows Security" };
            d["store"] = new string[] { "Microsoft Store" };
            d["microsoft store"] = new string[] { "Microsoft Store" };
            d["word"] = new string[] { "Microsoft Word", "Word" };
            d["microsoft word"] = new string[] { "Microsoft Word", "Word" };
            d["excel"] = new string[] { "Microsoft Excel", "Excel" };
            d["microsoft excel"] = new string[] { "Microsoft Excel", "Excel" };
            d["powerpoint"] = new string[] { "Microsoft PowerPoint", "PowerPoint" };
            d["outlook"] = new string[] { "Microsoft Outlook", "Outlook" };
            d["onenote"] = new string[] { "OneNote" };
            d["teams"] = new string[] { "Microsoft Teams", "Teams" };
            d["microsoft teams"] = new string[] { "Microsoft Teams", "Teams" };
            d["spotify"] = new string[] { "Spotify" };
            d["discord"] = new string[] { "Discord" };
            d["slack"] = new string[] { "Slack" };
            d["zoom"] = new string[] { "Zoom" };
            d["steam"] = new string[] { "Steam" };
            d["vlc"] = new string[] { "vlc.exe", "VLC media player" };
            d["obs"] = new string[] { "obs64.exe", "OBS Studio" };
            d["obs studio"] = new string[] { "obs64.exe", "OBS Studio" };
            d["photos"] = new string[] { "Photos" };
            d["camera"] = new string[] { "Camera" };
            d["clock"] = new string[] { "Clock" };
            d["alarm"] = new string[] { "Clock" };
            d["alarms"] = new string[] { "Clock" };
            d["alarm clock"] = new string[] { "Clock" };
            d["timer"] = new string[] { "Clock" };
            d["timers"] = new string[] { "Clock" };
            d["stopwatch"] = new string[] { "Clock" };
            d["world clock"] = new string[] { "Clock" };
            d["calendar"] = new string[] { "Calendar" };
            d["mail"] = new string[] { "Mail", "Outlook" };
            d["xbox"] = new string[] { "Xbox" };
            d["media player"] = new string[] { "Media Player" };
            d["movies"] = new string[] { "Movies & TV" };
            d["movies & tv"] = new string[] { "Movies & TV" };
            d["sticky notes"] = new string[] { "Sticky Notes" };
            d["sound recorder"] = new string[] { "Sound Recorder" };
            d["voice recorder"] = new string[] { "Sound Recorder" };
            d["todo"] = new string[] { "Microsoft To Do" };
            d["to do"] = new string[] { "Microsoft To Do" };
            d["to-do"] = new string[] { "Microsoft To Do" };
            d["telegram"] = new string[] { "Telegram Desktop", "Telegram" };
            d["epic games"] = new string[] { "Epic Games Launcher" };
            d["epic games launcher"] = new string[] { "Epic Games Launcher" };
            d["epic"] = new string[] { "Epic Games Launcher" };
            d["docker"] = new string[] { "Docker Desktop" };
            d["docker desktop"] = new string[] { "Docker Desktop" };
            d["solitaire"] = new string[] { "Solitaire & Casual Games" };
            d["github"] = new string[] { "GitHub" };
            d["whatsapp"] = new string[] { "WhatsApp" };
            d["capcut"] = new string[] { "CapCut" };
            d["anydesk"] = new string[] { "AnyDesk" };
            d["teamviewer"] = new string[] { "TeamViewer" };
            d["zip"] = new string[] { "7-Zip File Manager" };
            d["7zip"] = new string[] { "7-Zip File Manager" };
            d["7-zip"] = new string[] { "7-Zip File Manager" };
            d["winrar"] = new string[] { "WinRAR" };
            return d;
        }

        private static string Unquote(string s)
        {
            if (s == null) return "";
            s = s.Trim();
            if (s.Length >= 2)
            {
                char a = s[0], b = s[s.Length - 1];
                if ((a == '"' && b == '"') || (a == '\'' && b == '\'')) s = s.Substring(1, s.Length - 2).Trim();
            }
            return s;
        }

        private static bool EndsWithIgnoreCase(string s, string suffix)
        {
            return s.Length >= suffix.Length && string.Compare(s, s.Length - suffix.Length, suffix, 0, suffix.Length, StringComparison.OrdinalIgnoreCase) == 0;
        }

        private static bool IsScheme(string s)
        {
            if (string.IsNullOrEmpty(s)) return false;
            int i = s.IndexOf(':');
            if (i <= 1) return false; // a single letter before ':' is a drive, not a scheme
            for (int k = 0; k < i; k++)
            {
                char c = s[k];
                if (k == 0) { if (!char.IsLetter(c)) return false; }
                else if (!char.IsLetterOrDigit(c) && c != '+' && c != '-' && c != '.') return false;
            }
            return true;
        }

        private static readonly Regex BareDomainRe = new Regex(
            @"^(www\.)?[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.(com|org|net|edu|gov|mil|int|io|ai|dev|app|co|me|tv|info|biz|xyz|site|online|store|tech|cloud|page|link|uk|de|fr|es|it|nl|be|ch|at|se|no|dk|fi|pl|ru|ua|jp|kr|cn|hk|tw|sg|in|au|nz|ca|mx|br|ar|cl|za|ie|pt|cz|gr|tr|il|ae|sa)(\.[a-z]{2})?(:\d+)?(/\S*)?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private static string NormalizeName(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = new StringBuilder();
            bool gap = false;
            for (int i = 0; i < s.Length; i++)
            {
                char c = char.ToLowerInvariant(s[i]);
                if (char.IsLetterOrDigit(c))
                {
                    if (gap && sb.Length > 0) sb.Append(' ');
                    sb.Append(c);
                    gap = false;
                }
                else
                {
                    gap = true;
                }
            }
            return sb.ToString();
        }

        private static string StripVendor(string norm)
        {
            if (norm.Length == 0) return norm;
            string[] words = norm.Split(' ');
            List<string> keep = new List<string>();
            for (int i = 0; i < words.Length; i++)
            {
                string w = words[i];
                if (w == "microsoft" || w == "google" || w == "windows" || w == "classic" || w == "the" || w == "app" || w == "apps" || w == "x64" || w == "x86") continue;
                keep.Add(w);
            }
            return string.Join(" ", keep.ToArray());
        }

        private static bool IsJunkName(string raw)
        {
            string n = NormalizeName(raw);
            if (n.Length == 0) return true;
            string padded = " " + n + " ";
            string[] junk = new string[] { "uninstall", "readme", "help", "website", "documentation", "release notes", "whats new", "license", "manual", "support", "feedback", "homepage", "upgrade", "check for updates" };
            for (int i = 0; i < junk.Length; i++) if (padded.IndexOf(" " + junk[i] + " ") >= 0) return true;
            return false;
        }

        private static int ScoreName(string candidateRaw, string queryRaw)
        {
            string c = NormalizeName(candidateRaw);
            string q = NormalizeName(queryRaw);
            if (c.Length == 0 || q.Length == 0) return 0;
            if (c == q) return 100;
            string cs = StripVendor(c);
            string qs = StripVendor(q);
            if (cs.Length > 0 && cs == qs) return 96;
            if (cs.StartsWith(qs + " ")) return 88;
            if (c.StartsWith(q + " ")) return 86;
            if ((" " + c + " ").IndexOf(" " + q + " ") >= 0) return 80;
            if (qs.Length > 0 && cs.StartsWith(qs)) return 74;
            if (q.Length >= 4 && qs.Length >= 3 && cs.IndexOf(qs) >= 0) return 66;
            return 0;
        }

        private static void CollectShortcutFiles(string root, List<LaunchEntry> list, ref int budget, HashSet<string> seen)
        {
            if (string.IsNullOrEmpty(root) || budget <= 0) return;
            Stack<string> stack = new Stack<string>();
            stack.Push(root);
            while (stack.Count > 0 && budget > 0)
            {
                string dir = stack.Pop();
                try
                {
                    string[] subs = Directory.GetDirectories(dir);
                    for (int i = 0; i < subs.Length; i++) stack.Push(subs[i]);
                }
                catch { }
                try
                {
                    string[] files = Directory.GetFiles(dir);
                    for (int i = 0; i < files.Length && budget > 0; i++)
                    {
                        string ext = Path.GetExtension(files[i]).ToLowerInvariant();
                        if (ext != ".lnk" && ext != ".url" && ext != ".appref-ms") continue;
                        string full = files[i];
                        if (!seen.Add(full.ToLowerInvariant())) continue;
                        LaunchEntry e = new LaunchEntry();
                        e.Name = Path.GetFileNameWithoutExtension(full);
                        e.Path = full;
                        if (e.Name.Length == 0) continue;
                        list.Add(e);
                        budget--;
                    }
                }
                catch { }
            }
        }

        private static List<LaunchEntry> GetShortcuts()
        {
            lock (LaunchLock)
            {
                if (shortcutCache != null) return shortcutCache;
                List<LaunchEntry> list = new List<LaunchEntry>();
                HashSet<string> seen = new HashSet<string>();
                int budget = 4000;
                string startMenu = Environment.GetFolderPath(Environment.SpecialFolder.StartMenu);
                string commonStart = Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms);
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                string commonDesktop = Environment.GetFolderPath(Environment.SpecialFolder.CommonDesktopDirectory);
                if (!string.IsNullOrEmpty(startMenu)) CollectShortcutFiles(Path.Combine(startMenu, "Programs"), list, ref budget, seen);
                if (!string.IsNullOrEmpty(commonStart)) CollectShortcutFiles(commonStart, list, ref budget, seen);
                else
                {
                    string commonMenu = Environment.GetFolderPath(Environment.SpecialFolder.CommonStartMenu);
                    if (!string.IsNullOrEmpty(commonMenu)) CollectShortcutFiles(Path.Combine(commonMenu, "Programs"), list, ref budget, seen);
                }
                if (!string.IsNullOrEmpty(desktop)) CollectShortcutFiles(desktop, list, ref budget, seen);
                if (!string.IsNullOrEmpty(commonDesktop)) CollectShortcutFiles(commonDesktop, list, ref budget, seen);
                shortcutCache = list;
                return list;
            }
        }

        private static List<LaunchEntry> GetAppsFolder()
        {
            lock (LaunchLock)
            {
                if (appsFolderCache != null) return appsFolderCache;
                List<LaunchEntry> list = new List<LaunchEntry>();
                try
                {
                    Type shellType = Type.GetTypeFromProgID("Shell.Application");
                    if (shellType != null)
                    {
                        object shell = Activator.CreateInstance(shellType);
                        object ns = shellType.InvokeMember("Namespace", BindingFlags.InvokeMethod, null, shell, new object[] { "shell:AppsFolder" });
                        if (ns != null)
                        {
                            object items = ns.GetType().InvokeMember("Items", BindingFlags.InvokeMethod, null, ns, null);
                            System.Collections.IEnumerable en = items as System.Collections.IEnumerable;
                            if (en != null)
                            {
                                foreach (object item in en)
                                {
                                    if (list.Count >= 800) break;
                                    try
                                    {
                                        Type it = item.GetType();
                                        string name = Convert.ToString(it.InvokeMember("Name", BindingFlags.GetProperty, null, item, null));
                                        string path = Convert.ToString(it.InvokeMember("Path", BindingFlags.GetProperty, null, item, null));
                                        if (!string.IsNullOrEmpty(name) && !string.IsNullOrEmpty(path))
                                        {
                                            LaunchEntry e = new LaunchEntry();
                                            e.Name = name.Trim();
                                            e.Path = path.Trim();
                                            list.Add(e);
                                        }
                                    }
                                    catch { }
                                }
                            }
                        }
                    }
                }
                catch { }
                appsFolderCache = list;
                return list;
            }
        }

        private static LaunchEntry BestEntry(List<LaunchEntry> list, string query, out int bestScore)
        {
            bestScore = 0;
            LaunchEntry best = null;
            if (list == null) return null;
            for (int i = 0; i < list.Count; i++)
            {
                LaunchEntry e = list[i];
                int s = ScoreName(e.Name, query);
                if (s < 60) continue;
                if (s < 100 && IsJunkName(e.Name)) continue;
                bool better = false;
                if (best == null) better = true;
                else if (s > bestScore) better = true;
                else if (s == bestScore)
                {
                    if (e.Name.Length != best.Name.Length) better = e.Name.Length < best.Name.Length;
                    else better = string.Compare(e.Name, best.Name, StringComparison.OrdinalIgnoreCase) < 0;
                }
                if (better) { best = e; bestScore = s; }
            }
            return best;
        }

        private static bool TryStartShell(string fileName)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(fileName);
                psi.UseShellExecute = true;
                Process.Start(psi);
                return true;
            }
            catch { return false; }
        }

        private static bool TryStartExplorer(string arguments)
        {
            try
            {
                // CreateProcess directly (explorer.exe handles its own args): returns immediately, unlike ShellExecute.
                ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", "\"" + arguments.Replace("\"", "") + "\"");
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.WindowStyle = ProcessWindowStyle.Hidden;
                Process.Start(psi);
                return true;
            }
            catch { return false; }
        }

        private static bool LaunchAppsFolder(string aumid)
        {
            if (string.IsNullOrEmpty(aumid)) return false;
            if (File.Exists(aumid)) return TryStartShell(aumid);
            // Store / UWP apps: prefer the shell's own activation API, then fall back to the AppsFolder shell path.
            if (aumid.IndexOf('!') > 0)
            {
                try
                {
                    IApplicationActivationManager aam = (IApplicationActivationManager)new ApplicationActivationManager();
                    uint pid;
                    int hr = aam.ActivateApplication(aumid, "", 0, out pid);
                    if (hr >= 0) return true;
                }
                catch { }
            }
            return TryStartExplorer("shell:AppsFolder\\" + aumid);
        }

        private static string AppPathLookup(string exeName)
        {
            string[] subs = new string[]
            {
                @"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exeName,
                @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\" + exeName
            };
            RegistryKey[] hives = new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine };
            for (int h = 0; h < hives.Length; h++)
            {
                for (int i = 0; i < subs.Length; i++)
                {
                    try
                    {
                        using (RegistryKey k = hives[h].OpenSubKey(subs[i]))
                        {
                            if (k == null) continue;
                            string v = k.GetValue("") as string;
                            if (string.IsNullOrEmpty(v)) continue;
                            v = Environment.ExpandEnvironmentVariables(v.Trim().Trim('"'));
                            if (File.Exists(v)) return v;
                        }
                    }
                    catch { }
                }
            }
            return null;
        }

        private static string ProbeKnownExe(string exeLower)
        {
            string[] rel;
            switch (exeLower)
            {
                case "chrome.exe": rel = new string[] { @"Google\Chrome\Application\chrome.exe" }; break;
                case "msedge.exe": rel = new string[] { @"Microsoft\Edge\Application\msedge.exe" }; break;
                case "firefox.exe": rel = new string[] { @"Mozilla Firefox\firefox.exe" }; break;
                case "brave.exe": rel = new string[] { @"BraveSoftware\Brave-Browser\Application\brave.exe" }; break;
                case "opera.exe": rel = new string[] { @"Programs\Opera\opera.exe", @"Opera\opera.exe" }; break;
                case "code.exe": rel = new string[] { @"Programs\Microsoft VS Code\Code.exe" }; break;
                case "mspaint.exe": rel = new string[] { @"Microsoft\WindowsApps\mspaint.exe" }; break;
                case "wt.exe": rel = new string[] { @"Microsoft\WindowsApps\wt.exe" }; break;
                default: return null;
            }
            string[] roots = new string[]
            {
                Environment.GetEnvironmentVariable("ProgramFiles") ?? "",
                Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "",
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
            };
            for (int r = 0; r < roots.Length; r++)
            {
                if (string.IsNullOrEmpty(roots[r])) continue;
                for (int i = 0; i < rel.Length; i++)
                {
                    try
                    {
                        string p = Path.Combine(roots[r], rel[i]);
                        if (File.Exists(p)) return p;
                    }
                    catch { }
                }
            }
            return null;
        }

        private static string ResolveExecutable(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            name = Unquote(name);
            if (name.Length == 0) return null;
            string expanded = Environment.ExpandEnvironmentVariables(name);
            if (expanded.IndexOf('\\') >= 0 || expanded.IndexOf('/') >= 0)
            {
                if (File.Exists(expanded)) return expanded;
                return null;
            }
            string file = Path.GetExtension(expanded).Length > 0 ? expanded : expanded + ".exe";
            if (EndsWithIgnoreCase(file, ".exe"))
            {
                string appPath = AppPathLookup(file);
                if (appPath != null) return appPath;
            }
            List<string> dirs = new List<string>();
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(';');
            for (int i = 0; i < parts.Length; i++)
            {
                string d = parts[i].Trim().Trim('"');
                if (d.Length > 0) dirs.Add(d);
            }
            dirs.Add(Environment.SystemDirectory);
            dirs.Add(Environment.GetFolderPath(Environment.SpecialFolder.Windows));
            dirs.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft\\WindowsApps"));
            for (int i = 0; i < dirs.Count; i++)
            {
                try
                {
                    string p = Path.Combine(dirs[i], file);
                    if (File.Exists(p)) return p;
                }
                catch { }
            }
            if (EndsWithIgnoreCase(file, ".exe")) return ProbeKnownExe(file.ToLowerInvariant());
            return null;
        }

        private static bool TryLaunchDisplayName(string display, out string resolved, out string method)
        {
            resolved = null;
            method = null;
            int ls = 0, aps = 0;
            LaunchEntry lnk = BestEntry(GetShortcuts(), display, out ls);
            LaunchEntry app = BestEntry(GetAppsFolder(), display, out aps);
            if (lnk != null && (app == null || ls >= aps))
            {
                if (TryStartShell(lnk.Path)) { resolved = lnk.Path; method = "start-menu-shortcut"; return true; }
            }
            if (app != null)
            {
                if (LaunchAppsFolder(app.Path)) { resolved = app.Path; method = "apps-folder"; return true; }
            }
            if (lnk != null)
            {
                if (TryStartShell(lnk.Path)) { resolved = lnk.Path; method = "start-menu-shortcut"; return true; }
            }
            return false;
        }

        private static bool TryLaunchAliasCandidate(string candidate, out string resolved, out string method)
        {
            resolved = null;
            method = null;
            if (IsScheme(candidate))
            {
                if (TryStartShell(candidate) || TryStartExplorer(candidate)) { resolved = candidate; method = "alias"; return true; }
                return false;
            }
            string ext = Path.GetExtension(candidate);
            if (ext.Length > 0 && candidate.IndexOf(' ') < 0)
            {
                string exe = ResolveExecutable(candidate);
                if (exe != null && TryStartShell(exe)) { resolved = exe; method = "alias"; return true; }
                return false;
            }
            return TryLaunchDisplayName(candidate, out resolved, out method);
        }

        // ---------- bringing the launched window to the foreground ----------

        private static HashSet<long> openBeforeWins = new HashSet<long>();
        private static long openBeforeFg = 0;
        private static int openWatchTick = 0;
        private static bool openByShell = false;

        private static HashSet<long> VisibleTopWindows()
        {
            HashSet<long> set = new HashSet<long>();
            Native.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (Native.IsWindowVisible(hwnd)) set.Add(hwnd.ToInt64());
                return true;
            }, IntPtr.Zero);
            return set;
        }

        private static void BeginLaunchWatch(string target)
        {
            openBeforeWins = VisibleTopWindows();
            IntPtr fg = Native.GetForegroundWindow();
            openBeforeFg = fg != IntPtr.Zero ? fg.ToInt64() : 0;
            openWatchTick = Environment.TickCount;
            // URLs, files and folders are handed to the shell/browser, which raises its own window.
            openByShell = IsScheme(target) || BareDomainRe.IsMatch(target) || target.IndexOf('\\') >= 0 || target.IndexOf('/') >= 0 || File.Exists(target) || Directory.Exists(target);
        }

        private static string ProcNameOfPid(uint pid)
        {
            try { return Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant(); }
            catch { return ""; }
        }

        private static bool IsUsableForeground(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || !Native.IsWindow(hwnd)) return false;
            uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
            if ((int)pid == myPid || ignorePids.Contains((int)pid)) return false;
            string p = ProcNameOfPid(pid);
            if (p == "opensee" || p == "electron") return false;
            StringBuilder cls = new StringBuilder(128);
            try { Native.GetClassName(hwnd, cls, 128); } catch { }
            string c = cls.ToString();
            if (c == "Shell_TrayWnd" || c == "Progman" || c == "WorkerW" || c == "ForegroundStaging") return false;
            return true;
        }

        // The largest visible top-level window that did not exist before the launch (ignores tool windows,
        // cloaked UWP ghosts, shell chrome and openSee itself).
        private static IntPtr FindNewLaunchedWindow()
        {
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            Native.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                try
                {
                    if (openBeforeWins.Contains(hwnd.ToInt64())) return true;
                    if (!Native.IsWindowVisible(hwnd) || Native.IsIconic(hwnd)) return true;
                    int cloaked = 0;
                    if (Native.DwmGetWindowAttribute(hwnd, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
                    int len = Native.GetWindowTextLength(hwnd);
                    if (len <= 0) return true;
                    uint pid; Native.GetWindowThreadProcessId(hwnd, out pid);
                    if ((int)pid == myPid || ignorePids.Contains((int)pid)) return true;
                    string p = ProcNameOfPid(pid);
                    if (p == "opensee" || p == "electron") return true;
                    StringBuilder cls = new StringBuilder(128);
                    try { Native.GetClassName(hwnd, cls, 128); } catch { }
                    string c = cls.ToString();
                    if (c == "Shell_TrayWnd" || c == "Progman" || c == "WorkerW" || c == "Windows.UI.Core.CoreWindow" || c == "ApplicationManager_ImmersiveShellWindow" || c == "MultitaskingViewFrame" || c == "ForegroundStaging" || c == "XamlExplorerHostIslandWindow" || c == "SysShadow") return true;
                    RECT r;
                    if (!Native.GetWindowRect(hwnd, out r)) return true;
                    long w = r.Right - r.Left, h = r.Bottom - r.Top;
                    if (w < 120 || h < 80) return true;
                    if (w * h > bestArea) { bestArea = w * h; best = hwnd; }
                }
                catch { }
                return true;
            }, IntPtr.Zero);
            return best;
        }

        // The app may already have been in front before the request; treat that as success after a short wait.
        private static bool ForegroundMatches(string target, string resolved)
        {
            IntPtr fg = Native.GetForegroundWindow();
            if (fg == IntPtr.Zero) return false;
            uint pid; Native.GetWindowThreadProcessId(fg, out pid);
            string p = ProcNameOfPid(pid);
            if (!string.IsNullOrEmpty(resolved) && EndsWithIgnoreCase(resolved, ".exe"))
            {
                string baseName = Path.GetFileNameWithoutExtension(resolved).ToLowerInvariant();
                if (baseName.Length > 0 && p == baseName) return true;
            }
            StringBuilder sb = new StringBuilder(512);
            Native.GetWindowText(fg, sb, 512);
            string title = sb.ToString();
            if (title.Length > 0 && ScoreName(title, target) >= 80) return true;
            if (!string.IsNullOrEmpty(resolved) && resolved.IndexOf('!') < 0 && resolved.IndexOf(':') < 0 && title.Length > 0 && ScoreName(title, resolved) >= 80) return true;
            return false;
        }

        /// <summary>
        /// Bring the freshly launched window to the foreground ourselves: Windows often opens new apps behind
        /// the current window when they are started from a background helper. Returns how it was activated.
        /// </summary>
        private static string ActivateLaunched(string target, string resolved)
        {
            DateTime start = DateTime.UtcNow;
            while ((DateTime.UtcNow - start).TotalMilliseconds < 3400)
            {
                IntPtr fg = Native.GetForegroundWindow();
                if (IsUsableForeground(fg) && fg.ToInt64() != openBeforeFg) return "foreground";
                IntPtr cand = FindNewLaunchedWindow();
                if (cand != IntPtr.Zero)
                {
                    for (int attempt = 0; attempt < 3; attempt++)
                    {
                        ForceForeground(cand);
                        Thread.Sleep(40);
                        if (Native.GetForegroundWindow() == cand) return "focused";
                        Thread.Sleep(40);
                    }
                }
                int elapsed = unchecked(Environment.TickCount - openWatchTick);
                if (openByShell && elapsed > 450) return "shell";
                if (elapsed > 800 && ForegroundMatches(target, resolved)) return "already";
                Thread.Sleep(30);
            }
            IntPtr last = FindNewLaunchedWindow();
            if (last != IntPtr.Zero)
            {
                ForceForeground(last);
                Thread.Sleep(45);
                if (Native.GetForegroundWindow() == last) return "focused";
            }
            return null;
        }

        private static Dictionary<string, object> OpenResult(string target, string method, string resolved)
        {
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["opened"] = target;
            res["method"] = method;
            if (!string.IsNullOrEmpty(resolved)) res["resolved"] = resolved;
            string how = ActivateLaunched(target, resolved);
            if (how != null) res["activated"] = how;
            return res;
        }

        private static Dictionary<string, object> OpenTarget(Dictionary<string, object> args)
        {
            string target = Unquote(Str(args, "target", ""));
            if (target.Length == 0) throw new Exception("Nothing to open");
            BeginLaunchWatch(target);
            string expanded = Environment.ExpandEnvironmentVariables(target);
            string resolved = null, method = null;

            // 1. URLs and shell schemes (https://, mailto:, ms-settings:, shell:, ...).
            if (IsScheme(target))
            {
                if (TryStartShell(target) || (target.StartsWith("shell:", StringComparison.OrdinalIgnoreCase) && TryStartExplorer(target)))
                    return OpenResult(target, "url", target);
                throw new Exception("Could not open " + target);
            }
            // Bare domains like "github.com" open in the default browser.
            if (BareDomainRe.IsMatch(target))
            {
                string url = "https://" + target;
                if (TryStartShell(url)) return OpenResult(target, "url", url);
            }
            // 2. Existing files, folders and shortcuts.
            if (File.Exists(expanded) || Directory.Exists(expanded))
            {
                if (TryStartShell(expanded)) return OpenResult(target, "path", expanded);
                throw new Exception("Could not open " + expanded);
            }
            bool looksLikePath = target.IndexOf('\\') >= 0 || target.IndexOf('/') >= 0 || target.StartsWith(".");
            if (looksLikePath)
            {
                // Still allow shell: style paths and .lnk files that exist relative to the helper, otherwise report cleanly.
                throw new Exception("File or folder not found: " + target);
            }
            // 3. Common app aliases and built-ins (chrome, calculator, paint, notepad, settings, ...).
            string aliasKey = NormalizeName(target);
            if (aliasKey.EndsWith(" application")) aliasKey = aliasKey.Substring(0, aliasKey.Length - 12).Trim();
            if (aliasKey.EndsWith(" app")) aliasKey = aliasKey.Substring(0, aliasKey.Length - 4).Trim();
            string[] candidates;
            if (aliasKey.Length > 0 && OpenAliases.TryGetValue(aliasKey, out candidates))
            {
                for (int i = 0; i < candidates.Length; i++)
                {
                    if (TryLaunchAliasCandidate(candidates[i], out resolved, out method))
                        return OpenResult(target, method, resolved);
                }
            }
            // 3b. Direct executable / system command names (notepad.exe, devmgmt.msc, ...).
            string targetExt = Path.GetExtension(target);
            if (targetExt.Length > 0 && targetExt.IndexOf(' ') < 0)
            {
                string exe = ResolveExecutable(target);
                if (exe != null && TryStartShell(exe)) return OpenResult(target, "alias", exe);
            }
            // 4. Search Start Menu shortcuts, desktop shortcuts and shell:AppsFolder (Store / UWP apps).
            if (TryLaunchDisplayName(target, out resolved, out method))
                return OpenResult(target, method, resolved);
            // Nothing matched: report cleanly instead of typing into Start/Search (which opens web search for junk names).
            throw new Exception("Could not find an app named \"" + target + "\". Try its exact Start Menu name, a full path, or a URL.");
        }
    }
}
