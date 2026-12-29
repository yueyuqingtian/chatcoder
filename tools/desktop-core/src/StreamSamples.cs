// plan-core4-1228：采集线程复用固定尺寸的 DIB 与缓冲池。只给真正选入环的关键帧保留独立数据。
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

namespace DesktopCore
{
    internal static partial class StreamBuffer
    {
        [DllImport("gdi32.dll")] internal static extern bool GdiFlush();

        internal sealed class Dib : IDisposable
        {
            private IntPtr dc, bmp, old, bits;
            private readonly int width, height;
            private readonly byte[] raw;
            private Bitmap view;
            private readonly MemoryStream jpeg = new MemoryStream(32768);
            public Dib(IntPtr src, int w, int h)
            {
                width = w; height = h;
                raw = new byte[w * h * 4];
                dc = CreateCompatibleDC(src);
                try
                {
                    if (dc == IntPtr.Zero) throw new InvalidOperationException("缩图设备不可用");
                    SetStretchBltMode(dc, COLORONCOLOR);
                    BITMAPINFO bmi = new BITMAPINFO();
                    bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
                    bmi.bmiHeader.biWidth = w;
                    bmi.bmiHeader.biHeight = -h;
                    bmi.bmiHeader.biPlanes = 1;
                    bmi.bmiHeader.biBitCount = 32;
                    bmi.bmiHeader.biCompression = BI_RGB;
                    bmp = CreateDIBSection(dc, ref bmi, 0, out bits, IntPtr.Zero, 0);
                    if (bmp == IntPtr.Zero || bits == IntPtr.Zero) throw new InvalidOperationException("无法创建采集缓冲");
                    old = SelectObject(dc, bmp);
                    if (old == IntPtr.Zero || old == new IntPtr(-1)) throw new InvalidOperationException("无法选入采集缓冲");
                }
                catch { Dispose(); throw; }
            }

            public bool Read(IntPtr src, int x, int y, int w, int h, byte[] gray)
            {
                if (!StretchBlt(dc, 0, 0, width, height, src, x, y, w, h, SRCCOPY) || !GdiFlush()) return false;
                Marshal.Copy(bits, raw, 0, raw.Length);
                for (int i = 0, p = 0; i < width * height; i++, p += 4)
                    gray[i] = (byte)((raw[p] * 29 + raw[p+1] * 150 + raw[p+2] * 77) >> 8);
                return true;
            }

            public byte[] EncodeKeyJpeg(IntPtr src, int x, int y, int w, int h)
            {
                double scale = Math.Min((double)width / w, (double)height / h);
                int ow = Math.Max(1, (int)Math.Round(w * scale));
                int oh = Math.Max(1, (int)Math.Round(h * scale));
                if (!StretchBlt(dc, 0, 0, ow, oh, src, x, y, w, h, SRCCOPY) || !GdiFlush()) return null;
                if (view == null || view.Width != ow || view.Height != oh)
                {
                    if (view != null) view.Dispose();
                    view = new Bitmap(ow, oh, width * 4, PixelFormat.Format32bppRgb, bits);
                }
                jpeg.SetLength(0);
                if (JpegCodec != null)
                {
                    using (EncoderParameters p = new EncoderParameters(1))
                    {
                        p.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 52L);
                        view.Save(jpeg, JpegCodec, p);
                    }
                }
                else view.Save(jpeg, ImageFormat.Jpeg);
                return jpeg.ToArray();
            }

            public void Dispose()
            {
                jpeg.Dispose();
                if (view != null) { view.Dispose(); view = null; }
                if (old != IntPtr.Zero && old != new IntPtr(-1)) SelectObject(dc, old);
                if (bmp != IntPtr.Zero) DeleteObject(bmp);
                if (dc != IntPtr.Zero) DeleteDC(dc);
                old = bmp = dc = IntPtr.Zero;
            }
        }

        // 只忽略同一区域的 A-B-A-B 往返，单向输入与异地弹窗仍算有效变化。
        internal sealed class Flicker
        {
            private long last;
            private int x, y, cols, rows, changes;
            private uint a, b;

            internal bool Noise(int[] dirty, int vx, int vy, int vw, int vh, long now, uint signature)
            {
                if (dirty[2] <= 0 || dirty[3] <= 0) return false;
                if ((long)dirty[2] * dirty[3] * 1000 >= (long)vw * vh * 15)
                { changes = 0; return false; }
                int l = (dirty[0] - vx) * GridCols / vw, t = (dirty[1] - vy) * GridRows / vh;
                int r = (dirty[0] + dirty[2] - vx - 1) * GridCols / vw;
                int bot = (dirty[1] + dirty[3] - vy - 1) * GridRows / vh;
                bool same = changes != 0 && now - last <= 1300 && x == l && y == t && cols == r && rows == bot;
                x = l; y = t; cols = r; rows = bot; last = now;
                if (!same) changes = 0;
                bool flipped = changes >= 2 && a == signature && b != signature;
                if (changes >= 2 && !flipped) changes = 1;
                a = b; b = signature;
                changes++;
                return flipped && changes >= 3;
            }
        }

        internal static uint Signature(byte[] data)
        {
            uint hash = 2166136261;
            unchecked { for (int i = 0; i < data.Length; i++) hash = (hash ^ data[i]) * 16777619; }
            return hash;
        }

        internal static int FocusDiff(byte[] cur, byte[] prev, int fx, int fy, int[] box)
        {
            int l = 160, t = 120, r = -1, b = -1, n = 0;
            for (int i = 0; i < 160 * 120; i++)
            {
                if (Math.Abs(cur[i] - prev[i]) <= 16) continue;
                n++;
                int x = i % 160, y = i / 160;
                if (x < l) l = x; if (x > r) r = x;
                if (y < t) t = y; if (y > b) b = y;
            }
            if (n < 4) { Array.Clear(box, 0, 4); return 0; }
            box[0] = fx+l; box[1] = fy+t; box[2] = r-l+1; box[3] = b-t+1;
            return n;
        }
    }
}
