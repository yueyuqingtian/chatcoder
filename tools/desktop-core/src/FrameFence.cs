// plan-core4-1228：观察、定位、实际按下分处不同时刻。最后一次身份与落点校验必须贴近系统输入。
using System;
using System.Collections.Generic;

namespace DesktopCore
{
    internal sealed class FrameFence
    {
        internal const long MaxAgeMs = 5000;
        internal IntPtr Window;
        internal uint Pid;
        internal long Started;
        internal Native.RECT Rect;
        internal string Failure = "";
        internal bool Sent, Moved;
        internal int X, Y;
        internal bool StrictWindow;
        private bool HasPointer;
        private int PointerX, PointerY;

        // plan-core4-1228：悬停复核或双击间隔内，光标可能已偏向同窗另一个控件。
        internal static void ExpectPointer(int x, int y)
        {
            FrameFence f = Active;
            if (f == null) return;
            f.PointerX = x;
            f.PointerY = y;
            f.HasPointer = true;
        }
        [ThreadStatic] internal static FrameFence Active;

        internal static long Now()
        {
            return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000;
        }

        internal static bool SameRect(Native.RECT a, Native.RECT b)
        {
            return a.Left == b.Left && a.Top == b.Top && a.Right == b.Right && a.Bottom == b.Bottom;
        }

        internal static string Translate(IList<int> old, Native.RECT current, string kind, string expect,
                                         ref int x, ref int y)
        {
            if (old.Count != 4 || old[2] <= 0 || old[3] <= 0) return "缺少有效的窗口边界";
            if (current.Right - current.Left != old[2] || current.Bottom - current.Top != old[3])
                return "目标窗口尺寸已变，请重新观察";
            if (current.Left == old[0] && current.Top == old[1]) return "";
            if (kind != "click" || string.IsNullOrWhiteSpace(expect))
                return "窗口已移动且缺少可复核的控件名称，请重新观察";
            long dx = (long)x - old[0], dy = (long)y - old[1];
            if (dx < 0 || dx >= old[2] || dy < 0 || dy >= old[3]) return "原始坐标位于目标窗外";
            x = current.Left + (int)dx;
            y = current.Top + (int)dy;
            return "";
        }

        internal static bool At(IntPtr h, int x, int y, bool strict)
        {
            Native.POINT p;
            p.X = x; p.Y = y;
            IntPtr hit = Native.WindowFromPoint(p);
            if (hit == IntPtr.Zero || !Native.IsWindowEnabled(hit)) return false;
            IntPtr root = Native.GetAncestor(hit, Native.GA_ROOT);
            return root != IntPtr.Zero && !Input.IsOwnChatCoderWindow(root)
                && (strict ? h == root : Native.IsOwnedPopupOrMenu(root, h));
        }

        internal string Check(bool foreground)
        {
            if (Program.Interrupted) return Program.StopReason();
            uint pid;
            Native.GetWindowThreadProcessId(Window, out pid);
            if (pid == 0 || Pid != pid || Started <= 0 || Native.ProcessStartTicks(pid) != Started
                || !Native.IsWindowVisible(Window) || Native.IsCloaked(Window) || Native.IsIconic(Window))
                return "目标窗口已关闭、隐藏或进程实例已变化";
            if (!Native.IsWindowEnabled(Window) || !SameRect(Rect, Sensing.VisibleFrame(Window)))
                return "目标窗口不可操作或边界再次变化";
            if (foreground)
            {
                IntPtr fg = Native.GetForegroundWindow();
                if (StrictWindow ? fg != Window : !Native.IsOwnedPopupOrMenu(fg, Window))
                    return "前台窗口已变化，停止后续输入";
            }
            return "";
        }

        internal static bool Permit(Native.INPUT[] inputs)
        {
            FrameFence f = Active;
            if (f == null) return true;
            if (f.Failure.Length != 0) return false;
            f.Failure = f.Check(true);
            if (f.Failure.Length != 0) return false;
            bool move = inputs.Length > 0 && inputs[0].type == Native.INPUT_MOUSE
                && (inputs[0].u.mi.dwFlags & Native.MOUSEEVENTF_MOVE) != 0;
            if (!move && inputs.Length > 0 && inputs[0].type == Native.INPUT_MOUSE)
            {
                Native.POINT pt;
                if (!f.HasPointer || !Native.GetCursorPos(out pt) || pt.X != f.PointerX || pt.Y != f.PointerY)
                {
                    f.Failure = "按下前光标偏离已核实的落点，请重新观察";
                    return false;
                }
                if (!At(f.Window, pt.X, pt.Y, f.StrictWindow))
                {
                    f.Failure = "按下前检测到遮挡或控件已禁用";
                    return false;
                }
            }
            if (!move && !f.Sent)
            {
                // plan-core4-1228：在首个真实输入处重新计时，排除悬停、定位和控件查询期间的变化。
                StreamBuffer.NotifyAction();
                f.Sent = true;
            }
            return true;
        }

