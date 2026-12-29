// Sensing layer: window enumeration, UI Automation (TreeWalker), screen capture.
//
// Cost model that drives the design (measured on the target machine, physical px):
//   ElementFromPoint (+6 ancestors)   ~4.4 ms   -> 一次跨进程属性读取约 0.09 ms
//   TreeWalker snapshot, 50 nodes     ~20-90 ms (普通窗口) / ~400 ms (Chromium 深树)
//   FindAll(Descendants)              ~4400 ms on a Chromium window -> 禁用，见 Snapshot
//   full-screen capture+encode        ~110 ms
// Callers should therefore try the cheapest tier that can answer their question and only
// fall back to a screenshot when the control tree is empty (self-drawn UIs).
//
// All coordinates are PHYSICAL pixels: the process declares Per-Monitor-V2 awareness at
// startup, otherwise Windows virtualizes the coordinates and clicks land in the wrong spot.

using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

// 'Encoder' is ambiguous between System.Drawing.Imaging.Encoder and System.Text.Encoder
// once both namespaces are imported; alias the imaging one we actually need.
using Encoder = System.Drawing.Imaging.Encoder;

namespace DesktopCore
{
    internal sealed class WinInfo
    {
        public long Handle;
        public string Title = "";
        public string ClassName = "";
        public uint Pid;
        public string ProcessName = "";
        public int Left, Top, Width, Height;
        public bool Minimized;
        public bool Foreground;
    }

    internal static partial class Sensing
    {
        /// <summary>
        /// 快照遍历的默认深度上限。
        /// 网页/Electron 的 UIA 树可达数十层，而真正可交互的元素几乎都在前十几层；
        /// 不设上限等于放开整棵树遍历（实测 depth=16 时访问 4000 节点要 6.7 秒）。
        /// </summary>
        private const int DefaultDepthLimit = 12;

        /// <summary>
        /// 快照遍历的默认时间预算（毫秒）。到点即返回已收集的内容并标记 truncated。
        /// 这是响应时间的硬上界：网页树宽且深，深度与节点数都不足以约束实际耗时。
        /// </summary>
        private const int DefaultTimeBudgetMs = 800;

        public static IntPtr Foreground { get { return Native.GetForegroundWindow(); } }

        /// <summary>
        /// 取进程名（不含扩展名）。
        ///
        /// 为什么不用 System.Diagnostics.Process.GetProcessById：它会为每个 pid 打开句柄并
        /// 建立进程快照，窗口较多时（几十个不同 pid）累计让 windows op 花到 ~115 ms。
        /// QueryFullProcessImageNameW 只做一次轻量查询，实测把同一 op 降到十几毫秒。
        /// </summary>
        public static string ProcName(uint pid)
        {
            IntPtr h = Native.OpenProcess(Native.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                StringBuilder sb = new StringBuilder(1024);
                int size = sb.Capacity;
                if (!Native.QueryFullProcessImageNameW(h, 0, sb, ref size)) return "";
                string path = sb.ToString(0, size);
                int slash = path.LastIndexOf('\\');
                string name = slash >= 0 ? path.Substring(slash + 1) : path;
                if (name.EndsWith(".exe", System.StringComparison.OrdinalIgnoreCase))
                    name = name.Substring(0, name.Length - 4);
                return name;
            }
            catch { return ""; }
            finally { Native.CloseHandle(h); }
        }

