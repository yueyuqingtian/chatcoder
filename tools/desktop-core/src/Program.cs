// chatcoder desktop-core: resident server entry point.
//
// PROTOCOL: one request per line, one response per line, both flat JSON objects.
//   request  {"op":"click","x":100,"y":200,"title":"Notepad","requireForeground":true}
//   response {"ok":true,"serverMs":3.12,"data":{...}}
// Flat request parsing (not a full JSON DOM) keeps the hot path allocation-free and lets
// the kernel run on a stock .NET Framework without extra dependencies.
//
// plan-core4-1228：正常断连允许重新连接，宿主退出必须停止输入并释放本地采帧资源。
//
// SAFETY: exactly one accepted command-line argument ("serve"). Anything else exits
// immediately. This process never starts another process or itself.

using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DesktopCore
{
    internal static partial class Program
    {
        private const string DefaultPipeName = "chatcoder_desktop_core";
        // 1.1（plan-20261019-desktop-targeting）：DPI 自检与显示器信息、落点读回校正、
        // Chromium 网页元素读取（预热 + 可见节点快查）、点击前命中元素、按键重复。
        private const double ServerVersion = 2.1;

        private static string _pipeName = DefaultPipeName;
        private static volatile bool _shutdown;

        internal static void RequestShutdown()
        {
            _shutdown = true;
            CancelEvent.Set();
        }


        [STAThread]
        private static int Main(string[] args)
        {
            // Guard: only "serve [pipeName]" starts the server. A missing or unexpected
            // argument exits at once rather than falling through to any default behaviour.
            if (args.Length < 1 || args[0] != "serve")
            {
                Console.Error.WriteLine("usage: desktop-core.exe serve [pipeName]");
                return 2;
            }
            if (args.Length > 1 && !string.IsNullOrEmpty(args[1]))
                _pipeName = args[1];

            // Declare Per-Monitor-V2 awareness before touching any UI API. Without this,
            // Windows virtualizes coordinates: GetSystemMetrics returns the scaled
            // resolution and clicks land in the wrong place on a 150% display.
            //
            // plan-20261019-desktop-targeting：主保障是内嵌的应用清单（进程启动即为 PMv2，见 src/app.manifest），
            // 这里的 API 调用只是兜底；清单已生效时它会因「已设置」而返回 false，属正常。
            // 返回值以前被忽略——万一两条路都没成功，进程就停在「未感知」，所有坐标被系统虚拟化而无人知晓。
            // 现在用 DpiAwarenessName() 读回真实状态：没到 PMv2 就退到 System-Aware 兜底，并写进 ready / info，
            // 由后端日志与设置页「检测」暴露出来。
            try { Native.SetProcessDpiAwarenessContext(Native.PMv2); }
            catch { /* pre-1703 Windows: continue at the inherited awareness level */ }
            if (Native.DpiAwarenessName() == "Unaware")
            {
                try { Native.SetProcessDPIAware(); }
                catch { }
            }

            Console.OutputEncoding = new UTF8Encoding(false);
            CancelEvent.Reset();

            // The pipe server MUST exist before we announce readiness. Previously we printed
            // "ready" first and created the pipe afterwards, so a fast client could try to
            // connect in the gap and fail with WinError 2 (file not found).
            NamedPipeServerStream first;
            try
            {
                first = new NamedPipeServerStream(_pipeName, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.None);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("cannot create pipe: " + ex.Message);
                return 3;
            }

            if (!IdleWatchdog.Start())
            {
                first.Dispose();
                Console.Error.WriteLine("无法确认桌面操控宿主，已停止启动");
                return 4;
            }

            Console.WriteLine("{\"ready\":true,\"version\":" + ServerVersion.ToString("F1", CultureInfo.InvariantCulture)
                + ",\"pid\":" + Process.GetCurrentProcess().Id
                + ",\"dpiAwareness\":\"" + Native.DpiAwarenessName() + "\""
                + ",\"pipe\":\"" + Js.Esc(_pipeName) + "\""
                + ",\"screen\":[" + Native.GetSystemMetrics(Native.SM_CXSCREEN) + ","
                + Native.GetSystemMetrics(Native.SM_CYSCREEN) + "],"
                + "\"virtual\":[" + Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN) + ","
                + Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN) + ","
                + Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN) + ","
                + Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN) + "]}");
            Console.Out.Flush();

            bool reuse = true;
            while (!_shutdown)
            {
                try { ServeOnce(first, reuse); }
                catch (Exception ex)
                {
                    // Never let one bad request kill the server; report and keep serving.
                    Console.Error.WriteLine("serve error: " + ex.GetType().Name + " | " + ex.Message);
                    Console.Error.Flush();
                }
                finally { IdleWatchdog.MarkDisconnected(); }
                first = null;   // only the first iteration uses the pre-created instance
                reuse = false;
            }

            StreamBuffer.Stop();
            try { Console.WriteLine("{\"bye\":true}"); }
            catch (IOException) { }
            return 0;
        }

        private static void ServeOnce(NamedPipeServerStream prepared, bool usePrepared)
        {
            NamedPipeServerStream server = usePrepared && prepared != null
                ? prepared
                : new NamedPipeServerStream(_pipeName, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.None);

            using (server)
            {
                // Wait for a client with an explicit timeout loop.
                //
                // Two earlier approaches were wrong and have been replaced:
                //   * polling BeginWaitForConnection inside the loop started a SECOND wait
                //     while the first was pending, which threw and tore the pipe down;
                //   * polling AsyncWaitHandle.WaitOne was unreliable because a synchronously
                //     completed APM operation does not always signal its wait handle, so a
                //     successful connection could be mistaken for a timeout.
                // WaitForConnectionAsync plus Task.Wait(timeout) avoids both.
                System.Threading.Tasks.Task wait = server.WaitForConnectionAsync();
                while (!wait.Wait(250))
                {
                    if (_shutdown) return;
                }

                if (_shutdown || !IdleWatchdog.TryConnect()) return;

                using (StreamReader reader = new StreamReader(server, new UTF8Encoding(false), false, 65536, true))
                using (StreamWriter writer = new StreamWriter(server, new UTF8Encoding(false), 65536, true))
                {
                    writer.AutoFlush = true;
                    string line;
                    while (!_shutdown && (line = reader.ReadLine()) != null)
                    {
                        if (_shutdown) return;
                        if (line.Trim().Length == 0) continue;

                        Stopwatch sw = Stopwatch.StartNew();
                        string reqId = Js.GetStr(line, "reqId", "");
                        string data = Dispatch(line);
                        sw.Stop();

                        StringBuilder resp = new StringBuilder(data.Length + 96);
                        resp.Append("{\"ok\":true");
                        if (reqId.Length > 0) resp.Append(",\"reqId\":\"").Append(Js.Esc(reqId)).Append('"');
                        resp.Append(",\"serverMs\":")
                            .Append(sw.Elapsed.TotalMilliseconds.ToString("F3", CultureInfo.InvariantCulture))
                            .Append(",\"data\":").Append(data).Append('}');
                        writer.WriteLine(resp.ToString());

                        if (_shutdown) return;
                    }
                }
            }
        }

        private static string Dispatch(string line)
        {
            string op = Js.GetStr(line, "op", "");
            try
            {
                if (op == "click" || op == "type" || op == "keys" || op == "drag" || op == "scroll"
                    || op == "wait_click" || op == "move" || op == "invoke" || op == "settext" || op == "calib")
                {
                    string reason = CheckGuard();
                    if (reason.Length > 0) return Refused(reason);
                }
                switch (op)
                {
                    case "ping":
                        return "{\"pong\":true}";
                    case "caps":
                        return "{\"protocolVersion\":2,\"version\":2.1"
                             + ",\"ops\":[\"ping\",\"caps\",\"cancel\",\"info\",\"calib\",\"observe\",\"act\",\"wait_click\",\"stream_start\",\"stream_stop\",\"stream_status\",\"stream_clear_override\",\"wait_settle\",\"guard_check\",\"notify_action\",\"batch\",\"watch_click\"]"
                             + ",\"features\":[\"windowIdentity\",\"ownedPopupGuard\",\"strictMismatch\",\"newFrameStatus\",\"noSecondaryLockCapture\",\"boundedUia\",\"clipboardRestore\",\"actionState\",\"cancelFlag\",\"cancel_event\",\"batch\",\"watch_click\",\"frameFence\",\"dxgi\",\"roi\"]}";
                    case "cancel":
                        CancelEvent.Set();
                        StreamBuffer.Stop();
                        return "{\"cancelled\":true}";
                    case "info":
                        return Info();
                    case "calib":
                        return Calib(line);
                    case "shutdown":
                        RequestShutdown();
                        return "{\"stopping\":true}";

                    // ---- sensing ----
                    case "windows":
                        return Windows(line);
                    case "snapshot":
                        return Snapshot(line);
                    case "hit":
                        return Hit(line);
                    case "observe":
                        return ObserveOp(line);
                    case "batch":
                        return BatchOp(line);
                    case "watch_click":
                        return WatchOp(line);
                    case "act":
                        return ActOp(line);
                    case "stream_start":
                        StreamBuffer.EnsureActive(Js.GetInt(line, "ttlMs", 20000));
                        return StreamBuffer.StatusJson();
                    case "stream_stop":
                        StreamBuffer.Stop();
                        return "{\"stopped\":true}";
                    case "stream_status":
                        return StreamBuffer.StatusJson();
                    case "stream_clear_override":
                        CancelEvent.Reset();
                        StreamBuffer.ClearOverride();
                        return StreamBuffer.StatusJson();
                    case "wait_settle":
                        return StreamBuffer.WaitSettle(
                            Js.GetInt(line, "minMs", 30),
                            Js.GetInt(line, "timeoutMs", 1400),
                            Js.GetInt(line, "stillMs", 110),
                            Js.GetInt(line, "noChangeMs", 360));
                    case "guard_check":
                        return StreamBuffer.GuardCheck(
                            Js.GetLong(line, "sinceFrame", 0),
                            Js.GetInt(line, "x", 0), Js.GetInt(line, "y", 0),
                            Js.GetInt(line, "w", 0), Js.GetInt(line, "h", 0));
                    case "notify_action":
                        StreamBuffer.NotifyAction();
                        return StreamBuffer.StatusJson();
                    case "shot":
                        return Shot(line);
                    case "zoom":
                        return ZoomOp(line);
                    case "waitstable":
                        return WaitStableOp(line);
                    case "settle":
                        return SettleOp(line);
                    case "frame":
                        return FrameOp(line);
                    case "proccmd":
                        return ProcCmd(line);
                    case "listenports":
                        return ListenPorts(line);

                    // ---- applications ----
                    case "findapp":
                        return FindApp(line);
                    case "startapp":
                        return StartApp(line);

                    // ---- execution ----
                    case "focus":
                        return FocusOp(line);
                    case "click":
                        return ClickOp(line);
                    case "wait_click":
                        return WaitClickOp(line);
                    case "type":
                        return TypeOp(line);
                    case "keys":
                        return KeysOp(line);
                    case "scroll":
                        return ScrollOp(line);
                    case "drag":
                        return DragOp(line);
                    case "move":
                        return MoveOp(line);
                    case "invoke":
                        return InvokeOp(line);
                    case "settext":
                        return SetTextOp(line);
                    case "stt":
                        return Speech.RecognizeFile(Js.GetStr(line, "path", ""), Js.GetStr(line, "lang", "zh-CN"));

                    default:
                        return "{\"error\":\"unknown op: " + Js.Esc(op) + "\"}";
                }
            }
            catch (Exception ex)
            {
                return "{\"error\":\"" + Js.Esc(ex.GetType().Name + ": " + ex.Message) + "\"}";
            }
        }

        private static string Info()
        {
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            Native.POINT cur = new Native.POINT();
            Native.GetCursorPos(out cur);
            return "{\"version\":" + ServerVersion.ToString("F1", CultureInfo.InvariantCulture)
                 + ",\"pid\":" + Process.GetCurrentProcess().Id
                 + ",\"screen\":[" + Native.GetSystemMetrics(Native.SM_CXSCREEN) + ","
                 + Native.GetSystemMetrics(Native.SM_CYSCREEN) + "]"
                 + ",\"virtualScreen\":{\"x\":" + vx + ",\"y\":" + vy + ",\"w\":" + vw + ",\"h\":" + vh + "}"
                 + ",\"dpiAwareness\":\"" + Native.DpiAwarenessName() + "\""
                 + ",\"monitors\":" + MonitorsJson()
                 + ",\"cursor\":[" + cur.X + "," + cur.Y + "]"
                 + ",\"uptime\":"
                 + ((int)(DateTime.UtcNow - Process.GetCurrentProcess().StartTime.ToUniversalTime()).TotalSeconds)
                 + "}";
        }

        /// <summary>
        /// 每块显示器的物理矩形、有效 DPI 与缩放百分比（96 DPI = 100%）。
        /// 后端据此在日志与设置页「检测」里写明「当前缩放 150%」，并校验感知级别是否正确。
        /// </summary>
        private static string MonitorsJson()
        {
            StringBuilder sb = new StringBuilder(256);
            sb.Append('[');
            int n = 0;
            try
            {
                Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, ref Native.RECT rc, IntPtr data)
                {
                    Native.MONITORINFOEX mi = new Native.MONITORINFOEX();
                    mi.cbSize = Marshal.SizeOf(typeof(Native.MONITORINFOEX));
                    bool primary = false;
                    if (Native.GetMonitorInfoW(hMon, ref mi)) primary = (mi.dwFlags & 1) != 0;
                    uint dx = 96, dy = 96;
                    try { Native.GetDpiForMonitor(hMon, 0, out dx, out dy); }   // MDT_EFFECTIVE_DPI
                    catch { }
                    if (dx == 0) dx = 96;
                    if (n > 0) sb.Append(',');
                    sb.Append("{\"x\":").Append(rc.Left).Append(",\"y\":").Append(rc.Top)
                      .Append(",\"w\":").Append(rc.Right - rc.Left).Append(",\"h\":").Append(rc.Bottom - rc.Top)
                      .Append(",\"dpi\":").Append(dx)
                      .Append(",\"scale\":").Append((int)Math.Round(dx * 100.0 / 96.0))
                      .Append(",\"primary\":").Append(primary ? "true" : "false").Append('}');
                    n++;
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            sb.Append(']');
            return sb.ToString();
        }

        /// <summary>
        /// 光标落点自检：依次移到虚拟桌面内几个有代表性的点，读回系统实际位置，报告偏差。
        /// 既用来验证 SendInput 归一化在当前缩放 / 多显示器配置下是否到位（rawMax），
        /// 也证明校正之后的最终落点（finalMax）。会让光标短暂跳动，只在用户点「检测」或诊断脚本里调用。
        /// </summary>
        private static string Calib(string line)
        {
            int vx, vy, vw, vh;
            Native.VirtualScreen(out vx, out vy, out vw, out vh);
            int inset = 12;
            int[] xs = new int[] { vx + inset, vx + vw / 4 + 1, vx + vw / 2 + 3, vx + (vw * 3) / 4 - 2, vx + vw - 1 - inset };
            int[] ys = new int[] { vy + inset, vy + vh / 3 + 1, vy + vh / 2 + 1, vy + (vh * 2) / 3 - 1, vy + vh - 1 - inset };
            StringBuilder sb = new StringBuilder(512);
            int rawMax = 0, finalMax = 0, corrected = 0, disturbed = 0, n = 0;
            Native.POINT save = new Native.POINT();
            Native.GetCursorPos(out save);
            for (int i = 0; i < xs.Length; i++)
            {
                int x = xs[i], y = ys[(i * 2) % ys.Length];
                // 每个点最多试 3 次：用户的真实鼠标在读回的几毫秒里动一下就会让这一次偏差很大，
                // 属于外部干扰而不是公式问题。取各次里最小的原始偏差代表 SendInput 本身的质量，
                // 第一次不干净而后面干净的记为 disturbed
                int bestRaw = int.MaxValue, firstRaw = 0, lastErr = 0, lastX = 0, lastY = 0;
                bool fixedByCursor = false;
                for (int attempt = 0; attempt < 3; attempt++)
                {
                    Input.MoveTo(x, y);
                    if (attempt == 0) firstRaw = Input.LastRawErr;
                    bestRaw = Math.Min(bestRaw, Input.LastRawErr);
                    lastErr = Input.LastErr; lastX = Input.LastX; lastY = Input.LastY;
                    if (Input.LastCorrected) fixedByCursor = true;
                    if (lastErr <= 1) break;
                    System.Threading.Thread.Sleep(60);
                }
                if (firstRaw > 0 && bestRaw == 0) disturbed++;
                rawMax = Math.Max(rawMax, bestRaw);
                finalMax = Math.Max(finalMax, lastErr);
                if (fixedByCursor) corrected++;
                if (n > 0) sb.Append(',');
                sb.Append("{\"x\":").Append(x).Append(",\"y\":").Append(y)
                  .Append(",\"gotX\":").Append(lastX).Append(",\"gotY\":").Append(lastY)
                  .Append(",\"raw\":").Append(bestRaw).Append('}');
                n++;
            }
            Native.SetCursorPos(save.X, save.Y);   // 还原光标
            return "{\"points\":[" + sb + "],\"rawMax\":" + rawMax + ",\"finalMax\":" + finalMax
                 + ",\"corrected\":" + corrected + ",\"disturbed\":" + disturbed
                 + ",\"dpiAwareness\":\"" + Native.DpiAwarenessName() + "\"}";
        }

        // ── sensing ops ──────────────────────────────────────────────────────

        private static string Windows(string line)
        {
            bool visibleOnly = Js.GetBool(line, "visibleOnly", true);
            int limit = Js.GetInt(line, "limit", 80);
            string filter = Js.GetStr(line, "filter", "");

            System.Collections.Generic.List<WinInfo> list = Sensing.ListWindows(visibleOnly, limit * 3);
            StringBuilder sb = new StringBuilder(8192);
            int n = 0;
            foreach (WinInfo w in list)
            {
                if (filter.Length > 0
                    && w.Title.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0
                    && w.ProcessName.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0)
                    continue;
                if (n >= limit) break;

                if (n > 0) sb.Append(',');
                sb.Append("{\"h\":").Append(w.Handle)
                  .Append(",\"title\":\"").Append(Js.Esc(w.Title))
                  .Append("\",\"cls\":\"").Append(Js.Esc(w.ClassName))
                  .Append("\",\"pid\":").Append(w.Pid)
                  .Append(",\"proc\":\"").Append(Js.Esc(w.ProcessName))
                  .Append("\",\"rect\":[").Append(w.Left).Append(',').Append(w.Top)
                  .Append(',').Append(w.Width).Append(',').Append(w.Height).Append(']')
                  .Append(",\"min\":").Append(w.Minimized ? "true" : "false")
                  .Append(",\"fg\":").Append(w.Foreground ? "true" : "false")
                  .Append(",\"x\":").Append(w.Left + w.Width / 2)
                  .Append(",\"y\":").Append(w.Top + w.Height / 2)
                  .Append('}');
                n++;
            }
            IntPtr fg = Sensing.Foreground;
            StringBuilder ft = new StringBuilder(512);
            Native.GetWindowTextW(fg, ft, 512);
            return "{\"count\":" + n + ",\"foregroundTitle\":\"" + Js.Esc(ft.ToString())
                 + "\",\"items\":[" + sb + "]}";
        }

        /// <summary>
        /// 读取指定进程的命令行（plan-340-1705）。
        ///
        /// 用途：Chromium 系应用（Chrome/Edge/Electron/WebView2）如果带
        /// `--remote-debugging-port=N` 启动，就能走 CDP 快速取到完整界面元素（实测 8 ms、
        /// 信息完整）；而 UIA 在同类窗口上既慢（171 ms）又只能拿到窗口边框按钮。
        /// 要用 CDP 就必须先知道端口，命令行是最直接的来源——它按 pid 与窗口精确对应。
        ///
        /// 两条路径：先直读 PEB（约 1 ms），失败再用 WMI 兜底（约 195 ms）。
        /// 这个快慢差距正是感知链路的瓶颈：实测 615 ms 的总耗时里 WMI 独占 195 ms。
        /// </summary>
        private static string ProcCmd(string line)
        {
            int pid = Js.GetInt(line, "pid", 0);
            if (pid <= 0) return "{\"error\":\"缺少 pid\"}";

            string cmd = ReadCmdlineFast((uint)pid);
            string via = "peb";
            if (cmd.Length == 0)
            {
                cmd = ReadCmdlineWmi(pid);
                via = "wmi";
            }
            return "{\"pid\":" + pid + ",\"cmdline\":\"" + Js.Esc(cmd)
                 + "\",\"via\":\"" + via + "\"}";
        }

        /// <summary>
        /// 直读目标进程 PEB 里的命令行（x64 快路径）。
        ///
        /// 32 位目标进程与 32 位内核进程都不走这里：WOW64 的 PEB 布局与偏移都不同，
        /// 硬编码 32 位偏移的风险远高于收益（Chromium 系应用基本都是 64 位），
        /// 这两类情况一律交给 WMI 兜底。
        /// </summary>
        private static string ReadCmdlineFast(uint pid)
        {
            if (!Environment.Is64BitProcess) return "";

            IntPtr h = Native.OpenProcess(
                Native.PROCESS_QUERY_LIMITED_INFORMATION | Native.PROCESS_VM_READ, false, pid);
            if (h == IntPtr.Zero) return "";
            try
            {
                bool wow64 = false;
                if (Native.IsWow64Process(h, out wow64) && wow64) return "";

                Native.PROCESS_BASIC_INFORMATION pbi = new Native.PROCESS_BASIC_INFORMATION();
                int ret;
                int sz = Marshal.SizeOf(typeof(Native.PROCESS_BASIC_INFORMATION));
                if (Native.NtQueryInformationProcess(h, 0, ref pbi, sz, out ret) != 0) return "";
                if (pbi.PebBaseAddress == IntPtr.Zero) return "";

                // PEB.ProcessParameters 在 x64 的偏移是 0x20
                IntPtr ppParams = ReadPtr(h, Add(pbi.PebBaseAddress, 0x20));
                if (ppParams == IntPtr.Zero) return "";

                // RTL_USER_PROCESS_PARAMETERS.CommandLine 在 x64 的偏移是 0x70；
                // UNICODE_STRING = {USHORT Length; USHORT MaxLength; PWSTR Buffer}，
                // Buffer 因指针对齐落在 +8 而非 +4。
                IntPtr us = Add(ppParams, 0x70);
                ushort len = ReadU16(h, us);
                if (len == 0 || len > 32760) return "";
                IntPtr buf = ReadPtr(h, Add(us, 8));
                if (buf == IntPtr.Zero) return "";

                byte[] bytes = ReadBytes(h, buf, len);
                if (bytes == null || bytes.Length == 0) return "";
                return Encoding.Unicode.GetString(bytes).TrimEnd('\0');
            }
            catch
            {
                return "";
            }
            finally
            {
                Native.CloseHandle(h);
            }
        }

        /// <summary>WMI 兜底：能覆盖 32 位目标进程，但单次约 195 ms。</summary>
        private static string ReadCmdlineWmi(int pid)
        {
            try
            {
                using (System.Management.ManagementObjectSearcher searcher =
                    new System.Management.ManagementObjectSearcher(
                        "SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + pid))
                {
                    foreach (System.Management.ManagementObject mo in searcher.Get())
                    {
                        object v = mo["CommandLine"];
                        return v == null ? "" : v.ToString();
                    }
                }
            }
            catch { }
            return "";
        }

        private static IntPtr Add(IntPtr p, int off)
        {
            return new IntPtr(p.ToInt64() + off);
        }

        private static byte[] ReadBytes(IntPtr h, IntPtr addr, int size)
        {
            if (size <= 0 || size > (1 << 20)) return null;
            byte[] buf = new byte[size];
            IntPtr read;
            if (!Native.ReadProcessMemory(h, addr, buf, size, out read)) return null;
            if (read.ToInt64() < size) return null;
            return buf;
        }

        private static IntPtr ReadPtr(IntPtr h, IntPtr addr)
        {
            byte[] b = ReadBytes(h, addr, IntPtr.Size);
            if (b == null || b.Length < IntPtr.Size) return IntPtr.Zero;
            if (IntPtr.Size == 8) return new IntPtr(BitConverter.ToInt64(b, 0));
            return new IntPtr(BitConverter.ToInt32(b, 0));
        }

        private static ushort ReadU16(IntPtr h, IntPtr addr)
        {
            byte[] b = ReadBytes(h, addr, 2);
            if (b == null || b.Length < 2) return 0;
            return BitConverter.ToUInt16(b, 0);
        }

        /// <summary>
        /// 列出某进程正在监听的 TCP 端口（plan-340-1705）。
        ///
        /// 用途：有些应用通过环境变量注入调试参数（WebView2 的
        /// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS），命令行里未必看得到，但它一定在监听调试端口。
        /// 按 pid 精确枚举监听端口，比"盲扫常见端口"既快又准——实测盲扫要 511 ms，
        /// 且可能误配到别的应用恰好开着的调试端口。
        /// </summary>
        private static string ListenPorts(string line)
        {
            int pid = Js.GetInt(line, "pid", 0);
            if (pid <= 0) return "{\"error\":\"缺少 pid\"}";

            System.Collections.Generic.List<int> ports = new System.Collections.Generic.List<int>();
            int size = 0;
            Native.GetExtendedTcpTable(IntPtr.Zero, ref size, false, 2, 5, 0);
            if (size > 0)
            {
                IntPtr buf = Marshal.AllocHGlobal(size);
                try
                {
                    if (Native.GetExtendedTcpTable(buf, ref size, false, 2, 5, 0) == 0)
                    {
                        int count = Marshal.ReadInt32(buf);
                        long row = buf.ToInt64() + 4;
                        for (int i = 0; i < count; i++)
                        {
                            // MIB_TCPROW_OWNER_PID：6 个 DWORD（state, localAddr, localPort,
                            // remoteAddr, remotePort, ownerPid），行宽 24 字节
                            int state = Marshal.ReadInt32(new IntPtr(row));
                            int localPort = Marshal.ReadInt32(new IntPtr(row + 8));
                            int owner = Marshal.ReadInt32(new IntPtr(row + 20));
                            if (state == 2 && owner == pid)   // 2 = LISTEN
                            {
                                // dwLocalPort 为网络字节序，落在 DWORD 的低 16 位
                                int port = ((localPort & 0xFF) << 8) | ((localPort >> 8) & 0xFF);
                                if (!ports.Contains(port)) ports.Add(port);
                            }
                            row += 24;
                        }
                    }
                }
                catch { }
                finally { Marshal.FreeHGlobal(buf); }
            }

            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < ports.Count; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(ports[i]);
            }
            return "{\"pid\":" + pid + ",\"ports\":[" + sb + "]}";
        }

    }

    // plan-core4-1228：只在真正断开时重新计时。等待连接的轮询不能续命，也不能把仍在工作的连接判作空闲。
    internal static class IdleWatchdog
    {
        private static readonly object Gate = new object();
        private static readonly Stopwatch Idle = Stopwatch.StartNew();
        private const int IdleExitSeconds = 600;
        private static bool connected, stopping;

        internal static bool TryConnect()
        {
            lock (Gate)
            {
                if (stopping) return false;
                connected = true;
                Idle.Stop();
                return true;
            }
        }

        internal static void MarkDisconnected()
        {
            lock (Gate)
            {
                if (!connected) return;
                connected = false;
                Idle.Restart();
            }
        }

        internal static bool Start()
        {
            Process owner = null;
            string raw = Environment.GetEnvironmentVariable("CHATCODER_SERVER_PID");
            if (!String.IsNullOrEmpty(raw))
            {
                // 固定到已启动的进程句柄。过期的进程号若被复用，不能把新进程认作原来的宿主。
                try
                {
                    int id;
                    if (!Int32.TryParse(raw, out id) || id <= 0) return false;
                    owner = Process.GetProcessById(id);
                    using (Process current = Process.GetCurrentProcess())
                    {
                        if (id == current.Id || owner.Handle == IntPtr.Zero || owner.HasExited
                            || owner.StartTime.ToUniversalTime() > current.StartTime.ToUniversalTime())
                        {
                            owner.Dispose();
                            return false;
                        }
                    }
                }
                catch
                {
                    if (owner != null) owner.Dispose();
                    return false;
                }
            }
            Thread thread = new Thread(() => Watch(owner));
            thread.IsBackground = true;
            thread.Start();
            return true;
        }

        private static void Watch(Process owner)
        {
            using (owner)
            {
                while (true)
                {
                    bool gone = false;
                    if (owner == null) Thread.Sleep(1000);
                    else
                    {
                        try { gone = owner.WaitForExit(1000); }
                        catch { gone = true; }
                    }
                    lock (Gate)
                    {
                        if (!gone && (connected || Idle.Elapsed.TotalSeconds < IdleExitSeconds)) continue;
                        stopping = true;
                        break;
                    }
                }
            }
            // 先唤醒所有可取消的等待，让输入线程释放按下的键；仍卡在管道或外部 UIA 中时才兜底退出。
            Program.RequestShutdown();
            Thread.Sleep(1600);
            Environment.Exit(0);
        }
    }
}