        internal string Bind(ref string line, string kind)
        {
            long h = Js.GetLong(line, "handle", Js.GetLong(line, "lockedHandle", 0));
            string title = Js.GetStr(line, "title", "");
            Window = h == 0 && title.Length == 0 ? Native.GetForegroundWindow() : Sensing.Resolve(h, title, "");
            if (Window == IntPtr.Zero || Input.IsOwnChatCoderWindow(Window)) return "未找到可操作的外部目标窗口";
            Native.GetWindowThreadProcessId(Window, out Pid);
            Started = Native.ProcessStartTicks(Pid);
            Rect = Sensing.VisibleFrame(Window);
            if (Js.GetLong(line, "expectedPid", Pid) != Pid || Js.GetLong(line, "expectedStartTicks", Started) != Started
                || Js.GetLong(line, "lockedHandle", Window.ToInt64()) != Window.ToInt64())
                return "目标进程、句柄或启动时间与观察不一致";
            StrictWindow = Js.GetBool(line, "strictWindow", false);
            string reason = Check(!Js.GetBool(line, "focusFirst", false));
            if (reason.Length > 0) return reason;
            Dictionary<string,object> req = Js.Object(line);
            req["handle"] = Window.ToInt64();
            req["lockedHandle"] = Window.ToInt64();
            req["expectedPid"] = Pid;
            req["expectedStartTicks"] = Started;
            req["requireForeground"] = true;
            req["allowSelf"] = false;
            if (kind == "click" || kind == "drag" || kind == "scroll")
            {
                string xKey = kind == "drag" ? "x1" : "x", yKey = kind == "drag" ? "y1" : "y";
                X = Js.GetInt(line, xKey, int.MinValue);
                Y = Js.GetInt(line, yKey, int.MinValue);
                if (kind == "scroll" && !req.ContainsKey("x") && !req.ContainsKey("y"))
                {
                    X = Rect.Left + (Rect.Right - Rect.Left) / 2;
                    Y = Rect.Top + (Rect.Bottom - Rect.Top) / 2;
                    req["hasPoint"] = true;
                }
                if (X == int.MinValue || Y == int.MinValue) return "缺少完整的物理坐标";
                string expect = Js.GetStr(line, "expectName", "");
                if (req.ContainsKey("targetRect"))
                {
                    int oldX = X, oldY = Y;
                    reason = Translate(Js.GetIntList(line, "targetRect"), Rect, kind, expect, ref X, ref Y);
                    if (reason.Length > 0) return reason;
                    Moved = X != oldX || Y != oldY;
                    if (Moved)
                    {
                        if (!At(Window, X, Y, true)) return "平移后的坐标被遮挡";
                        req["requireExact"] = true;
                        req["sinceFrame"] = 0;
                    }
                }
                if (kind == "click" && expect.Length != 0) req["strictHit"] = true;
                long ts = Js.GetLong(line, "frameTsMs", 0);
                if (!Moved && ts > 0 && (Now() < ts || Now() - ts > MaxAgeMs))
                {
                    string check = StreamBuffer.GuardCheck(Js.GetLong(line, "sinceFrame", 0), X - 16, Y - 16, 32, 32);
                    if (Js.GetBool(check, "mutated", false)) return "参考帧已过期且落点区域突变";
                    if (!Js.GetBool(check, "hasBaseline", false))
                    {
                        if (kind != "click" || expect.Length == 0) return "参考帧已过期且无可用基线，请重新观察";
                        req["requireExact"] = true;
                    }
                }
                if (StrictWindow && !At(Window, X, Y, true)) return "目标点已被遮挡或不属于锁定窗口";
                if (kind == "drag" && !At(Window, Js.GetInt(line,"x2",int.MinValue), Js.GetInt(line,"y2",int.MinValue),true))
                    return "拖拽终点不在目标窗口内";
                req[xKey] = X; req[yKey] = Y;
            }
            line = Js.Json().Serialize(req);
            return "";
        }
    }
}
