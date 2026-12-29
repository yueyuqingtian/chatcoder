// plan-core4-1228：按职责拆分桌面内核，保持同一管道、状态与互斥边界。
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
    internal static partial class Sensing
    {
        /// <summary>把屏幕矩形缩略成灰度数组（长边不超过 maxSide）；失败返回 null。</summary>
        public static byte[] Thumb(int x, int y, int w, int h, int maxSide)
        {
            if (w <= 0 || h <= 0) return null;
            double sc = Math.Min(1.0, (double)maxSide / Math.Max(w, h));
            int tw = Math.Max(1, (int)Math.Round(w * sc));
            int th = Math.Max(1, (int)Math.Round(h * sc));

            IntPtr screen = Native.GetDC(IntPtr.Zero);
            if (screen == IntPtr.Zero) return null;
            IntPtr mem = IntPtr.Zero, dib = IntPtr.Zero, old = IntPtr.Zero;
            try
            {
                mem = Native.CreateCompatibleDC(screen);
                Native.BITMAPINFO bmi = new Native.BITMAPINFO();
                bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(Native.BITMAPINFOHEADER));
                bmi.bmiHeader.biWidth = tw;
                bmi.bmiHeader.biHeight = -th;   // 负高度 = 自上而下的行序
                bmi.bmiHeader.biPlanes = 1;
                bmi.bmiHeader.biBitCount = 32;
                IntPtr bits;
                dib = Native.CreateDIBSection(mem, ref bmi, 0, out bits, IntPtr.Zero, 0);
                if (dib == IntPtr.Zero || bits == IntPtr.Zero) return null;
                old = Native.SelectObject(mem, dib);
                // HALFTONE 按区域平均缩小，比最近邻稳定得多：同一画面两次采样几乎逐像素一致
                Native.SetStretchBltMode(mem, Native.HALFTONE);
                Native.SetBrushOrgEx(mem, 0, 0, IntPtr.Zero);
                if (!Native.StretchBlt(mem, 0, 0, tw, th, screen, x, y, w, h, Native.SRCCOPY)) return null;
                Native.GdiFlush();

                int[] px = new int[tw * th];
                Marshal.Copy(bits, px, 0, px.Length);
                byte[] gray = new byte[px.Length];
                for (int i = 0; i < px.Length; i++)
                {
                    int v = px[i];
                    int b = v & 0xFF, g = (v >> 8) & 0xFF, r = (v >> 16) & 0xFF;
                    gray[i] = (byte)((r * 299 + g * 587 + b * 114) / 1000);
                }
                return gray;
            }
            catch { return null; }
            finally
            {
                if (old != IntPtr.Zero) Native.SelectObject(mem, old);
                if (dib != IntPtr.Zero) Native.DeleteObject(dib);
                if (mem != IntPtr.Zero) Native.DeleteDC(mem);
                Native.ReleaseDC(IntPtr.Zero, screen);
            }
        }

        /// <summary>区域缺省（宽或高 ≤ 0）时取整个虚拟桌面。</summary>
        private static void NormalizeRegion(ref int x, ref int y, ref int w, ref int h)
        {
            if (w > 0 && h > 0) return;
            x = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            y = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            w = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            h = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (w <= 0) w = Native.GetSystemMetrics(Native.SM_CXSCREEN);
            if (h <= 0) h = Native.GetSystemMetrics(Native.SM_CYSCREEN);
        }

        /// <summary>两份采样的变化像素占比；尺寸不一致或缺失视为完全不同（changed = int.MaxValue）。</summary>
        private static double ChangeRatio(byte[] a, byte[] b, out int changed)
        {
            changed = 0;
            if (a == null || b == null || a.Length == 0 || a.Length != b.Length)
            {
                changed = int.MaxValue;
                return 1.0;
            }
            for (int i = 0; i < a.Length; i++)
            {
                int d = a[i] - b[i];
                if (d < 0) d = -d;
                if (d > PixelDelta) changed++;
            }
            return (double)changed / a.Length;
        }

        private static byte[] LocalThumb(int px, int py)
        {
            int half = LocalSide / 2;
            return Thumb(px - half, py - half, LocalSide, LocalSide, LocalSide);
        }

        /// <summary>动作前取样；调用方应在鼠标已移到目标、悬停态生效之后再取，悬停效果不计入动作引起的变化。</summary>
        public static Sample TakeSample(int x, int y, int w, int h, bool hasPoint, int px, int py)
        {
            NormalizeRegion(ref x, ref y, ref w, ref h);
            Sample s = new Sample();
            s.Global = Thumb(x, y, w, h, ThumbSide);
            if (hasPoint) s.Local = LocalThumb(px, py);
            return s;
        }

        /// <summary>与动作前相比是否有可见变化：区域缩略图占比，或动作点周边局部块（捕捉勾选框、焦点框这类小变化）。</summary>
        private static bool HasChanged(Sample before, byte[] global, bool hasPoint, int px, int py)
        {
            int n;
            if (before.Global != null && global != null
                && ChangeRatio(before.Global, global, out n) > ChangedRatio)
                return true;
            if (hasPoint && before.Local != null)
            {
                ChangeRatio(before.Local, LocalThumb(px, py), out n);
                if (n != int.MaxValue && n >= LocalMinChanged) return true;
            }
            return false;
        }

        /// <summary>
        /// 等待区域画面稳定：先等 minMs，再每 intervalMs 采样一次，相邻两次比较都静止即视为稳定，最长 timeoutMs。
        ///
        /// before 非空时同时判定动作是否引起了可见变化（返回 changed）：已静止但还没出现任何变化时，
        /// 继续等到 noChangeMs——先发请求再渲染的界面常在 300–800 ms 后才开始变，过早截图正是
        /// 「图上还是旧画面 → 模型再点一次」的根源（plan-20261019-desktop-precision 实录）。
        /// </summary>
        public static string Settle(int x, int y, int w, int h, Sample before, bool hasPoint, int px, int py,
                                    int minMs, int timeoutMs, int intervalMs, int noChangeMs)
        {
            NormalizeRegion(ref x, ref y, ref w, ref h);
            if (minMs < 0) minMs = 0;
            if (timeoutMs <= 0) timeoutMs = 1500;
            if (intervalMs <= 0) intervalMs = 60;
            if (noChangeMs <= 0) noChangeMs = 900;
            // 动作前采样失败时无从判断有无变化：只判稳定，不给出 changed
            bool judge = before != null && (before.Global != null || before.Local != null);

            System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();
            if (minMs > 0) System.Threading.Thread.Sleep(minMs);
            byte[] prev = Thumb(x, y, w, h, ThumbSide);
            int checks = 1, stillRuns = 0, changedPx;
            bool sawChange = judge && HasChanged(before, prev, hasPoint, px, py);
            bool stable = false;
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                System.Threading.Thread.Sleep(intervalMs);
                byte[] cur = Thumb(x, y, w, h, ThumbSide);
                checks++;
                if (judge && !sawChange) sawChange = HasChanged(before, cur, hasPoint, px, py);
                double r = ChangeRatio(prev, cur, out changedPx);
                stillRuns = r <= StillRatio ? stillRuns + 1 : 0;
                prev = cur;
                if (stillRuns >= 2 && (!judge || sawChange || sw.ElapsedMilliseconds >= noChangeMs))
                {
                    stable = true;
                    break;
                }
            }

            return "{\"stable\":" + (stable ? "true" : "false")
                 + ",\"elapsedMs\":" + sw.ElapsedMilliseconds
                 + ",\"checks\":" + checks
                 + (judge ? ",\"changed\":" + (sawChange ? "true" : "false") : "")
                 + "}";
        }

        /// <summary>兼容旧 op（waitstable）：只判稳定，口径与 Settle 一致。</summary>
        public static string WaitStable(int x, int y, int w, int h, int timeoutMs, int settleMs)
        {
            return Settle(x, y, w, h, null, false, 0, 0, 0, timeoutMs <= 0 ? 3000 : timeoutMs,
                          settleMs <= 0 ? 60 : settleMs, 0);
        }

        /// <summary>
        /// Screen capture. GDI BitBlt into a compatible bitmap measures ~33 ms for
        /// 2560x1600; JPEG encoding is separate because it dominates (~30 ms) and callers
        /// may want raw pixels.
        /// </summary>
        public static string Capture(string outPath, int x, int y, int w, int h, int maxDim,
                                      string format, int quality)
        {
            return Capture(outPath, x, y, w, h, maxDim, format, quality, false);
        }

        /// <summary>
        /// fit=true 时小区域也放大到长边 maxDim（最多 4 倍，plan-20261019-desktop-precision）：
        /// 「放大查看」的意义在于让模型看清小字与图标，原尺寸裁剪对很小的区域几乎没有帮助。
        /// </summary>
        private static readonly ImageCodecInfo JpegCodec = FindJpegCodec();
        private static readonly object ObserveLock = new object();
        private static byte[] _lastObserveThumb;

        private static ImageCodecInfo FindJpegCodec()
        {
            foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                if (c.FormatID == ImageFormat.Jpeg.Guid) return c;
            return null;
        }

        /// <summary>
        /// plan-r0108-4 / plan-r0108-5 / plan-r0108-6（全模型兼容准视频流）：零磁盘 I/O 内存直出 JPEG Base64，计算 64×36 灰度帧差异（deltaPct），
        /// 可选叠加 e1..eN SoM 编号角标，并在局部变化显著时同帧裁出高清 ROI 补丁（roiBase64），免去二次全屏抓取。
        /// </summary>
        /// <summary>查找包含指定物理像素点的显示器矩形（多屏下避免把副屏和主屏压成模糊小图）。</summary>
        public static bool FindMonitorForPoint(int px, int py, out int mx, out int my, out int mw, out int mh)
        {
            bool found = false;
            int fx = 0, fy = 0, fw = 0, fh = 0;
            Native.EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero,
                delegate(IntPtr hMon, IntPtr hdc, ref Native.RECT rc, IntPtr data)
                {
                    if (!found && px >= rc.Left && px < rc.Right && py >= rc.Top && py < rc.Bottom)
                    {
                        fx = rc.Left; fy = rc.Top; fw = rc.Right - rc.Left; fh = rc.Bottom - rc.Top;
                        found = true;
                    }
                    return true;
                }, IntPtr.Zero);
            mx = fx; my = fy; mw = fw; mh = fh;
            return found && fw > 0 && fh > 0;
        }

        public static string CaptureMemoryBase64(int maxDim, int quality, out int srcX, out int srcY, out int srcW, out int srcH,
                                                 out int outW, out int outH, out double deltaPct, out bool changed,
                                                 string somSnapJson, int[] roiHint, out string roiBase64)
        {
            return CaptureMemoryBase64(maxDim, quality, 0, 0, 0, 0, out srcX, out srcY, out srcW, out srcH,
                out outW, out outH, out deltaPct, out changed, somSnapJson, roiHint, out roiBase64);
        }

        public static string CaptureMemoryBase64(int maxDim, int quality, int capX, int capY, int capW, int capH,
                                                 out int srcX, out int srcY, out int srcW, out int srcH,
                                                 out int outW, out int outH, out double deltaPct, out bool changed,
                                                 string somSnapJson, int[] roiHint, out string roiBase64)
        {
            return CaptureMemoryBase64(maxDim, quality, capX, capY, capW, capH, out srcX, out srcY, out srcW, out srcH,
                out outW, out outH, out deltaPct, out changed, somSnapJson, roiHint, out roiBase64, false, 0, 0);
        }

        /// <summary>
        /// plan-r0108-13：两阶段无阻塞截图对象，允许 ObserveOp 先与 UIA 树遍历完全并行抓图缩放，再叠加 SoM 与点击标记并编码。
        /// </summary>
        internal sealed class CapturedFrame : IDisposable
        {
            public Bitmap Target;
            public int SrcX, SrcY, SrcW, SrcH;
            public int OutW, OutH;
            public double DeltaPct;
            public bool Changed;
            public string RoiBase64;
            public int Quality;

            public void Dispose()
            {
                if (Target != null) { Target.Dispose(); Target = null; }
            }
        }

        // plan-core4-1228：直接在目标尺寸采集，避免先分配原始 4K 帧再整体缩放。
        internal static Bitmap ReadPixels(int x, int y, int w, int h, int ow, int oh)
        {
            // plan-core4-1228：原尺寸观察与文字裁剪无需半色调采样，按 JPEG 的三通道颜色读取。
            Bitmap image = new Bitmap(ow, oh, PixelFormat.Format24bppRgb);
            try
            {
                using (Graphics g = Graphics.FromImage(image))
                {
                    IntPtr src = Native.GetDC(IntPtr.Zero);
                    if (src == IntPtr.Zero) throw new InvalidOperationException("无法读取屏幕");
                    try
                    {
                        IntPtr dest = g.GetHdc();
                        try
                        {
                            if (w != ow || h != oh)
                            {
                                Native.SetStretchBltMode(dest, 4);
                                Native.SetBrushOrgEx(dest, 0, 0, IntPtr.Zero);
                            }
                            if (!Native.StretchBlt(dest, 0, 0, ow, oh, src, x, y, w, h, 0x00CC0020) || !Native.GdiFlush())
                                throw new InvalidOperationException("读取画面失败");
                        }
                        finally { g.ReleaseHdc(dest); }
                    }
                    finally { Native.ReleaseDC(IntPtr.Zero, src); }
                }
                return image;
            }
            catch { image.Dispose(); throw; }
        }

        public static CapturedFrame CaptureRawFrame(int maxDim, int quality, int capX, int capY, int capW, int capH, int[] roiHint)
        {
            int vx = capW > 0 ? capX : Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = capH > 0 ? capY : Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = capW > 0 ? capW : Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = capH > 0 ? capH : Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (vw <= 0) vw = Native.GetSystemMetrics(Native.SM_CXSCREEN);
            if (vh <= 0) vh = Native.GetSystemMetrics(Native.SM_CYSCREEN);

            double scale = maxDim > 0 ? Math.Min(1.0, (double)maxDim / Math.Max(vw, vh)) : 1.0;
            int outW = Math.Max(1, (int)Math.Round(vw * scale));
            int outH = Math.Max(1, (int)Math.Round(vh * scale));
            Bitmap bmp = ReadPixels(vx, vy, vw, vh, outW, outH);
            try
            {
                // 极轻量帧差异采样（64×36 灰度）
                const int tw = 64, th = 36;
                byte[] thumb = new byte[tw * th];
                using (Bitmap tb = new Bitmap(tw, th, PixelFormat.Format24bppRgb))
                {
                    using (Graphics tg = Graphics.FromImage(tb))
                    {
                        tg.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Low;
                        tg.DrawImage(bmp, 0, 0, tw, th);
                    }
                    BitmapData td = tb.LockBits(new Rectangle(0, 0, tw, th), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
                    try
                    {
                        byte[] raw = new byte[Math.Abs(td.Stride) * th];
                        Marshal.Copy(td.Scan0, raw, 0, raw.Length);
                        int stride = Math.Abs(td.Stride);
                        for (int y = 0; y < th; y++)
                        {
                            int row = y * stride;
                            int off = y * tw;
                            for (int x = 0; x < tw; x++)
                            {
                                int i = row + x * 3;
                                thumb[off + x] = (byte)((raw[i] * 29 + raw[i + 1] * 150 + raw[i + 2] * 77) >> 8);
                            }
                        }
                    }
                    finally { tb.UnlockBits(td); }
                }

                double pct = 100.0;
                bool hasDiff = true;
                lock (ObserveLock)
                {
                    if (_lastObserveThumb != null && _lastObserveThumb.Length == thumb.Length)
                    {
                        int diff = 0;
                        for (int i = 0; i < thumb.Length; i++)
                            if (Math.Abs(thumb[i] - _lastObserveThumb[i]) > 14) diff++;
                        pct = (diff * 100.0) / thumb.Length;
                        hasDiff = diff > 2;
                    }
                    _lastObserveThumb = thumb;
                }

                string roiBase64 = null;
                if (roiHint != null && roiHint.Length == 4 && roiHint[2] > 0 && roiHint[3] > 0
                    && (long)roiHint[2] * roiHint[3] * 100 < (long)vw * vh * 18)
                    roiBase64 = CropRoiBase64(vx, vy, vw, vh, roiHint, Math.Max(quality, 84));

                return new CapturedFrame
                {
                    Target = bmp,
                    SrcX = vx, SrcY = vy, SrcW = vw, SrcH = vh,
                    OutW = outW, OutH = outH,
                    DeltaPct = pct,
                    Changed = hasDiff,
                    RoiBase64 = roiBase64,
                    Quality = quality <= 0 ? 64 : quality,
                };
            }
            catch
            {
                bmp.Dispose();
                throw;
            }
        }

        public static string EncodeFrameBase64(CapturedFrame frame, string somSnapJson, bool hasClickMark, int markX, int markY)
        {
            if (!string.IsNullOrEmpty(somSnapJson))
            {
                DrawSomMarks(frame.Target, frame.SrcX, frame.SrcY, frame.SrcW, frame.SrcH, frame.OutW, frame.OutH, somSnapJson);
            }
            if (hasClickMark)
            {
                DrawClickMarker(frame.Target, frame.SrcX, frame.SrcY, frame.SrcW, frame.SrcH, frame.OutW, frame.OutH, markX, markY);
            }
            using (System.IO.MemoryStream ms = new System.IO.MemoryStream(131072))
            {
                if (JpegCodec != null)
                {
                    using (EncoderParameters p = new EncoderParameters(1))
                    {
                        p.Param[0] = new EncoderParameter(Encoder.Quality, (long)frame.Quality);
                        frame.Target.Save(ms, JpegCodec, p);
                    }
                }
                else
                {
                    frame.Target.Save(ms, ImageFormat.Jpeg);
                }
                return Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
            }
        }

    }
}