        public static List<WinInfo> ListWindows(bool visibleOnly, int limit)
        {
            List<WinInfo> list = new List<WinInfo>();
            Dictionary<uint, string> names = new Dictionary<uint, string>();
            IntPtr fg = Native.GetForegroundWindow();

            Native.EnumWindows((h, lp) =>
            {
                if (list.Count >= limit) return false;
                if (Native.IsCloaked(h) || (visibleOnly && !Native.IsWindowVisible(h))) return true;

                StringBuilder title = new StringBuilder(512);
                Native.GetWindowTextW(h, title, 512);
                if (title.Length == 0) return true;

                StringBuilder cls = new StringBuilder(256);
                Native.GetClassNameW(h, cls, 256);

                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                if (!names.ContainsKey(pid)) names[pid] = ProcName(pid);

                Native.RECT r = VisibleFrame(h);

                WinInfo w = new WinInfo();
                w.Handle = h.ToInt64();
                w.Title = title.ToString();
                w.ClassName = cls.ToString();
                w.Pid = pid;
                w.ProcessName = names[pid];
                w.Left = r.Left; w.Top = r.Top;
                w.Width = r.Right - r.Left; w.Height = r.Bottom - r.Top;
                w.Minimized = Native.IsIconic(h);
                w.Foreground = (h == fg);
                list.Add(w);
                return true;
            }, IntPtr.Zero);

            return list;
        }

        /// <summary>Resolve a window handle from an explicit handle or a title/process matcher.</summary>
        public static IntPtr Resolve(long handle, string title, string processName)
        {
            if (handle != 0) return Native.IsCloaked(new IntPtr(handle)) ? IntPtr.Zero : new IntPtr(handle);
            if (string.IsNullOrEmpty(title) && string.IsNullOrEmpty(processName)) return IntPtr.Zero;

            IntPtr found = IntPtr.Zero;
            string t = (title ?? "").Trim();
            string p = (processName ?? "").Trim();

            Native.EnumWindows((h, lp) =>
            {
                if (!Native.IsWindowVisible(h) || Native.IsCloaked(h)) return true;
                StringBuilder sb = new StringBuilder(512);
                Native.GetWindowTextW(h, sb, 512);
                string wt = sb.ToString();
                if (wt.Length == 0) return true;

                bool ok = true;
                if (t.Length > 0 && wt.IndexOf(t, StringComparison.OrdinalIgnoreCase) < 0) ok = false;
                if (ok && p.Length > 0)
                {
                    uint pid; Native.GetWindowThreadProcessId(h, out pid);
                    if (ProcName(pid).IndexOf(p, StringComparison.OrdinalIgnoreCase) < 0) ok = false;
                }
                if (ok) { found = h; return false; }
                return true;
            }, IntPtr.Zero);

            return found;
        }

        /// <summary>
        /// 窗口的**可见**边界矩形（plan-365-1757 A6）。
        ///
        /// 为什么不能直接用 GetWindowRect：它包含 DWM 的不可见调整边框（Win10/11 上约 7–8 px），
        /// 而 CDP 给的是视口 CSS 坐标、截图给的是真实像素——用含边框的矩形做换算基准会带来
        /// 与边框宽度成正比的系统性偏移，表现就是「网页元素点击总是差几个像素」。
        /// DwmGetWindowAttribute(DWMWA_EXTENDED_FRAME_BOUNDS) 返回用户实际看到的矩形；
        /// 在极老系统或 DWM 关闭时它会失败，此时回退 GetWindowRect（不劣于改动前）。
        /// </summary>
        public static Native.RECT VisibleFrame(IntPtr h)
        {
            Native.RECT r = new Native.RECT();
            try
            {
                int size = Marshal.SizeOf(typeof(Native.RECT));
                if (Native.DwmGetWindowAttribute(h, Native.DWMWA_EXTENDED_FRAME_BOUNDS, out r, size) == 0
                    && r.Right > r.Left && r.Bottom > r.Top)
                    return r;
            }
            catch { /* DWM 不可用：走下面的回退 */ }
            Native.GetWindowRect(h, out r);
            return r;
        }

