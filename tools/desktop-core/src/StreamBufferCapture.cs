// plan-core4-1228：元数据与光栅差分互为补充。无新图像时也取新的缩略图，失败或过期不能冒充新帧。
using System;
using System.Diagnostics;
using System.Threading;

namespace DesktopCore
{
    internal static partial class StreamBuffer
    {
        private static string _backend = "idle", _fallback = "";
        private static long _hardwareFrames, _dirtyCount, _moveCount, _noiseCount;
        private static double _pollMs;
        private static int _focusX, _focusY;
        private static long _focusGeneration;
        private static int[] _actionDirty = new int[4];
        private static double _actionDelta;
        private static long _actionLastChange;
        private static readonly AutoResetEvent WakeCapture = new AutoResetEvent(false);
        private static readonly int[] EmptyRect = new int[4];

        internal static void FocusPoint(int x, int y)
        {
            lock (StateLock)
            {
                if (_focusGeneration == 0 || _focusX != x || _focusY != y)
                { _focusX = x; _focusY = y; _focusGeneration++; }
            }
            WakeCapture.Set();
        }

        internal static int[] ActionDirty()
        {
            lock (StateLock)
                return _actionLastChange > 0 && NowMs() - _actionLastChange < 2500 ? _actionDirty : _lastDirtyRect;
        }

