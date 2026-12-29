// plan-r0108-6：常驻准视频流帧缓冲（StreamBuffer）——兼容全部多模态模型的高速感知与安全互锁底座。
// 能力：
//   1. 活跃操控期后台自适应帧率采集（常态 ~5 FPS，动作后 1.5s 突发 ~18 FPS；空闲 20s 自动停采零空耗）；
//   2. 16×9 分块脏区检测（deltaPct + dirtyRect 物理坐标包围盒）与 12 帧环形关键帧缓冲；
//   3. 事件驱动 wait_settle（AutoResetEvent 唤醒：变化启动 -> 静止 ~110ms 即放行，取代盲等 sleep）；
//   4. WH_MOUSE_LL 低级鼠标钩子严格区分 LLMHF_INJECTED 合成事件与真实物理鼠标位移（> 45px 置 userTookOver）；
//   5. guard_check（点击前目标区域突变拦截，防突然弹窗盲点）；
//   6. filmstrip（3~4 帧关键过渡 2×2/1×N 胶片拼图，单图 token 传递时序动态）。
// 严格遵循 C# 5 语法以兼容 Windows 内置 .NET Framework 4.x csc.exe。

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace DesktopCore
{
    internal static partial class StreamBuffer
    {
        private const int ThumbW = 320;
        private const int ThumbH = 180;
        private const int GridCols = 32;
        private const int GridRows = 18;
        private const int TileW = ThumbW / GridCols; // 10
        private const int TileH = ThumbH / GridRows; // 10
        private const int RingCap = 12;
        private const int IdlePollMs = 190;
        private const int BurstPollMs = 28;
        private const int BurstWindowMs = 1500;
        private const int DefaultTtlMs = 20000;

        // Win32 常量
        private const int WH_KEYBOARD_LL = 13;
        private const int WH_MOUSE_LL = 14;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_MOUSEMOVE = 0x0200;
        private const uint WM_QUIT = 0x0012;
        private const uint VK_ESCAPE = 0x1B;
        private const uint LLMHF_INJECTED = 0x00000001;
        private const uint LLMHF_LOWER_IL_INJECTED = 0x00000002;
        private const uint LLKHF_INJECTED = 0x00000010;
        private const uint LLKHF_LOWER_IL_INJECTED = 0x00000002;
        private const double JitterMinPx = 6.0;
        private const double JitterFastJumpPx = 12.0;
        private const long JitterMinMs = 40;
        private const int SRCCOPY = 0x00CC0020;
        private const int COLORONCOLOR = 3;
        private const int BI_RGB = 0;

        private delegate IntPtr LowLevelHookProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public Native.POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public Native.POINT pt;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFOHEADER
        {
            public uint biSize;
            public int biWidth;
            public int biHeight;
            public ushort biPlanes;
            public ushort biBitCount;
            public uint biCompression;
            public uint biSizeImage;
            public int biXPelsPerMeter;
            public int biYPelsPerMeter;
            public uint biClrUsed;
            public uint biClrImportant;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BITMAPINFO
        {
            public BITMAPINFOHEADER bmiHeader;
            public uint bmiColors;
        }

        [DllImport("gdi32.dll")] private static extern IntPtr CreateCompatibleDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern bool DeleteDC(IntPtr hdc);
        [DllImport("gdi32.dll")] private static extern IntPtr SelectObject(IntPtr hdc, IntPtr hObj);
        [DllImport("gdi32.dll")] private static extern bool DeleteObject(IntPtr hObj);
        [DllImport("gdi32.dll")] private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO pbmi, uint iUsage, out IntPtr ppvBits, IntPtr hSection, uint dwOffset);
        [DllImport("gdi32.dll")] private static extern int SetStretchBltMode(IntPtr hdc, int iStretchMode);
        [DllImport("gdi32.dll")] private static extern bool StretchBlt(IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest, IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, int rop);
        [DllImport("user32.dll")] private static extern IntPtr SetWindowsHookExW(int idHook, LowLevelHookProc lpfn, IntPtr hMod, uint dwThreadId);
        [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
        [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] private static extern bool PeekMessageW(out MSG msg, IntPtr window, uint min, uint max, uint remove);
        [DllImport("user32.dll")] private static extern int GetMessageW(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
        [DllImport("user32.dll")] private static extern bool PostThreadMessageW(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandleW(string lpModuleName);

        private sealed class KeyFrame
        {
            public long Seq;
            public long TsMs;
            public double DeltaPct;
            public int[] DirtyRect;
            public byte[] Luma;
            public byte[] Jpeg;
        }

        private static readonly object StateLock = new object();
        private static readonly AutoResetEvent FrameEvent = new AutoResetEvent(false);
        private static readonly List<KeyFrame> Ring = new List<KeyFrame>(RingCap + 2);
        private static readonly ImageCodecInfo JpegCodec = FindJpegCodec();

        private static readonly Stopwatch Clock = Stopwatch.StartNew();
        private static long _activeUntilMs;
        private static long _burstUntilMs;
        private static long _pauseCapUntilMs;
        private static long _actionStartSeq;
        private static long _actionStartMs;
        private static long _frameSeq;
        private static long _lastChangeMs;
        private static double _lastDeltaPct;
        private static int[] _lastDirtyRect = new int[] { 0, 0, 0, 0 };
        private static byte[] _prevLuma;
        private static int _lastVx, _lastVy, _lastVw, _lastVh;

        private static Thread _capThread;
        private static volatile bool _running;

        // 物理鼠标与 Esc 键盘急停接管状态（plan-r0108-13）
        private static Thread _hookThread;
        private static uint _hookThreadId;
        private static IntPtr _hookHandle;
        private static IntPtr _kbdHookHandle;
        private static readonly LowLevelHookProc _hookProc = MouseHookCallback;
        private static readonly LowLevelHookProc _kbdHookProc = KeyboardHookCallback;
        private static volatile bool _userTookOver;
        private static long _userTookOverMs;
        private static string _takeoverReason = "";
        private static int _physLastX, _physLastY;
        private static bool _physHasLast;
        private static double _physAccum;
        private static long _physWindowMs;
        private static long _physLastAcceptMs;

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                if (c.FormatID == ImageFormat.Jpeg.Guid) return c;
            return null;
        }

        private static long NowMs()
        {
            return Clock.ElapsedMilliseconds;
        }

        public static void EnsureActive(int ttlMs)
        {
            long now = NowMs();
            long until = now + (ttlMs <= 0 ? DefaultTtlMs : ttlMs);
            lock (StateLock)
            {
                if (until > _activeUntilMs) _activeUntilMs = until;
                if (!_running)
                {
                    _running = true;
                    StartThreads();
                }
            }
        }

        public static void Stop()
        {
            long hookTid;
            lock (StateLock)
            {
                _activeUntilMs = 0;
                _running = false;
                hookTid = _hookThreadId;
                // plan-r0108-13：停采时主动清空环形帧缓存，释放约 15~30 MB 图像数组避免常驻滞留。
                Ring.Clear();
                _prevLuma = null;
            }
            FrameEvent.Set();
            WakeCapture.Set();
            if (hookTid != 0)
            {
                try { PostThreadMessageW((uint)hookTid, WM_QUIT, IntPtr.Zero, IntPtr.Zero); }
                catch { }
            }
        }

        public static void PauseCaptureFor(int ms)
        {
            // plan-dkbw-1226：限制最大停采窗口 40ms，杜绝老调用传入 180ms 造成动作后采样盲区与误判无新帧
            int clamped = ms <= 0 ? 25 : Math.Min(ms, 40);
            long until = NowMs() + clamped;
            long cur = Interlocked.Read(ref _pauseCapUntilMs);
            if (until > cur) Interlocked.Exchange(ref _pauseCapUntilMs, until);
        }

        internal static bool EnsureBaseline()
        {
            EnsureActive(DefaultTtlMs);
            long end = NowMs() + 600;
            while (!Program.Interrupted)
            {
                lock (StateLock)
                {
                    if (!_running) return false;
                    if (_prevLuma != null) return true;
                }
                if (NowMs() >= end) return false;
                WakeCapture.Set();
                Program.AwaitFrame(45);
            }
            return false;
        }

        public static void NotifyAction()
        {
            EnsureActive(DefaultTtlMs);
            long now = NowMs();
            lock (StateLock)
            {
                _burstUntilMs = now + BurstWindowMs;
                _actionStartSeq = _frameSeq;
                _actionStartMs = now;
                _lastChangeMs = 0;
                _actionLastChange = 0;
                _actionDelta = 0;
                _actionDirty = EmptyRect;
            }
            WakeCapture.Set();
        }

        public static void ClearOverride()
        {
            lock (StateLock)
            {
                Program.PhysicalStop.Reset();
                _userTookOver = false;
                _userTookOverMs = 0;
                _takeoverReason = "";
                _physAccum = 0;
                _physHasLast = false;
                _physLastAcceptMs = 0;
            }
        }

        public static bool IsUserTookOver()
        {
            return _userTookOver;
        }

        public static long ActionStartSeq()
        {
            lock (StateLock) return _actionStartSeq;
        }

        public static string StatusJson()
        {
            lock (StateLock)
            {
                return "{\"active\":" + (_running ? "true" : "false")
                     + ",\"frameSeq\":" + _frameSeq
                     + ",\"guardReady\":" + (HooksAlive ? "true" : "false")
                     + ",\"cancelled\":" + (Program.Cancelled ? "true" : "false")
                     + ",\"backend\":\"" + _backend + "\",\"fallback\":\"" + Js.Esc(_fallback) + "\""
                     + ",\"dxgiFrames\":" + _hardwareFrames + ",\"dirtyCount\":" + _dirtyCount + ",\"moveCount\":" + _moveCount
                     + ",\"noiseCount\":" + _noiseCount + ",\"pollMs\":" + _pollMs.ToString("F3", CultureInfo.InvariantCulture)
                     + ",\"focusSize\":[160,120]"
                     + ",\"thumb\":[" + ThumbW + "," + ThumbH + "]"
                     + ",\"ringCount\":" + Ring.Count
                     + ",\"lastDeltaPct\":" + _lastDeltaPct.ToString("F2", CultureInfo.InvariantCulture)
                     + ",\"dirtyRect\":[" + _lastDirtyRect[0] + "," + _lastDirtyRect[1] + "," + _lastDirtyRect[2] + "," + _lastDirtyRect[3] + "]"
                     + ",\"userTookOver\":" + (_userTookOver ? "true" : "false")
                     + ",\"userTookOverAtMs\":" + _userTookOverMs
                     + ",\"takeoverReason\":\"" + Js.Esc(_takeoverReason ?? "") + "\""
                     + "}";
            }
        }

        private static void StartThreads()
        {
            HooksReady.Reset();
            _hookThreadId = 0;
            _hookHandle = _kbdHookHandle = IntPtr.Zero;
            _actionStartMs = _lastChangeMs = _actionLastChange = 0;
            _actionDirty = _lastDirtyRect = EmptyRect;
            _capThread = new Thread(CaptureLoop);
            _capThread.IsBackground = true;
            _capThread.Name = "cc_desktop_stream";
            _capThread.Start();

            _hookThread = new Thread(HookLoop);
            _hookThread.IsBackground = true;
            _hookThread.Name = "cc_mouse_guard";
            _hookThread.Start();
        }

        private static void HookLoop()
        {
            // plan-core4-1228：快速停流后重开时，上一代只能卸载自己的接管钩子。
            uint tid = GetCurrentThreadId();
            IntPtr mouse = IntPtr.Zero, keyboard = IntPtr.Zero;
            try
            {
                MSG msg;
                PeekMessageW(out msg, IntPtr.Zero, 0, 0, 0);
                IntPtr hMod = IntPtr.Zero;
                try { hMod = GetModuleHandleW(null); } catch { }
                mouse = SetWindowsHookExW(WH_MOUSE_LL, _hookProc, hMod, 0);
                keyboard = SetWindowsHookExW(WH_KEYBOARD_LL, _kbdHookProc, hMod, 0);
                lock (StateLock)
                {
                    if (!_running || _hookThread != Thread.CurrentThread) return;
                    _hookThreadId = tid;
                    _hookHandle = mouse;
                    _kbdHookHandle = keyboard;
                    HooksReady.Set();
                }
                if (mouse == IntPtr.Zero || keyboard == IntPtr.Zero) return;
                while (_running && _hookThread == Thread.CurrentThread && GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) { }
            }
            catch { }
            finally
            {
                lock (StateLock)
                {
                    if (_hookThread == Thread.CurrentThread)
                    {
                        _hookThreadId = 0;
                        _hookHandle = _kbdHookHandle = IntPtr.Zero;
                        HooksReady.Set();
                    }
                }
                if (mouse != IntPtr.Zero) UnhookWindowsHookEx(mouse);
                if (keyboard != IntPtr.Zero) UnhookWindowsHookEx(keyboard);
            }
        }

        private static IntPtr KeyboardHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                int msg = wParam.ToInt32();
                if (nCode >= 0 && _running && (_hookThreadId == 0 || _hookThread == Thread.CurrentThread) && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN))
                {
                    KBDLLHOOKSTRUCT kbd = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                    if (kbd.vkCode == VK_ESCAPE && (kbd.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) == 0)
                    {
                        TakeOver("esc");
                    }
                }
            }
            catch { }
            return CallNextHookEx(_kbdHookHandle, nCode, wParam, lParam);
        }

        private static IntPtr MouseHookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0 && wParam.ToInt32() == WM_MOUSEMOVE && _running && (_hookThreadId == 0 || _hookThread == Thread.CurrentThread))
                {
                    MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                    // 严格过滤 SendInput / 程序注入事件，仅响应真实物理鼠标
                    if ((info.flags & (LLMHF_INJECTED | LLMHF_LOWER_IL_INJECTED)) == 0)
                    {
                        long now = NowMs();
                        if (!_physHasLast || now - _physWindowMs > 900)
                        {
                            _physLastX = info.pt.X;
                            _physLastY = info.pt.Y;
                            _physAccum = 0;
                            _physWindowMs = now;
                            _physLastAcceptMs = now;
                            _physHasLast = true;
                        }
                        else
                        {
                            int dx = info.pt.X - _physLastX;
                            int dy = info.pt.Y - _physLastY;
                            double step = Math.Sqrt((double)dx * dx + (double)dy * dy);
                            // plan-r0108-13 JitterFilter：忽略 <6px 或 <40ms 微小抖动（桌面震动/光电传感器漂移），避免误判接管。
                            long dt = now - _physLastAcceptMs;
                            if (step < JitterMinPx || (dt < JitterMinMs && step < JitterFastJumpPx))
                            {
                                return CallNextHookEx(_hookHandle, nCode, wParam, lParam);
                            }
                            _physLastX = info.pt.X;
                            _physLastY = info.pt.Y;
                            _physLastAcceptMs = now;
                            _physAccum += step;
                            if (_physAccum >= 45.0) TakeOver("mouse");
                        }
                    }
                }
            }
            catch { }
            return CallNextHookEx(_hookHandle, nCode, wParam, lParam);
        }

        public static string WaitSettle(int minMs, int timeoutMs, int stillMs, int noChangeMs)
        {
            EnsureActive(DefaultTtlMs);
            if (minMs < 0) minMs = 0;
            if (timeoutMs <= 0) timeoutMs = 1400;
            if (stillMs <= 0) stillMs = 110;
            if (noChangeMs <= 0) noChangeMs = 360;

            long startMs = NowMs();
            long refSeq, actionSince;
            lock (StateLock)
            {
                refSeq = _actionStartMs > 0 ? _actionStartSeq : _frameSeq;
                actionSince = _actionStartMs > 0 ? _actionStartMs : startMs;
                _burstUntilMs = startMs + BurstWindowMs;
            }
            if (minMs > 0) Program.Pause(Math.Min(500, minMs));

            bool sawChange = false;
            bool sawNewFrame = false;
            bool stable = false;
            double maxDelta = 0.0;
            int[] unionDirty = new int[] { 0, 0, 0, 0 };

            while (true)
            {
                if (Program.Interrupted) break;
                long now = NowMs();
                long elapsed = now - startMs;

                long curSeq;
                long curLastChange;
                double curDelta;
                int[] curDirty;
                lock (StateLock)
                {
                    curSeq = _frameSeq;
                    curLastChange = _actionStartMs > 0 ? _actionLastChange : _lastChangeMs;
                    curDelta = _actionStartMs > 0 ? _actionDelta : _lastDeltaPct;
                    curDirty = _actionStartMs > 0 ? _actionDirty : _lastDirtyRect;
                }
                if (curSeq > refSeq) sawNewFrame = true;
                if (curLastChange > 0 && curLastChange >= actionSince && (curDirty[2] > 0 || curDelta >= 0.22))
                {
                    sawChange = true;
                    if (curDelta > maxDelta) maxDelta = curDelta;
                    unionDirty = UnionRect(unionDirty, curDirty);
                }
                long stillElapsed = curLastChange >= actionSince ? (now - curLastChange) : elapsed;
                // plan-dkbw-1226：未取得动作后的新帧时绝不判定为 stable，明确返回 noNewFrame
                if (sawNewFrame && stillElapsed >= stillMs && (sawChange || elapsed >= noChangeMs))
                {
                    stable = true;
                    break;
                }
                if (elapsed >= timeoutMs) break;
                Program.AwaitFrame((int)Math.Min(65, Math.Max(1, timeoutMs - elapsed)));
            }

            long totalMs = NowMs() - startMs;
            long endSeq;
            lock (StateLock) endSeq = _frameSeq;
            if (endSeq > refSeq) sawNewFrame = true;
            string status;
            if (_userTookOver) status = "user_took_over";
            else if (Program.Cancelled) status = "cancelled";
            else if (!sawNewFrame) status = "no_new_frame";
            else if (stable && sawChange) status = "changed_stable";
            else if (stable) status = "unchanged_new_frame";
            else status = "still_changing";
            return "{\"stable\":" + (stable ? "true" : "false")
                 + ",\"sawNewFrame\":" + (sawNewFrame ? "true" : "false")
                 + ",\"noNewFrame\":" + (!sawNewFrame ? "true" : "false")
                 + ",\"status\":\"" + status + "\""
                 + ",\"sawChange\":" + (sawChange ? "true" : "false")
                 + ",\"elapsedMs\":" + totalMs
                 + ",\"maxDeltaPct\":" + maxDelta.ToString("F2", CultureInfo.InvariantCulture)
                 + ",\"dirtyRect\":[" + unionDirty[0] + "," + unionDirty[1] + "," + unionDirty[2] + "," + unionDirty[3] + "]"
                 + ",\"fromSeq\":" + refSeq
                 + ",\"frameSeq\":" + endSeq
                 + ",\"userTookOver\":" + (_userTookOver ? "true" : "false") + "}";
        }

        private static int[] UnionRect(int[] a, int[] b)
        {
            if (b == null || b.Length < 4 || b[2] <= 0 || b[3] <= 0) return a;
            if (a == null || a.Length < 4 || a[2] <= 0 || a[3] <= 0) return new int[] { b[0], b[1], b[2], b[3] };
            int x1 = Math.Min(a[0], b[0]);
            int y1 = Math.Min(a[1], b[1]);
            int x2 = Math.Max(a[0] + a[2], b[0] + b[2]);
            int y2 = Math.Max(a[1] + a[3], b[1] + b[3]);
            return new int[] { x1, y1, x2 - x1, y2 - y1 };
        }

        public static string GuardCheck(long sinceFrame, int x, int y, int w, int h)
        {
            EnsureActive(DefaultTtlMs);
            if (_userTookOver)
                return "{\"mutated\":false,\"userTookOver\":true,\"pct\":0}";

            byte[] baseLuma = null;
            byte[] curLuma = null;
            int vx, vy, vw, vh;
            lock (StateLock)
            {
                if (sinceFrame > 0 && Ring.Count > 0)
                {
                    KeyFrame best = null;
                    for (int i = 0; i < Ring.Count; i++)
                    {
                        if (Ring[i].Seq <= sinceFrame) best = Ring[i];
                        else break;
                    }
                    if (best != null) baseLuma = best.Luma;
                }
                curLuma = _prevLuma == null ? null : (byte[])_prevLuma.Clone();
                vx = _lastVx; vy = _lastVy; vw = _lastVw; vh = _lastVh;
            }
            if (baseLuma == null || curLuma == null || baseLuma.Length != curLuma.Length || vw <= 0 || vh <= 0)
                return "{\"mutated\":false,\"hasBaseline\":false,\"userTookOver\":false,\"pct\":0}";

            int pad = 28;
            int tx0 = Math.Max(0, ((x - pad - vx) * ThumbW) / vw);
            int ty0 = Math.Max(0, ((y - pad - vy) * ThumbH) / vh);
            int tx1 = Math.Min(ThumbW - 1, ((x + w + pad - vx) * ThumbW) / vw);
            int ty1 = Math.Min(ThumbH - 1, ((y + h + pad - vy) * ThumbH) / vh);
            if (tx1 < tx0 || ty1 < ty0)
                return "{\"mutated\":false,\"hasBaseline\":true,\"userTookOver\":false,\"pct\":0}";

            int total = 0, diff = 0;
            for (int ry = ty0; ry <= ty1; ry++)
            {
                int off = ry * ThumbW;
                for (int rx = tx0; rx <= tx1; rx++)
                {
                    total++;
                    if (Math.Abs(curLuma[off + rx] - baseLuma[off + rx]) > 18) diff++;
                }
            }
            double pct = total > 0 ? (diff * 100.0) / total : 0.0;
            bool mutated = pct >= 22.0;
            return "{\"mutated\":" + (mutated ? "true" : "false")
                 + ",\"hasBaseline\":true"
                 + ",\"userTookOver\":false"
                 + ",\"pct\":" + pct.ToString("F2", CultureInfo.InvariantCulture) + "}";
        }

        public static string BuildFilmstripBase64(long sinceFrame, int quality)
        {
            List<KeyFrame> picked = new List<KeyFrame>(4);
            long baseTs = 0;
            lock (StateLock)
            {
                List<KeyFrame> cand = new List<KeyFrame>();
                for (int i = 0; i < Ring.Count; i++)
                {
                    if (Ring[i].Seq >= sinceFrame && Ring[i].Jpeg != null) cand.Add(Ring[i]);
                }
                if (cand.Count < 2) return null;
                baseTs = cand[0].TsMs;
                if (cand.Count <= 4)
                {
                    picked.AddRange(cand);
                }
                else
                {
                    picked.Add(cand[0]);
                    picked.Add(cand[cand.Count / 3]);
                    picked.Add(cand[(cand.Count * 2) / 3]);
                    picked.Add(cand[cand.Count - 1]);
                }
            }
            if (picked.Count < 2) return null;

            // 只在确实出现明显过程变化时才合成拼图
            bool hasMotion = false;
            for (int i = 1; i < picked.Count; i++)
                if (picked[i].DeltaPct >= 0.8) { hasMotion = true; break; }
            if (!hasMotion) return null;

            try
            {
                int cols = picked.Count <= 3 ? picked.Count : 2;
                int rows = picked.Count <= 3 ? 1 : 2;
                int cellW = cols == 2 ? 480 : 384;
                int cellH = cols == 2 ? 270 : 216;
                using (Bitmap first = DecodeBytes(picked[0].Jpeg))
                {
                    if (first != null && first.Width > 0)
                        cellH = Math.Max(140, Math.Min(320, (int)Math.Round(cellW * ((double)first.Height / first.Width))));
                }
                using (Bitmap canvas = new Bitmap(cols * cellW, rows * cellH, PixelFormat.Format24bppRgb))
                using (Graphics g = Graphics.FromImage(canvas))
                using (Font font = new Font("Segoe UI", 12f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush badgeBg = new SolidBrush(Color.FromArgb(190, 15, 23, 42)))
                using (SolidBrush white = new SolidBrush(Color.White))
                using (Pen sep = new Pen(Color.FromArgb(220, 56, 189, 248), 2f))
                {
                    g.Clear(Color.FromArgb(15, 23, 42));
                    g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
                    for (int i = 0; i < picked.Count; i++)
                    {
                        int cx = (i % cols) * cellW;
                        int cy = (i / cols) * cellH;
                        using (Bitmap frame = DecodeBytes(picked[i].Jpeg))
                        {
                            if (frame != null) g.DrawImage(frame, cx, cy, cellW, cellH);
                        }
                        g.DrawRectangle(sep, cx, cy, cellW - 1, cellH - 1);
                        string label = i == picked.Count - 1
                            ? "now"
                            : ("+" + (picked[i].TsMs - baseTs) + "ms");
                        int bw = label.Length * 8 + 12;
                        g.FillRectangle(badgeBg, cx + 6, cy + 6, bw, 20);
                        g.DrawString(label, font, white, cx + 11, cy + 8);
                    }
                    using (MemoryStream ms = new MemoryStream(65536))
                    {
                        if (JpegCodec != null)
                        {
                            using (EncoderParameters p = new EncoderParameters(1))
                            {
                                p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)(quality <= 0 ? 60 : quality));
                                canvas.Save(ms, JpegCodec, p);
                            }
                        }
                        else canvas.Save(ms, ImageFormat.Jpeg);
                        return Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
                    }
                }
            }
            catch { return null; }
        }

        private static Bitmap DecodeBytes(byte[] bytes)
        {
            if (bytes == null || bytes.Length == 0) return null;
            using (MemoryStream ms = new MemoryStream(bytes))
            using (Image img = Image.FromStream(ms))
            {
                return new Bitmap(img);
            }
        }

        public static void CurrentMetrics(out long frameSeq, out int[] dirtyRect, out bool userTookOver)
        {
            lock (StateLock)
            {
                frameSeq = _frameSeq;
                dirtyRect = new int[] { _lastDirtyRect[0], _lastDirtyRect[1], _lastDirtyRect[2], _lastDirtyRect[3] };
                userTookOver = _userTookOver;
            }
        }
    }
}