        /// <summary>Bring a window to the foreground and verify it actually became foreground.</summary>
        public static bool Focus(IntPtr h)
        {
            if (h == IntPtr.Zero) return false;
            if (Native.IsIconic(h)) Native.ShowWindow(h, Native.SW_RESTORE);
            if (Native.GetForegroundWindow() == h) return true;

            // Windows 前台锁定：非前台进程直接 SetForegroundWindow 会被系统静默忽略，
            // 实测表现就是「无法把该窗口激活到前台（可能被系统限制）」。
            // 标准解法：把本线程的输入队列附加到当前前台窗口的线程上（附加期间两者共享输入状态，
            // 前台锁定随之解除），置前完成后再解除附加。
            IntPtr fg = Native.GetForegroundWindow();
            uint fgPid;
            uint fgThread = fg == IntPtr.Zero ? 0 : Native.GetWindowThreadProcessId(fg, out fgPid);
            uint curThread = Native.GetCurrentThreadId();
            bool attached = false;
            if (fgThread != 0 && fgThread != curThread)
                attached = Native.AttachThreadInput(fgThread, curThread, true);
            try
            {
                Native.BringWindowToTop(h);
                Native.SetForegroundWindow(h);
                Native.SetActiveWindow(h);
                if (Native.IsIconic(h))
                {
                    Native.ShowWindow(h, Native.SW_RESTORE);
                    Native.SetForegroundWindow(h);
                }
            }
            finally
            {
                if (attached) Native.AttachThreadInput(fgThread, curThread, false);
            }

            for (int i = 0; i < 10; i++)
            {
                if (Native.GetForegroundWindow() == h) return true;
                System.Threading.Thread.Sleep(30);
            }
            return Native.GetForegroundWindow() == h;
        }

        public static string CtName(ControlType ct)
        {
            if (ct == null) return "";
            return ct.ProgrammaticName.Replace("ControlType.", "");
        }

        /// <summary>
        /// Batched subtree read.
        ///
        /// 为什么不用 FindAll（实测教训，两轮改写都栽在这里）：
        /// - `FindAll(TreeScope.Descendants)` 会先把整棵子树枚举完才返回，在 Chromium 窗口上
        ///   实测 4.4 秒（整棵树上万节点，而需要的交互元素只有几十个）；
        /// - 改成逐层 `FindAll(TreeScope.Children)` 后依然慢：单次调用 200–800 ms，
        ///   12 层下来仍要 3–4 秒。Chromium 的 provider 在 FindAll 上会做全子树代价，
        ///   与请求的 scope 无关。反复调用不会变快（已验证 6 次连续调用耗时持平），
        ///   所以不是「首次建树」的一次性成本。
        ///
        /// 现在改用 **TreeWalker 增量导航 + Current 属性直读**：
        /// ElementFromPoint 带 6 层祖先链（≈49 次属性读取）实测仅 4.4 ms，
        /// 即一次跨进程调用约 0.09 ms。按同一成本估算，50 个节点 × 7 个属性 ≈ 30 ms，
        /// 比 FindAll 快两个数量级，且耗时随输出规模线性可控。
        /// 注意：TreeWalker 返回的元素**不支持 Cached**（会抛异常，表现为永远 0 个元素），
        /// 必须读 `.Current`。
        /// </summary>
        public static string SnapshotWalk(IntPtr root, int budget, bool interactiveOnly, int depthLimit,
                                          int timeBudgetMs)
        {
            return SnapshotWalk(root, budget, interactiveOnly, depthLimit, timeBudgetMs, 1);
        }

        public static string SnapshotWalk(IntPtr root, int budget, bool interactiveOnly, int depthLimit,
                                          int timeBudgetMs, int idBase)
        {
            if (idBase < 1) idBase = 1;
            if (budget <= 0) budget = 200;
            // 网页/Electron 的 UIA 树可达数十层；不设上限等于放开整棵树遍历。
            if (depthLimit <= 0) depthLimit = DefaultDepthLimit;
            // 访问总量天花板：保证遇到异常窗口也只慢一次、不会挂住。
            int maxVisited = Math.Max(2000, budget * 20);
            // 真正的响应时间护栏：实测每访问一个节点约 1.7–3.8 ms（Chromium 的 provider
            // 每次属性读取都是一次跨进程调用）。仅靠节点数上限不够——实测 depth=16 时
            // 4000 个节点要 6.7 秒。改为按墙钟时间截断，用户可感知的延迟因此有上界。
            if (timeBudgetMs <= 0) timeBudgetMs = DefaultTimeBudgetMs;

            AutomationElement el = AutomationElement.FromHandle(root);
            if (el == null)
                return "{\"nodes\":0,\"items\":[],\"visited\":0,\"truncated\":false}";

            StringBuilder sb = new StringBuilder(16384);
            int n = 0;
            int visited = 0;
            bool truncated = false;
            System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();

            TreeWalker walker = TreeWalker.ControlViewWalker;
            // 广度优先：浅层元素优先出现（对模型更有用），且便于同时施加深度与总量上限。
            // 遍历与输出必须解耦——容器节点（无名称、不可交互）不进输出但必须继续下钻，
            // 否则在「根 → 一堆容器 → 真正的控件」结构上会立刻剪枝成 0 个元素。
            Queue<KeyValuePair<AutomationElement, int>> queue =
                new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(el, 0));

