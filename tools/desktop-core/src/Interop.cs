// chatcoder desktop-core: resident Windows desktop-control kernel.
//
// DESIGN NOTES (why this shape):
//   * One long-lived process, one named-pipe connection, one JSON line per request.
//     Measured on this machine: a live pipe round trip costs ~0.01 ms, while spawning a
//     fresh process costs 30 ms (C# exe) to 430 ms (PowerShell). Staying resident removes
//     the fixed per-call overhead entirely.
//   * Sensing is tiered by measured cost, cheapest first:
//       ElementFromPoint        ~2.5 ms   -> "what is under this pixel?"
//       CacheRequest + FindAll  ~53 ms    -> full element list with geometry
//       screenshot              ~110 ms   -> last resort for self-drawn UIs
//     CacheRequest matters: reading properties one by one costs one cross-process COM
//     call per property, which measured 1037 ms for 600 nodes versus 360 ms batched.
//   * Input goes through SendInput with KEYEVENTF_UNICODE so CJK text is delivered
//     literally, never via the clipboard.
//
// SAFETY CONTRACT:
//   * The process accepts exactly one argument ("serve"). Any other argument exits
//     immediately. This process never launches itself or any other process.
//   * Typing/clicking is refused unless the target window can be resolved AND proven to
//     be foreground (callers may opt out per-call, but the check is on by default).
//
// COMPATIBILITY: compiled with the .NET Framework csc.exe in C# 5 syntax, so the same
// source builds on a stock Windows box with no SDK installed.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace DesktopCore
{
    internal static class Native
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int i);
        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
        // 旧系统 / 清单未生效时的兜底：至少让坐标是物理像素（System-Aware 在单显示器上与 PMv2 等价）
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
        // 前台锁定（SetForegroundWindow 被系统静默拒绝）的标准解法需要这三个 API
        [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr h);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint attach, uint attachTo, bool fAttach);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
        [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
        [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong32(IntPtr hWnd, int nIndex);
        [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern IntPtr GetWindowLongPtr64(IntPtr hWnd, int nIndex);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);
        public const uint GA_ROOT = 2;
        public const uint GA_ROOTOWNER = 3;
        public const uint GW_OWNER = 4;
        public const int GWL_STYLE = -16;
        public const uint WS_POPUP = 0x80000000;

        public static long GetWindowStyle(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return 0;
            try
            {
                if (IntPtr.Size == 8) return GetWindowLongPtr64(hwnd, GWL_STYLE).ToInt64();
                return GetWindowLong32(hwnd, GWL_STYLE);
            }
            catch { return 0; }
        }

        /// <summary>读取进程创建时间 FILETIME ticks，与 (HWND, PID) 组成窗口身份三元组防句柄复用。</summary>
        public static long ProcessStartTicks(uint pid)
        {
            if (pid == 0) return 0;
            IntPtr hp = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hp == IntPtr.Zero) return 0;
            try
            {
                long c, e, k, u;
                return GetProcessTimes(hp, out c, out e, out k, out u) ? c : 0;
            }
            catch { return 0; }
            finally { CloseHandle(hp); }
        }

        /// <summary>判定 candidate 是否属于 anchorRoot 对应的合法模态子窗、弹窗或系统菜单/IME 候选窗。</summary>
        public static bool IsOwnedPopupOrMenu(IntPtr candidate, IntPtr anchorRoot)
        {
            if (candidate == IntPtr.Zero) return false;
            if (anchorRoot != IntPtr.Zero && candidate == anchorRoot) return true;

            StringBuilder clsSb = new StringBuilder(64);
            GetClassNameW(candidate, clsSb, 64);
            string cls = clsSb.ToString();
            // 系统右键菜单 (#32768)、通用弹出层/IME 候选窗
            bool isSysMenu = cls == "#32768" || cls == "MSCTFIME UI" || cls == "IME"
                || cls == "ComboLBox" || cls == "PopupHost" || cls == "DropShadow";

            if (anchorRoot == IntPtr.Zero) return isSysMenu;

            IntPtr anchorTop = GetAncestor(anchorRoot, GA_ROOT);
            if (anchorTop == IntPtr.Zero) anchorTop = anchorRoot;

            uint candPid, anchorPid;
            GetWindowThreadProcessId(candidate, out candPid);
            GetWindowThreadProcessId(anchorTop, out anchorPid);

            if (isSysMenu && (candPid == anchorPid || candPid == 0)) return true;

            // 沿 GW_OWNER / GA_ROOTOWNER 归属链判断是否隶属同一目标窗口
            IntPtr cur = candidate;
            for (int depth = 0; depth < 8 && cur != IntPtr.Zero; depth++)
            {
                if (cur == anchorTop || cur == anchorRoot) return true;
                IntPtr owner = GetWindow(cur, GW_OWNER);
                if (owner == IntPtr.Zero) break;
                cur = owner;
            }
            IntPtr rootOwner = GetAncestor(candidate, GA_ROOTOWNER);
            if (rootOwner != IntPtr.Zero && (rootOwner == anchorTop || rootOwner == anchorRoot)) return true;

            // 同进程弹出窗（如无 owner 的自绘下拉/Toast/Electron 子弹窗）
            if (candPid != 0 && candPid == anchorPid)
            {
                long style = GetWindowStyle(candidate);
                if ((style & WS_POPUP) != 0) return true;
            }
            return false;
        }
        // plan-r0108-14：长文本安全剪贴板粘贴与原内容备份恢复（零 WinForms 依赖）
        [DllImport("user32.dll", SetLastError = true)] public static extern bool OpenClipboard(IntPtr hWndNewOwner);
        [DllImport("user32.dll", SetLastError = true)] public static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)] public static extern bool EmptyClipboard();
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr GetClipboardData(uint uFormat);
        [DllImport("user32.dll", SetLastError = true)] public static extern IntPtr SetClipboardData(uint uFormat, IntPtr hMem);
        [DllImport("user32.dll")] public static extern bool IsClipboardFormatAvailable(uint format);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalAlloc(uint uFlags, UIntPtr dwBytes);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalLock(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GlobalUnlock(IntPtr hMem);
        [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr GlobalFree(IntPtr hMem);
        public const uint CF_UNICODETEXT = 13;
        public const uint GMEM_MOVEABLE = 0x0002;
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
        // 光标读回：点击落点校验要读「系统实际把光标放在了哪」，而不是相信发出去的坐标
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
        // DPI 自检（plan-20261019-desktop-targeting）：进程 / 线程是否真的处于 Per-Monitor-V2，
        // 以及每块显示器的有效 DPI。感知级别不对时所有坐标都会被系统虚拟化，必须能被发现。
        [DllImport("user32.dll")] public static extern IntPtr GetThreadDpiAwarenessContext();
        [DllImport("user32.dll")] public static extern bool AreDpiAwarenessContextsEqual(IntPtr a, IntPtr b);
        [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr ctx);
        public delegate bool MonitorEnumProc(IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data);
        [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfoW(IntPtr hMon, ref MONITORINFOEX mi);
        [DllImport("shcore.dll")] public static extern int GetDpiForMonitor(IntPtr hMon, int type, out uint dx, out uint dy);
        [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
        [DllImport("user32.dll")] public static extern uint SendInput(uint n, INPUT[] p, int cb);
        [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr d, int xd, int yd, int w, int h, IntPtr s, int xs, int ys, int rop);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int w, int h);
        [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr o);
        [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr o);
        [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
        // 画面缩略采样（plan-20261019-desktop-precision）：StretchBlt + HALFTONE 一步完成「截取 + 区域平均缩小」，
        // 直接写进 DIB 内存读回像素，不经过 Bitmap 编码与文件，单次只需几毫秒，适合动作后高频轮询。
        [DllImport("gdi32.dll")]
        public static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest,
                                             IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, int rop);
        [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
        // 直接读 DIB 内存前必须刷新 GDI 批处理队列，否则可能读到尚未绘制完成的像素
        [DllImport("gdi32.dll")] public static extern bool GdiFlush();
        [DllImport("gdi32.dll")] public static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr prev);
        [DllImport("gdi32.dll")]
        public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO bmi, uint usage,
                                                     out IntPtr bits, IntPtr section, uint offset);
        public const int HALFTONE = 4;

        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth, biHeight;
            public ushort biPlanes, biBitCount;
            public uint biCompression, biSizeImage;
            public int biXPelsPerMeter, biYPelsPerMeter;
            public uint biClrUsed, biClrImportant;
        }

        // 32 位 BI_RGB 不需要调色板；结构体仍需占一个 RGBQUAD 的位置
        [StructLayout(LayoutKind.Sequential)]
        public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint bmiColors; }

        // ── 进程查询（plan-340-1705）：进程名、命令行、按 pid 枚举监听端口 ──
        // 为什么不用 System.Diagnostics.Process：它为每个 pid 打开句柄并建立进程快照，
        // 在窗口较多时（几十个不同 pid）累计让 windows op 花到 ~115 ms；下面这些 API
        // 各只做一次轻量查询，同一 op 实测降到十几毫秒。
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr h);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder name, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool IsWow64Process(IntPtr h, out bool wow64);
        [DllImport("ntdll.dll")]
        public static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PROCESS_BASIC_INFORMATION info, int len, out int ret);
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
        // TCP_TABLE_OWNER_PID_LISTENER = 5，AF_INET = 2
        [DllImport("iphlpapi.dll", SetLastError = true)]
        public static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool order, int af, int tableClass, int reserved);

        // 窗口可见边界（plan-365-1757 A6）：GetWindowRect 含 DWM 不可见调整边框
        // （Windows 10/11 上左右各约 7–8 px），按它把 CDP 的视口坐标换算回屏幕会系统性偏移。
        // DWMWA_EXTENDED_FRAME_BOUNDS 返回的是用户实际看到的矩形。
        [DllImport("dwmapi.dll")]
        public static extern int DwmGetWindowAttribute(IntPtr hwnd, int attr, out RECT rect, int size);
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

        [DllImport("dwmapi.dll",EntryPoint="DwmGetWindowAttribute")]
        private static extern int DwmGetCloak(IntPtr hwnd, int attr, out int flags, int size);
        public static bool IsCloaked(IntPtr h)
        {
            int flags;
            try { return DwmGetCloak(h, 14, out flags, 4) == 0 && flags != 0; }
            catch (DllNotFoundException) { return false; }
            catch (EntryPointNotFoundException) { return false; }
        }
        [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct MONITORINFOEX
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_BASIC_INFORMATION
        {
            public IntPtr Reserved1;
            public IntPtr PebBaseAddress;
            public IntPtr Reserved2a;
            public IntPtr Reserved2b;
            public IntPtr UniqueProcessId;
            public IntPtr Reserved3;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X, Y; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT { public int dx, dy; public uint mouseData, dwFlags, time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT { public ushort wVk, wScan; public uint dwFlags, time; public IntPtr dwExtraInfo; }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL, wParamH; }

        [StructLayout(LayoutKind.Explicit)]
        public struct INPUTUNION
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        // Sequential: on x64 the CLR pads 4 bytes after 'type', so the union lands on
        // offset 8 and sizeof(INPUT) == 40, which is what SendInput expects.
        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public uint type; public INPUTUNION u; }

        public const int SM_XVIRTUALSCREEN = 76, SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78, SM_CYVIRTUALSCREEN = 79;
        public const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
        public const uint INPUT_MOUSE = 0, INPUT_KEYBOARD = 1;
        public const uint MOUSEEVENTF_MOVE = 0x0001, MOUSEEVENTF_LEFTDOWN = 0x0002, MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008, MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020, MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_WHEEL = 0x0800, MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000, MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint KEYEVENTF_KEYUP = 0x0002, KEYEVENTF_UNICODE = 0x0004;
        public const int SW_RESTORE = 9, SW_SHOW = 5;
        public const int SRCCOPY = 0x00CC0020;
        public static readonly IntPtr PMv2 = new IntPtr(-4);
        // 进程访问：只查询镜像路径与基本信息，不用 FULL 权限（对受保护进程也更友好）
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint PROCESS_VM_READ = 0x0010;

        /// <summary>
        /// Absolute mouse coordinates must be normalized into 0..65535 across the whole
        /// virtual desktop, otherwise multi-monitor and scaled setups land in the wrong place.
        ///
        /// 映射口径（plan-20261019-desktop-targeting）：系统把 0..65535 线性映射到虚拟桌面，
        /// 像素 = nx * 宽 / 65536。要命中像素 x，取 nx = ceil(x * 65536 / 宽)，往返不丢像素；
        /// 旧写法按 65535 / (宽 - 1) 取整，在 2560 级分辨率上会有 1 像素偏差。
        /// 无论公式多准，落点都由 Input.MoveTo 读回光标位置并用 SetCursorPos 校正，这里只负责「尽量一次到位」。
        /// </summary>
        public static void Normalize(int x, int y, out int nx, out int ny)
        {
            int vx, vy, vw, vh;
            VirtualScreen(out vx, out vy, out vw, out vh);
            nx = (int)Math.Ceiling((x - vx) * 65536.0 / vw);
            ny = (int)Math.Ceiling((y - vy) * 65536.0 / vh);
            if (nx < 0) nx = 0; else if (nx > 65535) nx = 65535;
            if (ny < 0) ny = 0; else if (ny > 65535) ny = 65535;
        }

        /// <summary>虚拟桌面矩形（物理像素）；取不到时退回主屏。</summary>
        public static void VirtualScreen(out int vx, out int vy, out int vw, out int vh)
        {
            vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if (vw <= 0) vw = Math.Max(1, GetSystemMetrics(SM_CXSCREEN));
            if (vh <= 0) vh = Math.Max(1, GetSystemMetrics(SM_CYSCREEN));
        }

        /// <summary>
        /// 当前线程的 DPI 感知级别：PerMonitorV2 / PerMonitor / System / Unaware。
        /// 不是 PerMonitorV2 时，系统会把坐标按缩放比虚拟化——截图、窗口矩形、点击落点各自缩放不一致，
        /// 这正是「不同缩放比例下点击偏移」最典型的底层原因，所以必须能在运行时被检测出来。
        /// </summary>
        public static string DpiAwarenessName()
        {
            try
            {
                IntPtr ctx = GetThreadDpiAwarenessContext();
                if (AreDpiAwarenessContextsEqual(ctx, PMv2)) return "PerMonitorV2";
                int a = GetAwarenessFromDpiAwarenessContext(ctx);
                if (a == 2) return "PerMonitor";
                if (a == 1) return "System";
                return "Unaware";
            }
            catch { return "Unknown"; }
        }

        public static bool Send(INPUT[] arr)
        {
            if (Program.Interrupted || !StreamBuffer.HooksAlive || !FrameFence.Permit(arr) || Program.Interrupted) return false;
            bool ok = SendRelease(arr);
            if (!ok && FrameFence.Active != null) FrameFence.Active.Failure = "系统未完整接收输入，已停止后续动作";
            return ok;
        }

        // plan-core4-1228：中止后仅允许配对松开已经按下的键，防止鼠标拖拽或修饰键保持按下。
        public static bool SendRelease(INPUT[] arr)
        {
            if (arr == null || arr.Length == 0) return true;
            uint sent = SendInput((uint)arr.Length, arr, Marshal.SizeOf(typeof(INPUT)));
            return sent == arr.Length;
        }

        public static INPUT MouseInput(uint flags, int dx, int dy, uint data)
        {
            INPUT i = new INPUT();
            i.type = INPUT_MOUSE;
            i.u.mi.dwFlags = flags;
            i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data;
            return i;
        }

        public static INPUT KeyInput(ushort vk, ushort scan, uint flags)
        {
            INPUT i = new INPUT();
            i.type = INPUT_KEYBOARD;
            i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags;
            return i;
        }
    }

    // plan-core4-1228：整批包含多层同名字段。顶层严格取值，进程创建时间绝不能先转 double 丢失低位。
    internal static class Js
    {
        [ThreadStatic] private static string last;
        [ThreadStatic] private static Dictionary<string, object> fields;
        public static System.Web.Script.Serialization.JavaScriptSerializer Json()
        {
            return new System.Web.Script.Serialization.JavaScriptSerializer {
                MaxJsonLength = 8 * 1024 * 1024, RecursionLimit = 24
            };
        }
        public static Dictionary<string, object> Object(string s)
        {
            if (string.IsNullOrEmpty(s)) return null;
            if (object.ReferenceEquals(last, s)) return fields;
            last = null; fields = null;
            if (s.Length > 8 * 1024 * 1024) return null;
            try { fields = Json().DeserializeObject(s) as Dictionary<string, object>; }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            last = s;
            return fields;
        }
        public static object Field(string s, string key)
        {
            Dictionary<string, object> o = Object(s);
            object val;
            return o != null && o.TryGetValue(key, out val) ? val : null;
        }
        public static string GetStr(string s, string key, string dflt)
        {
            return Field(s, key) as string ?? dflt;
        }
        public static long GetLong(string s, string key, long dflt)
        {
            object v = Field(s, key);
            if (v is int) return (int)v;
            if (v is long) return (long)v;
            if (v is decimal && (decimal)v <= long.MaxValue && (decimal)v >= long.MinValue)
                return (long)(decimal)v;
            return dflt;
        }
        public static int GetInt(string s, string key, int dflt)
        {
            long n = GetLong(s, key, dflt);
            return n >= int.MinValue && n <= int.MaxValue ? (int)n : dflt;
        }
        public static double GetDouble(string s, string key, double dflt)
        {
            object v = Field(s, key);
            return v is int || v is long || v is decimal || v is double
                ? Convert.ToDouble(v, CultureInfo.InvariantCulture) : dflt;
        }
        public static bool GetBool(string s, string key, bool dflt)
        {
            object v = Field(s, key);
            return v is bool ? (bool)v : dflt;
        }
        public static List<int> GetIntList(string s, string key)
        {
            List<int> result = new List<int>();
            object[] arr = Field(s, key) as object[];
            if (arr != null) foreach (object item in arr)
            {
                if (!(item is int)) { result.Clear(); break; }
                result.Add((int)item);
            }
            return result;
        }

        public static string Esc(string s)
        {
            if (s == null) return "";
            StringBuilder sb = new StringBuilder(s.Length + 16);
            foreach (char c in s)
            {
                if (c == '"' || c == '\\') sb.Append('\\').Append(c);
                else if (c == '\n') sb.Append("\\n");
                else if (c == '\r') sb.Append("\\r");
                else if (c == '\t') sb.Append("\\t");
                else if (c < 0x20) sb.Append(' ');
                else sb.Append(c);
            }
            return sb.ToString();
        }
    }
}
