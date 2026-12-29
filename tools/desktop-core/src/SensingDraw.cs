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
        public static string CaptureMemoryBase64(int maxDim, int quality, int capX, int capY, int capW, int capH,
                                                 out int srcX, out int srcY, out int srcW, out int srcH,
                                                 out int outW, out int outH, out double deltaPct, out bool changed,
                                                 string somSnapJson, int[] roiHint, out string roiBase64,
                                                 bool hasClickMark, int markX, int markY)
        {
            using (CapturedFrame frame = CaptureRawFrame(maxDim, quality, capX, capY, capW, capH, roiHint))
            {
                srcX = frame.SrcX; srcY = frame.SrcY; srcW = frame.SrcW; srcH = frame.SrcH;
                outW = frame.OutW; outH = frame.OutH;
                deltaPct = frame.DeltaPct;
                changed = frame.Changed;
                roiBase64 = frame.RoiBase64;
                return EncodeFrameBase64(frame, somSnapJson, hasClickMark, markX, markY);
            }
        }

        private static string CropRoiBase64(int vx, int vy, int vw, int vh, int[] rect, int quality)
        {
            try
            {
                // plan-core4-1228：微小复选框的文案通常位于横向相邻区域，保留足够的原始像素，避免只截到半个标签。
                const int pad = 48;
                int padX = rect[2] < 180 ? 128 : 64;
                int rx = Math.Max(0, rect[0] - vx - padX);
                int ry = Math.Max(0, rect[1] - vy - pad);
                int rr = Math.Min(vw, rect[0] - vx + rect[2] + padX);
                int rb = Math.Min(vh, rect[1] - vy + rect[3] + pad);
                int rw = rr - rx;
                int rh = rb - ry;
                if (rw < 40 || rh < 24) return null;
                // 局部图始终按原生像素取样，过大的变化只返回缩略全景，避免附图吞掉上下文。
                if (rw > 1440 || rh > 960 || (long)rw * rh > 720000) return null;
                using (Bitmap crop = ReadPixels(vx + rx, vy + ry, rw, rh, rw, rh))
                {
                    using (System.IO.MemoryStream ms = new System.IO.MemoryStream(32768))
                    {
                        if (JpegCodec != null)
                        {
                            using (EncoderParameters p = new EncoderParameters(1))
                            {
                                p.Param[0] = new EncoderParameter(Encoder.Quality, (long)(quality <= 0 ? 72 : quality));
                                crop.Save(ms, JpegCodec, p);
                            }
                        }
                        else crop.Save(ms, ImageFormat.Jpeg);
                        return Convert.ToBase64String(ms.GetBuffer(), 0, (int)ms.Length);
                    }
                }
            }
            catch { return null; }
        }

        private static void DrawSomMarks(Bitmap bmp, int vx, int vy, int vw, int vh, int outW, int outH, string snapJson)
        {
            if (vw <= 0 || vh <= 0 || string.IsNullOrEmpty(snapJson)) return;
            double sx = (double)outW / vw;
            double sy = (double)outH / vh;
            int drawn = 0;
            int fallbackIdx = 0;
            int pos = 0;
            System.Collections.Generic.List<Rectangle> placed = new System.Collections.Generic.List<Rectangle>(90);
            try
            {
                using (Graphics g = Graphics.FromImage(bmp))
                using (Font font = new Font("Segoe UI", 8.5f, FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(205, 2, 102, 200)))
                using (SolidBrush fg = new SolidBrush(Color.White))
                using (SolidBrush dot = new SolidBrush(Color.FromArgb(225, 14, 165, 233)))
                using (Pen border = new Pen(Color.FromArgb(145, 56, 189, 248), 1f))
                {
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    // plan-r0108-13：支持最多 85 个高优先级 SoM 角标，并对小控件优先贴外侧上/右/下偏移避免遮挡图标文字。
                    while (drawn < 85)
                    {
                        int rKey = snapJson.IndexOf("\"r\":[", pos, StringComparison.Ordinal);
                        if (rKey < 0) break;
                        int start = rKey + 5;
                        int end = snapJson.IndexOf(']', start);
                        if (end < 0) break;
                        // 向前读取同一对象内的权威编号 "i":N，彻底杜绝离屏跳过造成的编号错位。
                        int objStart = snapJson.LastIndexOf('{', rKey);
                        int elemIdx = 0;
                        if (objStart >= 0)
                        {
                            int iKey = snapJson.IndexOf("\"i\":", objStart, rKey - objStart);
                            if (iKey >= 0)
                            {
                                int iFrom = iKey + 4;
                                int iTo = iFrom;
                                while (iTo < rKey && char.IsDigit(snapJson[iTo])) iTo++;
                                if (iTo > iFrom) int.TryParse(snapJson.Substring(iFrom, iTo - iFrom), out elemIdx);
                            }
                        }
                        pos = end + 1;
                        string[] parts = snapJson.Substring(start, end - start).Split(',');
                        if (parts.Length < 4) continue;
                        int rx, ry, rw, rh;
                        if (!int.TryParse(parts[0].Trim(), out rx) || !int.TryParse(parts[1].Trim(), out ry)
                            || !int.TryParse(parts[2].Trim(), out rw) || !int.TryParse(parts[3].Trim(), out rh))
                            continue;
                        if (rw <= 1 || rh <= 1) continue;
                        // 与 Snapshot/Rust 端完全一致的离屏判断
                        if (rx + rw <= vx || ry + rh <= vy || rx >= vx + vw || ry >= vy + vh) continue;
                        fallbackIdx++;
                        int labelNum = elemIdx > 0 ? elemIdx : fallbackIdx;
                        int dx = (int)Math.Round((rx - vx) * sx);
                        int dy = (int)Math.Round((ry - vy) * sy);
                        int dw = Math.Max(4, (int)Math.Round(rw * sx));
                        int dh = Math.Max(4, (int)Math.Round(rh * sy));
                        if (dx + dw <= 0 || dy + dh <= 0 || dx >= outW || dy >= outH) continue;
                        // 跳过几乎占满整屏的大型容器框，防止遮挡干扰内部真实按钮。
                        if (dw > (int)(outW * 0.85) && dh > (int)(outH * 0.55)) continue;
                        int bx = Math.Max(0, Math.Min(outW - 2, dx));
                        int by = Math.Max(0, Math.Min(outH - 2, dy));
                        int bw = Math.Max(1, Math.Min(outW - bx - 1, dw));
                        int bh = Math.Max(1, Math.Min(outH - by - 1, dh));
                        g.DrawRectangle(border, bx, by, bw, bh);
                        if (bw >= 12 && bh >= 10)
                        {
                            int cx = bx + bw / 2;
                            int cy = by + bh / 2;
                            g.FillEllipse(dot, cx - 1, cy - 1, 3, 3);
                        }
                        string tag = "e" + labelNum;
                        int tw = (int)Math.Ceiling(tag.Length * 5.6) + 5;
                        int th = 12;
                        Rectangle[] cands = new Rectangle[] {
                            // plan-r0108-13：优先略偏上方外沿贴角标，其次右侧/下方/大按钮内左上角，避免遮挡小图标与复选框。
                            (by >= th + 1)
                                ? new Rectangle(Math.Max(0, Math.Min(outW - tw, bx)), Math.Max(0, by - th - 1), tw, th)
                                : ((bw >= tw + 12 && bh >= th + 8)
                                    ? new Rectangle(Math.Max(0, Math.Min(outW - tw, bx)), Math.Max(0, Math.Min(outH - th, by)), tw, th)
                                    : new Rectangle(Math.Max(0, Math.Min(outW - tw, bx + bw + 2)), Math.Max(0, Math.Min(outH - th, by)), tw, th)),
                            new Rectangle(Math.Max(0, Math.Min(outW - tw, bx + bw + 2)), Math.Max(0, Math.Min(outH - th, by)), tw, th),
                            new Rectangle(Math.Max(0, Math.Min(outW - tw, bx)), Math.Max(0, Math.Min(outH - th, by + bh + 1)), tw, th),
                            new Rectangle(Math.Max(0, Math.Min(outW - tw, bx + bw - tw)), Math.Max(0, Math.Min(outH - th, by)), tw, th),
                        };
                        Rectangle pick = cands[0];
                        for (int ci = 0; ci < cands.Length; ci++)
                        {
                            bool hit = false;
                            for (int p = 0; p < placed.Count; p++)
                                if (placed[p].IntersectsWith(cands[ci])) { hit = true; break; }
                            if (!hit) { pick = cands[ci]; break; }
                        }
                        placed.Add(pick);
                        g.FillRectangle(bg, pick);
                        g.DrawString(tag, font, fg, pick.X + 2, pick.Y + 0.5f);
                        drawn++;
                    }
                }
            }
            catch { /* SoM 绘制失败不影响主截图返回 */ }
        }

        /// <summary>
        /// plan-r0108-13：在动作后内存 JPEG 副本上绘制红白高对比十字靶标（外白光晕 + 内红十字与圆环），
        /// 让视觉模型直观核对上一次点击的实际落点并自我纠偏，绝不在真实屏幕上绘制。
        /// </summary>
        private static void DrawClickMarker(Bitmap bmp, int vx, int vy, int vw, int vh, int outW, int outH, int markX, int markY)
        {
            if (vw <= 0 || vh <= 0 || outW <= 0 || outH <= 0) return;
            if (markX < vx || markX >= vx + vw || markY < vy || markY >= vy + vh) return;
            try
            {
                float cx = (float)((markX - vx) * (double)outW / vw);
                float cy = (float)((markY - vy) * (double)outH / vh);
                // plan-core4-1228：中心留空，避免圆环及实心点挡住按钮文案。四个短标记的轴线交于物理落点。
                using (Graphics g = Graphics.FromImage(bmp))
                using (Pen white = new Pen(Color.White, 4f))
                using (Pen red = new Pen(Color.FromArgb(224, 43, 47), 2f))
                {
                    g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    foreach (Pen pen in new[] {white, red})
                    {
                        float extra = pen == white ? 1f : 0f;
                        g.DrawLine(pen,cx-35-extra,cy,cx-25+extra,cy);
                        g.DrawLine(pen,cx+25-extra,cy,cx+35+extra,cy);
                        g.DrawLine(pen,cx,cy-22-extra,cx,cy-12+extra);
                        g.DrawLine(pen,cx,cy+12-extra,cx,cy+22+extra);
                    }
                }
            }
            catch { /* 点击标记绘制失败不影响主截图返回 */ }
        }

        /// <summary>
        /// plan-r0108-14：在局部放大 JPEG 副本上叠加细淡物理像素网格与顶/左边缘物理坐标标尺，让模型可直接读出精确物理坐标。
        /// </summary>
        private static void DrawZoomGrid(Bitmap bmp, int srcX, int srcY, int srcW, int srcH, int outW, int outH)
        {
            if (srcW <= 0 || srcH <= 0 || outW <= 0 || outH <= 0) return;
            try
            {
                int step = Math.Max(srcW, srcH) <= 450 ? 50 : 100;
                double sx = (double)outW / srcW;
                double sy = (double)outH / srcH;
                using (Graphics g = Graphics.FromImage(bmp))
                using (Pen gridPen = new Pen(Color.FromArgb(65, 14, 165, 233), 1f))
                using (SolidBrush pillBg = new SolidBrush(Color.FromArgb(175, 15, 23, 42)))
                using (SolidBrush pillFg = new SolidBrush(Color.FromArgb(245, 255, 255, 255)))
                using (Font font = new Font("Segoe UI", 9f, FontStyle.Bold, GraphicsUnit.Pixel))
                {
                    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
                    int firstX = ((srcX + step - 1) / step) * step;
                    if (srcX < 0) firstX = (srcX / step) * step;
                    int lastLabelX = -100;
                    for (int px = firstX; px < srcX + srcW; px += step)
                    {
                        if (px < srcX) continue;
                        int dx = (int)Math.Round((px - srcX) * sx);
                        if (dx <= 1 || dx >= outW - 1) continue;
                        g.DrawLine(gridPen, dx, 0, dx, outH);
                        if (dx - lastLabelX >= 36 && dx < outW - 28)
                        {
                            string lbl = px.ToString(CultureInfo.InvariantCulture);
                            int lw = lbl.Length * 6 + 6;
                            g.FillRectangle(pillBg, dx + 1, 1, lw, 13);
                            g.DrawString(lbl, font, pillFg, dx + 3, 1.5f);
                            lastLabelX = dx;
                        }
                    }

                    int firstY = ((srcY + step - 1) / step) * step;
                    if (srcY < 0) firstY = (srcY / step) * step;
                    int lastLabelY = -100;
                    for (int py = firstY; py < srcY + srcH; py += step)
                    {
                        if (py < srcY) continue;
                        int dy = (int)Math.Round((py - srcY) * sy);
                        if (dy <= 1 || dy >= outH - 1) continue;
                        g.DrawLine(gridPen, 0, dy, outW, dy);
                        if (dy - lastLabelY >= 18 && dy > 15 && dy < outH - 14)
                        {
                            string lbl = py.ToString(CultureInfo.InvariantCulture);
                            int lw = lbl.Length * 6 + 6;
                            g.FillRectangle(pillBg, 1, dy + 1, lw, 13);
                            g.DrawString(lbl, font, pillFg, 3, dy + 1.5f);
                            lastLabelY = dy;
                        }
                    }
                }
            }
            catch { /* 标尺绘制失败不影响放大截图返回 */ }
        }

        public static string Capture(string outPath, int x, int y, int w, int h, int maxDim,
                                      string format, int quality, bool fit)
        {
            return Capture(outPath, x, y, w, h, maxDim, format, quality, fit, false);
        }

        public static string Capture(string outPath, int x, int y, int w, int h, int maxDim,
                                      string format, int quality, bool fit, bool drawGrid)
        {
            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (vw <= 0) vw = Native.GetSystemMetrics(Native.SM_CXSCREEN);
            if (vh <= 0) vh = Native.GetSystemMetrics(Native.SM_CYSCREEN);

            if (w <= 0 || h <= 0)
            {
                x = vx; y = vy; w = vw; h = vh;
            }

            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                IntPtr sdc = Native.GetDC(IntPtr.Zero);
                IntPtr mdc = Native.CreateCompatibleDC(sdc);
                try
                {
                    g.CopyFromScreen(x, y, 0, 0, new Size(w, h), CopyPixelOperation.SourceCopy);
                }
                finally
                {
                    Native.DeleteDC(mdc);
                    Native.ReleaseDC(IntPtr.Zero, sdc);
                }
            }

            Bitmap output = bmp;
            Bitmap scaled = null;
            int ow = w, oh = h;
            bool shrink = maxDim > 0 && (w > maxDim || h > maxDim);
            bool grow = fit && maxDim > 0 && w < maxDim && h < maxDim;
            if (shrink || grow)
            {
                double sc = Math.Min((double)maxDim / w, (double)maxDim / h);
                if (grow) sc = Math.Min(sc, 4.0);
                ow = Math.Max(1, (int)Math.Round(w * sc));
                oh = Math.Max(1, (int)Math.Round(h * sc));
                scaled = new Bitmap(ow, oh, PixelFormat.Format24bppRgb);
                using (Graphics g2 = Graphics.FromImage(scaled))
                {
                    // 缩小用双线性（实测比双三次快，缩小后肉眼无差别）；放大用双三次，小字边缘更清楚
                    g2.InterpolationMode = grow
                        ? System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic
                        : System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
                    g2.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                    g2.DrawImage(bmp, 0, 0, ow, oh);
                }
                output = scaled;
            }

            if (drawGrid)
            {
                DrawZoomGrid(output, x, y, w, h, ow, oh);
            }

            if (string.IsNullOrEmpty(outPath))
                outPath = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "desktop_core_shot.jpg");

            string dir = System.IO.Path.GetDirectoryName(outPath);
            if (!string.IsNullOrEmpty(dir) && !System.IO.Directory.Exists(dir))
                System.IO.Directory.CreateDirectory(dir);

            bool png = string.Equals(format, "png", StringComparison.OrdinalIgnoreCase);
            if (png) output.Save(outPath, ImageFormat.Png);
            else
            {
                ImageCodecInfo jpg = null;
                foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
                    if (c.FormatID == ImageFormat.Jpeg.Guid) { jpg = c; break; }
                using (EncoderParameters p = new EncoderParameters(1))
                {
                    p.Param[0] = new EncoderParameter(Encoder.Quality, (long)(quality <= 0 ? 75 : quality));
                    output.Save(outPath, jpg, p);
                }
            }

            long bytes = 0;
            try { bytes = new System.IO.FileInfo(outPath).Length; } catch { }

            if (scaled != null) scaled.Dispose();
            bmp.Dispose();

            // scale lets the caller map an image-space coordinate back to screen space.
            double scale = (double)ow / Math.Max(1, w);
            return "{\"path\":\"" + Js.Esc(outPath) + "\",\"srcX\":" + x + ",\"srcY\":" + y
                 + ",\"srcW\":" + w + ",\"srcH\":" + h
                 + ",\"width\":" + ow + ",\"height\":" + oh
                 + ",\"bytes\":" + bytes + ",\"scale\":" + scale.ToString("F6", CultureInfo.InvariantCulture) + "}";
        }
    }
}