            while (queue.Count > 0 && n < budget)
            {
                if (visited >= maxVisited || sw.ElapsedMilliseconds > timeBudgetMs)
                {
                    truncated = true;
                    break;
                }
                KeyValuePair<AutomationElement, int> cur = queue.Dequeue();
                AutomationElement parent = cur.Key;
                int depth = cur.Value;
                int childDepth = depth + 1;

                AutomationElement child;
                try { child = walker.GetFirstChild(parent); } catch { child = null; }
                while (child != null)
                {
                    if (visited >= maxVisited || n >= budget
                        || sw.ElapsedMilliseconds > timeBudgetMs)
                    {
                        truncated = true;
                        break;
                    }
                    visited++;

                    // 深度未到上限就继续下钻（与是否输出无关）
                    if (childDepth < depthLimit)
                    {
                        queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, childDepth));
                    }

                    string name = "", id = "", cls = "", ct = "";
                    bool enabled = false, offscreen = true, focusable = false;
                    System.Windows.Rect r = new System.Windows.Rect();
                    bool readable = true;
                    try
                    {
                        name = child.Current.Name ?? "";
                        id = child.Current.AutomationId ?? "";
                        cls = child.Current.ClassName ?? "";
                        ct = CtName(child.Current.ControlType);
                        enabled = child.Current.IsEnabled;
                        offscreen = child.Current.IsOffscreen;
                        focusable = child.Current.IsKeyboardFocusable;
                        r = child.Current.BoundingRectangle;
                    }
                    catch { readable = false; }

                    if (readable && !offscreen)
                    {
                        bool interactive = focusable || IsInteractiveCt(ct);
                        // Skip container noise that carries no label and no geometry.
                        if (!(interactiveOnly && !interactive) && (interactive || name.Length > 0))
                        {
                            if (n > 0) sb.Append(',');
                            sb.Append("{\"i\":").Append(idBase + n)
                              .Append(",\"n\":\"").Append(Js.Esc(name))
                              .Append("\",\"id\":\"").Append(Js.Esc(id))
                              .Append("\",\"ct\":\"").Append(Js.Esc(ct))
                              .Append("\",\"cls\":\"").Append(Js.Esc(cls))
                              .Append("\",\"en\":").Append(enabled ? "true" : "false")
                              .Append(",\"ix\":").Append(interactive ? "true" : "false")
                              // Centre point, ready for a click without further arithmetic.
                              .Append(",\"x\":").Append((int)(r.Left + r.Width / 2))
                              .Append(",\"y\":").Append((int)(r.Top + r.Height / 2))
                              .Append(",\"r\":[").Append((int)r.Left).Append(',').Append((int)r.Top)
                              .Append(',').Append((int)r.Width).Append(',').Append((int)r.Height).Append("]}");
                            n++;
                        }
                    }

