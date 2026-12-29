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
        private static readonly System.Threading.Semaphore HitSlots = new System.Threading.Semaphore(3, 3);

        /// <summary>
        /// 点击点下的元素简述（点击前取，约 4 ms）：返回 {n,id,ct,cls,ix,r} 的 JSON 对象文本；
        /// 取不到或超时返回 null。放到工作线程里并设上限——对话框卡死的应用上 UIA 调用可能阻塞很久，
        /// 不能让它拖住整个内核。
        /// </summary>
        public static string HitBrief(int x, int y, int timeoutMs)
        {
            // plan-core4-1228：第三方 UIA 调用超时后可能仍阻塞，限制遗留线程数量。
            if (!HitSlots.WaitOne(0)) return null;
            string res = null;
            System.Threading.Thread t = new System.Threading.Thread(delegate()
            {
                try
                {
                    AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
                    if (e == null) return;
                    string name = e.Current.Name ?? "";
                    string label = "";
                    if (name.Length == 0)
                    {
                        try
                        {
                            var other = e.Current.LabeledBy;
                            if (other != null) label = other.Current.Name ?? "";
                        }
                        catch (ElementNotAvailableException) { }
                    }
                    string id = e.Current.AutomationId ?? "";
                    string cls = e.Current.ClassName ?? "";
                    string ct = CtName(e.Current.ControlType);
                    bool focusable = e.Current.IsKeyboardFocusable;
                    bool enabled = e.Current.IsEnabled;
                    Native.POINT hp;
                    hp.X = x; hp.Y = y;
                    IntPtr hitHwnd = Native.WindowFromPoint(hp);
                    IntPtr hitRoot = hitHwnd != IntPtr.Zero ? Native.GetAncestor(hitHwnd, Native.GA_ROOT) : IntPtr.Zero;
                    uint hitPid = 0;
                    if (hitRoot != IntPtr.Zero) Native.GetWindowThreadProcessId(hitRoot, out hitPid);
                    System.Windows.Rect r = e.Current.BoundingRectangle;
                    bool ix = IsInteractiveCt(ct) || (focusable && !IsContainerCt(ct));
                    StringBuilder sb = new StringBuilder(320);
                    sb.Append("{\"n\":\"").Append(Js.Esc(name.Length > 80 ? name.Substring(0, 80) : name))
                      .Append("\",\"label\":\"").Append(Js.Esc(label))
                      .Append("\",\"id\":\"").Append(Js.Esc(id))
                      .Append("\",\"ct\":\"").Append(Js.Esc(ct))
                      .Append("\",\"cls\":\"").Append(Js.Esc(cls))
                      .Append("\",\"ix\":").Append(ix ? "true" : "false")
                      .Append(",\"enabled\":").Append(enabled ? "true" : "false")
                      .Append(",\"rootH\":").Append(hitRoot.ToInt64())
                      .Append(",\"pid\":").Append(hitPid);
                    if (!r.IsEmpty && !double.IsInfinity(r.Width))
                        sb.Append(",\"r\":[").Append((int)r.Left).Append(',').Append((int)r.Top)
                          .Append(',').Append((int)r.Width).Append(',').Append((int)r.Height).Append(']');
                    sb.Append('}');
                    res = sb.ToString();
                }
                catch { res = null; }
                finally { HitSlots.Release(); }
            });
            try
            {
                t.IsBackground = true;
                t.SetApartmentState(System.Threading.ApartmentState.MTA);
                t.Start();
            }
            catch { HitSlots.Release(); return null; }
            if (!t.Join(Math.Max(50, timeoutMs))) return null;
            return res;
        }

        private static bool IsInteractiveCt(string ct)
        {
            switch (ct)
            {
                case "Button": case "Edit": case "ComboBox": case "CheckBox": case "RadioButton":
                case "Hyperlink": case "ListItem": case "MenuItem": case "TabItem": case "TreeItem":
                case "SplitButton": case "Slider": case "Spinner": case "DataItem": case "HeaderItem":
                    return true;
                default:
                    return false;
            }
        }

        /// <summary>Cheapest possible hit test: what element sits at this screen point?</summary>
        public static string HitAt(int x, int y, bool withAncestors)
        {
            AutomationElement e = AutomationElement.FromPoint(new System.Windows.Point(x, y));
            if (e == null) return "{\"found\":false}";

            StringBuilder sb = new StringBuilder(512);
            sb.Append("{\"found\":true");
            AppendElement(sb, e);

            if (withAncestors)
            {
                // Walking up gives the model "button inside toolbar inside window" context
                // for a single 2.5 ms call, which is far cheaper than a full tree walk.
                sb.Append(",\"chain\":[");
                TreeWalker walker = TreeWalker.ControlViewWalker;
                AutomationElement p = walker.GetParent(e);
                int depth = 0;
                while (p != null && depth < 6)
                {
                    if (depth > 0) sb.Append(',');
                    sb.Append('{');
                    AppendElementBody(sb, p);
                    sb.Append('}');
                    p = walker.GetParent(p);
                    depth++;
                }
                sb.Append(']');
            }
            sb.Append('}');
            return sb.ToString();
        }

        private static void AppendElementBody(StringBuilder sb, AutomationElement e)
        {
            try
            {
                System.Windows.Rect r = e.Current.BoundingRectangle;
                sb.Append("\"n\":\"").Append(Js.Esc(e.Current.Name ?? ""))
                  .Append("\",\"id\":\"").Append(Js.Esc(e.Current.AutomationId ?? ""))
                  .Append("\",\"ct\":\"").Append(Js.Esc(CtName(e.Current.ControlType)))
                  .Append("\",\"cls\":\"").Append(Js.Esc(e.Current.ClassName ?? ""))
                  .Append("\",\"en\":").Append(e.Current.IsEnabled ? "true" : "false")
                  .Append(",\"x\":").Append((int)(r.Left + r.Width / 2))
                  .Append(",\"y\":").Append((int)(r.Top + r.Height / 2))
                  .Append(",\"r\":[").Append((int)r.Left).Append(',').Append((int)r.Top)
                  .Append(',').Append((int)r.Width).Append(',').Append((int)r.Height).Append(']');
            }
            catch { sb.Append("\"n\":\"\""); }
        }

        private static void AppendElement(StringBuilder sb, AutomationElement e)
        {
            sb.Append(',');
            AppendElementBody(sb, e);
        }

        // ── 画面采样与稳定检测（plan-20261019-desktop-precision）──────────────────
        //
        // 旧实现（plan-365-1757 A7）按「两次抓图逐字节相同」判稳定：输入框光标闪烁、悬浮窗小动画、
        // 任务栏时钟都会让它永远判为不稳定，每次等满超时（实测连续 5 次 3 s 超时）。
        // 改为缩略灰度图 + 容差：变化像素占比低于阈值即视为同一画面，噪声级的局部变化不再阻塞。

        /// <summary>区域缩略采样的长边像素：足以分辨界面级变化，单次采样只需几毫秒。</summary>
        private const int ThumbSide = 480;
        /// <summary>单个像素灰度差超过此值才算变化：滤掉缩放与抗锯齿带来的轻微抖动。</summary>
        private const int PixelDelta = 18;
        /// <summary>相邻两帧变化占比不超过此值视为静止（光标闪烁、悬浮窗小动画都在此之下）。</summary>
        private const double StillRatio = 0.003;
        /// <summary>动作前后变化占比超过此值视为画面有变化。</summary>
        private const double ChangedRatio = 0.003;
        /// <summary>动作点周边局部块的边长（物理像素）与判定「局部有变化」的最少变化像素数。</summary>
        private const int LocalSide = 160;
        private const int LocalMinChanged = 6;

        /// <summary>动作前的画面采样：区域缩略图 + 动作点周边局部块（无动作点时为 null）。</summary>
        internal sealed class Sample
        {
            public byte[] Global;
            public byte[] Local;
        }

    }
}
