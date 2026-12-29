// plan-core4-1228：自绘控件只接受直接关联的辅助标签或覆盖点击位置的系统 OCR 文本。
// 未安装 WinRT 或语言包时保留带十字的原生像素预览，不猜相邻控件。
using System;
using System.Collections;
using System.Drawing;
using System.Drawing.Imaging;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Text;

namespace DesktopCore
{
    internal static class PointCheck
    {
        private static int busy;
        private static string Normalize(string text)
        {
            var sb = new StringBuilder();
            foreach (char ch in text) if (!char.IsWhiteSpace(ch)) sb.Append(char.ToLowerInvariant(ch));
            return sb.ToString();
        }

        internal static bool Match(int x, int y, string hit, string expect, out string source)
        {
            source = "uia_label";
            string goal = Normalize(expect);
            if (goal.Length == 0 || !Js.GetBool(hit, "enabled", true)) return false;
            if (Js.GetBool(hit, "ix", false) && Normalize(Js.GetStr(hit, "label", "")) == goal) return true;
            source = "ocr";
            if (Interlocked.CompareExchange(ref busy, 1, 0) != 0) return false;
            var work = Task.Run(delegate()
            {
                try
                {
                    if (Program.Interrupted) return false;
                    using (var bmp = Sensing.ReadPixels(x-110, y-40, 220, 80, 220, 80))
                        return Recognize(bmp, goal);
                }
                catch { return false; }
                finally { Interlocked.Exchange(ref busy, 0); }
            });
            for (int i=0; i<35 && !Program.Interrupted; i++)
                if (work.Wait(15)) return work.Result;
            return false;
        }

        private static Type RuntimeType(string name)
        {
            return Type.GetType(name + ", " + name.Substring(0, name.LastIndexOf('.')) + ", ContentType=WindowsRuntime", true);
        }

        private static object Get(object obj, string field)
        {
            var type = obj.GetType();
            var member = type.GetProperty(field);
            return member != null ? member.GetValue(obj, null) : type.GetField(field).GetValue(obj);
        }

        internal static bool Recognize(Bitmap bmp, string expected)
        {
            Type engineType = RuntimeType("Windows.Media.Ocr.OcrEngine");
            object engine = engineType.GetMethod("TryCreateFromUserProfileLanguages").Invoke(null, null);
            if (engine == null) return false;
            var bridge = Assembly.Load("System.Runtime.WindowsRuntime, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089");
            var extension = bridge.GetType("System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions", true);
            byte[] raw = new byte[bmp.Width*bmp.Height*4];
            var data = bmp.LockBits(new Rectangle(0,0,bmp.Width,bmp.Height), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            try
            {
                for (int i=0; i<bmp.Height; i++)
                    Marshal.Copy(IntPtr.Add(data.Scan0, i*data.Stride), raw, i*bmp.Width*4, bmp.Width*4);
                for (int i=3; i<raw.Length; i+=4) raw[i]=255;
            }
            finally { bmp.UnlockBits(data); }
            object buffer = extension.GetMethod("AsBuffer", new Type[]{typeof(byte[])}).Invoke(null, new object[]{raw});
            Type soft = RuntimeType("Windows.Graphics.Imaging.SoftwareBitmap");
            object format = Enum.Parse(RuntimeType("Windows.Graphics.Imaging.BitmapPixelFormat"), "Bgra8");
            object frame = null;
            foreach (var m in soft.GetMethods())
                if (m.Name == "CreateCopyFromBuffer" && m.GetParameters().Length == 4)
                    frame = m.Invoke(null, new object[]{buffer, format, bmp.Width, bmp.Height});
            if (frame == null) return false;
            using (frame as IDisposable)
            {
                object op = engineType.GetMethod("RecognizeAsync").Invoke(engine, new object[]{frame});
                foreach (var m in bridge.GetType("System.WindowsRuntimeSystemExtensions", true).GetMethods())
                {
                    if (m.Name != "AsTask" || !m.IsGenericMethodDefinition || m.GetGenericArguments().Length != 1
                        || m.GetParameters().Length != 1 || m.GetParameters()[0].ParameterType.Name != "IAsyncOperation" + (char)96 + "1") continue;
                    var task = (Task)m.MakeGenericMethod(RuntimeType("Windows.Media.Ocr.OcrResult")).Invoke(null,new object[]{op});
                    if (!task.Wait(1200)) return false;
                    return MatchesWords((IEnumerable)Get(Get(task,"Result"),"Lines"), Normalize(expected), bmp.Width/2, bmp.Height/2);
                }
            }
            return false;
        }

        private static bool MatchesWords(IEnumerable lines, string expected, int cx, int cy)
        {
            int matches = 0;
            foreach (object line in lines)
            {
                string run = "";
                double left = 0, right = 0, top = 0, bottom = 0;
                foreach (object word in (IEnumerable)Get(line, "Words"))
                {
                    object box = Get(word, "BoundingRect");
                    double x=Convert.ToDouble(Get(box,"X")), y=Convert.ToDouble(Get(box,"Y"));
                    double w=Convert.ToDouble(Get(box,"Width")), h=Convert.ToDouble(Get(box,"Height"));
                    if (run.Length == 0 || x-right > Math.Max(8, h*0.65))
                    {
                        if (run == expected && cx >= left-3 && cx <= right+3 && cy >= top-3 && cy <= bottom+3) matches++;
                        run = ""; left=x; top=y; bottom=y+h;
                    }
                    right=x+w; top=Math.Min(top,y); bottom=Math.Max(bottom,y+h);
                    run += Normalize((string)Get(word,"Text"));
                }
                if (run == expected && cx >= left-3 && cx <= right+3 && cy >= top-3 && cy <= bottom+3) matches++;
            }
            return matches == 1;
        }

        internal static string Refusal(int x, int y, string expected)
        {
            string preview = "";
            if (!Program.Interrupted)
            {
                try
                {
                    using (var frame = Sensing.CaptureRawFrame(220, 90, x-110, y-40, 220, 80, null))
                        preview = Sensing.EncodeFrameBase64(frame, null, true, x, y);
                }
                catch { }
            }
            return Js.Json().Serialize(new {
                aborted=true, clicked=false, dispatched=false, preHitMismatch=true, expected=expected,
                error="未能在落点核实期望文字，请放大后确认目标", pointPreview=preview, at=new int[]{x,y}
            });
        }
    }
}