                    try { child = walker.GetNextSibling(child); } catch { child = null; }
                }
            }

            return "{\"nodes\":" + n + ",\"items\":[" + sb + "],\"visited\":" + visited
                 + ",\"truncated\":" + (truncated ? "true" : "false") + ",\"path\":\"walk\"}";
        }

        // ── 快速快照（plan-20261019-desktop-targeting）────────────────────────────
        //
        // 为什么重写：旧实现用 TreeWalker 逐节点读 .Current，Chrome 上每节点 1–4 ms，而且只从窗口顶层向下 12 层，
        // 网页内容（Document 在第 6 层，页面 DOM 又嵌套十几层）基本进不了结果；叠加 Chromium 的 UIA 树是「惰性」的——
        // 首次访问才开始构建——一次性快照常只看到标题栏按钮（README 与 diag-chrome-uia.ps1 实测的现象），
        // 于是浏览器里的网页被判定为「读不到控件」，只能靠模型看图估坐标。
        //
        // 本机实测（Chrome，150% 缩放）：
        //   · 首次访问后约 0.2–0.5 s 网页树就绪，之后一直保持（同一窗口无需再预热）；
        //   · FindAll(Descendants) 配 CacheRequest 并带 IsOffscreen=false 条件：Chromium 的 provider 在服务端过滤，
        //     7000 节点的页面只回传屏幕内的 168 个，耗时 125 ms（无条件 FindAll 要 1.3 s，逐节点遍历要 2 s）；
        //   · UIA 给的矩形就是物理像素，与截图、点击同一坐标系，不需要任何换算。
        // 因此：Chromium 窗口先预热、再一次性取「屏幕内可见节点」，网页元素与原生控件一样可按编号点击。

        /// <summary>Chromium / CEF / Gecko 窗口类名前缀：命中说明 UIA 网页树是惰性构建的，首次访问后需要预热。</summary>
        private static readonly string[] ChromiumClassPrefixes = new string[] {
            "Chrome_WidgetWin_", "CefWebViewWnd", "Chrome_RenderWidgetHostHWND", "MozillaWindowClass" };

        public static bool IsChromiumLike(IntPtr h)
        {
            StringBuilder cls = new StringBuilder(256);
            Native.GetClassNameW(h, cls, 256);
            string c = cls.ToString();
            foreach (string p in ChromiumClassPrefixes)
                if (c.StartsWith(p, StringComparison.Ordinal)) return true;
            return false;
        }

        // 已预热窗口：Chromium 的无障碍模式一旦打开会保持到进程结束，同一 hwnd 之后不必再等
        private static readonly Dictionary<long, long> WarmWindows = new Dictionary<long, long>();

        private static bool IsWarm(IntPtr h)
        {
            lock (WarmWindows) { return WarmWindows.ContainsKey(h.ToInt64()); }
        }

        private static void MarkWarm(IntPtr h)
        {
            lock (WarmWindows)
            {
                if (WarmWindows.Count > 256) WarmWindows.Clear();
                WarmWindows[h.ToInt64()] = DateTime.UtcNow.Ticks;
            }
        }

        /// <summary>
        /// 后台触发 Chromium 窗口的网页无障碍树构建（focus 时顺手调用）：等模型真正取元素时树已经就绪，
        /// 省掉首次读取的等待。只对 Chromium 系窗口、且只触发一次。
        /// </summary>
        public static void WarmAsync(IntPtr h)
        {
            if (h == IntPtr.Zero || IsWarm(h) || !IsChromiumLike(h)) return;
            System.Threading.Thread t = new System.Threading.Thread(delegate()
            {
                try
                {
                    AutomationElement top = AutomationElement.FromHandle(h);
                    top.FindFirst(TreeScope.Descendants,
                        new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Document));
                }
                catch { /* 预热失败不影响后续的正式读取 */ }
            });
            t.IsBackground = true;
            t.SetApartmentState(System.Threading.ApartmentState.MTA);
            t.Start();
        }

        /// <summary>一个可见节点的缓存属性快照（读完即与 UIA 解耦）。</summary>
        private sealed class SnapItem
        {
            public int Index;
            public string Name = "", Id = "", Cls = "", Ct = "", Val = "", Near = "";
            public bool Enabled, Focusable, Interactive, IsPwd;
            public double L, T, W, H;
            public bool InDoc;
        }

        private static bool IsContainerCt(string ct)
        {
            switch (ct)
            {
                case "Document": case "Window": case "Pane": case "TitleBar": case "ScrollBar": case "ToolBar":
                    return true;
                default:
                    return false;
            }
        }

    }
}