        private static void CaptureLoop()
        {
            long lastKeyJpegMs = 0, retryAfter = 0, focusAt = 0;
            IntPtr src = IntPtr.Zero;
            DxgiCapture dx = null;
            try
            {
                src = Native.GetDC(IntPtr.Zero);
                if (src == IntPtr.Zero) throw new InvalidOperationException("无法取得采集设备");
                using (Dib thumb = new Dib(src, ThumbW, ThumbH))
                using (Dib key = new Dib(src, 480, 360))
                using (Dib roi = new Dib(src, 160, 120))
                {
                    byte[] cur = new byte[ThumbW * ThumbH], prev = new byte[cur.Length];
                    byte[] local = new byte[160 * 120], oldLocal = new byte[local.Length];
                    int[] hardware = new int[4], fine = new int[4];
                    Flicker flicker = new Flicker();
                    string fallback = "";
                    Stopwatch timer = new Stopwatch();
                    int failedReads = 0;
                    bool hasPrevious = false;
                    while (_running)
                    {
                        long now = NowMs(), focusGeneration;
                        bool burst;
                        int px, py;
                        lock (StateLock)
                        {
                            if (now >= _activeUntilMs || _capThread != Thread.CurrentThread) break;
                            burst = now < _burstUntilMs;
                            px = _focusX; py = _focusY; focusGeneration = _focusGeneration;
                        }
                        if (now < Interlocked.Read(ref _pauseCapUntilMs))
                        { WakeCapture.WaitOne(10); continue; }

                        int vx, vy, vw, vh;
                        Native.VirtualScreen(out vx, out vy, out vw, out vh);
                        if (vw <= 0 || vh <= 0) { WakeCapture.WaitOne(80); continue; }
                        if (_lastVw != vw || _lastVh != vh || _lastVx != vx || _lastVy != vy)
                        {
                            hasPrevious = false; focusAt = 0;
                            if (dx != null) { dx.Dispose(); dx = null; }
                        }
                        if (dx == null && now >= retryAfter)
                        {
                            dx = DxgiCapture.Open(out fallback);
                            retryAfter = now + 15000;
                        }
                        timer.Restart();
                        if (dx != null && !dx.Poll(hardware, out fallback))
                        {
                            dx.Dispose(); dx = null; retryAfter = now + 5000;
                        }
                        timer.Stop();
                        if (!thumb.Read(src, vx, vy, vw, vh, cur))
                        {
                            if (++failedReads >= 5) throw new InvalidOperationException("无法读取屏幕");
                            WakeCapture.WaitOne(60); continue;
                        }
                        failedReads = 0;

                        int[] dirty = EmptyRect;
                        double delta = 100;
                        if (hasPrevious) delta = ComputeDiff(cur, prev, vx, vy, vw, vh, out dirty);
                        else dirty = new int[] { vx, vy, vw, vh };
                        if (dx != null && hardware[2] > 0) dirty = UnionRect(dirty, hardware);

                        bool focused = focusGeneration != 0 && vw >= 160 && vh >= 120;
                        if (!focused && vw >= 160 && vh >= 120)
                        {
                            Native.POINT point;
                            if (Native.GetCursorPos(out point))
                            { px = point.X; py = point.Y; focused = true; focusGeneration = -1L - ((long)(uint)px << 16) - (ushort)py; }
                        }
                        int fx = Math.Max(vx, Math.Min(vx + vw - 160, px - 80));
                        int fy = Math.Max(vy, Math.Min(vy + vh - 120, py - 60));
                        bool haveLocal = focused && roi.Read(src, fx, fy, 160, 120, local);
                        if (haveLocal && hasPrevious && focusAt == focusGeneration)
                        {
                            int pixels = FocusDiff(local, oldLocal, fx, fy, fine);
                            if (pixels > 0)
                            {
                                dirty = UnionRect(dirty, fine);
                                delta = Math.Max(delta, (double)pixels * 100 / ((long)vw * vh));
                            }
                        }
                        bool changed = dirty[2] > 0 || delta >= 0.22;
                        bool noise = changed && flicker.Noise(dirty, vx, vy, vw, vh, now,
                            Signature(cur) ^ (haveLocal ? Signature(local) : 0));
                        if (noise) { changed = false; dirty = EmptyRect; delta = 0; }
                        focusAt = haveLocal ? focusGeneration : 0;
                        byte[] swap = oldLocal; oldLocal = local; local = swap;
                        long seq;
                        bool keyFrame;
                        lock (StateLock)
                        {
                            if (!_running || _capThread != Thread.CurrentThread) break;
                            if (!hasPrevious) Ring.Clear();
                            _backend = dx == null ? "gdi" : "dxgi";
                            _fallback = fallback;
                            _pollMs = timer.Elapsed.TotalMilliseconds;
                            if (dx != null) { _hardwareFrames = dx.Frames; _dirtyCount = dx.DirtyCount; _moveCount = dx.MoveCount; }
                            if (noise) _noiseCount++;
                            _prevLuma = cur;
                            _lastVx = vx; _lastVy = vy; _lastVw = vw; _lastVh = vh;
                            seq = ++_frameSeq;
                            _lastDeltaPct = delta;
                            _lastDirtyRect = dirty;
                            if (changed)
                            {
                                _lastChangeMs = now;
                                // plan-core4-1228：启动或屏幕布局改变的第一帧没有可比对象，不能当作动作响应。
                                if (hasPrevious && now >= _actionStartMs && _actionStartMs > 0)
                                {
                                    _actionLastChange = now;
                                    _actionDirty = UnionRect(_actionDirty, dirty);
                                    _actionDelta = Math.Max(_actionDelta, delta);
                                }
                            }
                            keyFrame = Ring.Count == 0 || (changed && (delta >= 0.45 || now - lastKeyJpegMs >= 120)) || now - lastKeyJpegMs >= 900;
                        }
                        FrameEvent.Set();
                        if (keyFrame)
                        {
                            lastKeyJpegMs = now;
                            byte[] jpg = key.EncodeKeyJpeg(src, vx, vy, vw, vh);
                            if (jpg != null)
                            {
                                KeyFrame kf = new KeyFrame { Seq = seq, TsMs = now, DeltaPct = delta,
                                    DirtyRect = dirty, Luma = (byte[])cur.Clone(), Jpeg = jpg };
                                lock (StateLock)
                                {
                                    if (!_running || _capThread != Thread.CurrentThread) break;
                                    Ring.Add(kf);
                                    if (Ring.Count > RingCap) Ring.RemoveAt(0);
                                }
                            }
                        }
                        hasPrevious = true;
                        swap = prev; prev = cur; cur = swap;
                        WakeCapture.WaitOne(burst ? BurstPollMs : IdlePollMs);
                    }
                }
            }
            catch (Exception ex) { lock (StateLock) _fallback = ex.GetType().Name; }
            finally
            {
                if (dx != null) dx.Dispose();
                if (src != IntPtr.Zero) Native.ReleaseDC(IntPtr.Zero, src);
                long hookTid = 0;
                lock (StateLock)
                {
                    if (_capThread == Thread.CurrentThread)
                    {
                        _running = false;
                        _backend = "idle";
                        hookTid = _hookThreadId;
                        Ring.Clear(); _prevLuma = null;
                    }
                }
                if (hookTid != 0) PostThreadMessageW((uint)hookTid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            }
        }

        private static double ComputeDiff(byte[] cur, byte[] prev, int vx, int vy, int vw, int vh, out int[] dirtyRect)
        {
            int diffPx = 0;
            int minCol = GridCols, maxCol = -1, minRow = GridRows, maxRow = -1;
            for (int gy = 0; gy < GridRows; gy++)
            {
                for (int gx = 0; gx < GridCols; gx++)
                {
                    int tileDiff = 0;
                    int y0 = gy * TileH;
                    int x0 = gx * TileW;
                    for (int ty = 0; ty < TileH; ty++)
                    {
                        int off = (y0 + ty) * ThumbW + x0;
                        for (int tx = 0; tx < TileW; tx++)
                        {
                            if (Math.Abs(cur[off + tx] - prev[off + tx]) > 14) tileDiff++;
                        }
                    }
                    diffPx += tileDiff;
                    if (tileDiff >= 3)
                    {
                        if (gx < minCol) minCol = gx;
                        if (gx > maxCol) maxCol = gx;
                        if (gy < minRow) minRow = gy;
                        if (gy > maxRow) maxRow = gy;
                    }
                }
            }
            if (maxCol >= minCol && maxRow >= minRow)
            {
                int rx = vx + (minCol * vw) / GridCols;
                int ry = vy + (minRow * vh) / GridRows;
                int rr = vx + ((maxCol + 1) * vw) / GridCols;
                int rb = vy + ((maxRow + 1) * vh) / GridRows;
                dirtyRect = new int[] { rx, ry, Math.Max(1, rr - rx), Math.Max(1, rb - ry) };
            }
            else
            {
                dirtyRect = EmptyRect;
            }
            return (diffPx * 100.0) / cur.Length;
        }

    }
}
