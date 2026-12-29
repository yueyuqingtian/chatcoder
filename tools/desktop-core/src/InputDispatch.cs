// plan-core4-1228：按职责拆分桌面内核，保持同一管道、状态与互斥边界。
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace DesktopCore
{
    internal static partial class Input
    {
        public static bool MoveTo(int x, int y)
        {
            return MoveTo(x, y, true);
        }

        /// <summary>
        /// 把光标移到屏幕物理像素 (x, y)，并读回系统实际位置。
        ///
        /// 为什么要读回（plan-20261019-desktop-targeting）：SendInput 的绝对坐标要经过 0..65535 归一化再由系统
        /// 反算回像素，多显示器、混合 DPI 或个别驱动下会差几个像素，而「发出去的坐标」与「光标实际所在」之间
        /// 过去没有任何校验。这里读回光标，不一致就用 SetCursorPos（本进程是 Per-Monitor-V2，按物理像素）直接校正，
        /// 并把偏差记到 LastErr 供调用方上报。拖动的中间步骤传 verify=false 以免拖慢手势。
        /// </summary>
        public static bool MoveTo(int x, int y, bool verify)
        {
            int nx, ny;
            Native.Normalize(x, y, out nx, out ny);
            bool ok = Native.Send(new[] {
                Native.MouseInput(Native.MOUSEEVENTF_MOVE | Native.MOUSEEVENTF_ABSOLUTE | Native.MOUSEEVENTF_VIRTUALDESK, nx, ny, 0)
            });
            if (!ok || !verify) return ok;

            Native.POINT p = new Native.POINT();
            bool landed = false;
            // plan-r0108-3：缩减光标确认轮询次数（最多 4ms），未落点时立即 SetCursorPos 校正，大幅提速连续点击。
            for (int i = 0; i < 3; i++)
            {
                if (Native.GetCursorPos(out p) && p.X == x && p.Y == y) { landed = true; break; }
                if (Program.Pause(1)) return false;
            }
            LastCorrected = false;
            LastRawErr = Math.Max(Math.Abs(p.X - x), Math.Abs(p.Y - y));
            if (!landed)
            {
                if (Program.Interrupted || !Native.SetCursorPos(x, y)) return false;
                LastCorrected = true;
                if (Program.Pause(1) || !Native.GetCursorPos(out p)) return false;
            }
            LastX = p.X; LastY = p.Y;
            LastErr = Math.Max(Math.Abs(p.X - x), Math.Abs(p.Y - y));
            if (LastErr != 0 || Program.Interrupted) return false;
            FrameFence.ExpectPointer(x, y);
            return true;
        }

        /// <summary>
        /// 按下之前再确认一次光标就在目标点上，不在就用 SetCursorPos 拉回来。
        ///
        /// 为什么需要（plan-20261019-desktop-targeting）：从 MoveTo 到真正按下之间要等悬停态生效、还要做点击点命中测试
        /// （最长 250 ms），这段时间里用户的真实鼠标一动，按下就落在别处。点击前最后一刻读回并校正，
        /// 把「被用户碰了一下鼠标」造成的偏移压到最小。校正过才会改写 LastX / LastY / LastErr。
        /// </summary>
        public static bool EnsureAt(int x, int y)
        {
            Native.POINT p = new Native.POINT();
            if (!Native.GetCursorPos(out p) || Program.Interrupted) return false;
            FrameFence.ExpectPointer(x, y);
            if (p.X == x && p.Y == y) return true;
            if (Program.Interrupted || !Native.SetCursorPos(x, y)) return false;
            LastCorrected = true;
            if (Program.Pause(2) || !Native.GetCursorPos(out p)) return false;
            LastX = p.X; LastY = p.Y;
            LastErr = Math.Max(Math.Abs(p.X - x), Math.Abs(p.Y - y));
            return LastErr == 0;
        }

        public static bool Click(int x, int y, string button, int count, bool restoreCursor)
        {
            Native.POINT original;
            original.X = 0; original.Y = 0;
            GetCursor(out original);

            if (!MoveTo(x, y) || Program.Pause(8) || !EnsureAt(x, y)) return false;
            bool ok = Press(button, count);

            if (restoreCursor && !Program.Interrupted) Native.SetCursorPos(original.X, original.Y);
            return ok;
        }

        /// <summary>
        /// 在当前光标位置按下并抬起（不移动鼠标）。与移动拆开，调用方可在悬停态生效后、按下之前
        /// 采样画面（plan-20261019-desktop-precision）：悬停效果不会被误算成点击引起的变化。
        /// 按下与抬起之间留 10 ms，贴近真实点击，个别按下即开始计时的控件不再漏判。
        /// </summary>
        public static bool Press(string button, int count)
        {
            uint down, up;
            switch ((button ?? "left").ToLowerInvariant())
            {
                case "right": down = Native.MOUSEEVENTF_RIGHTDOWN; up = Native.MOUSEEVENTF_RIGHTUP; break;
                case "middle": down = Native.MOUSEEVENTF_MIDDLEDOWN; up = Native.MOUSEEVENTF_MIDDLEUP; break;
                default: down = Native.MOUSEEVENTF_LEFTDOWN; up = Native.MOUSEEVENTF_LEFTUP; break;
            }

            // 按键事件只带按钮标志、不带 ABSOLUTE：位置由前面的 MoveTo 决定。
            // 旧写法给按键事件也挂了 ABSOLUTE|VIRTUALDESK 且坐标为 (0,0)，一旦系统把它当作位置事件处理，
            // 点击就会落到屏幕左上角——这是不必要的风险（plan-20261019-desktop-targeting）。
            bool ok = true;
            for (int i = 0; i < Math.Max(1, count); i++)
            {
                if (!Native.Send(new[] { Native.MouseInput(down, 0, 0, 0) })) return false;
                Program.Pause(10);
                ok &= Native.SendRelease(new[] { Native.MouseInput(up, 0, 0, 0) });
                if (!ok || Program.Interrupted) return false;
                if (i + 1 < count) Program.Pause(60);
            }
            return ok;
        }

        private static void GetCursor(out Native.POINT p)
        {
            p = new Native.POINT();
            try { Native.GetCursorPos(out p); }
            catch { }
        }

        public static bool Scroll(int x, int y, int delta, bool horizontal)
        {
            return MoveTo(x, y) && !Program.Pause(20) && EnsureAt(x, y) && Wheel(delta, horizontal);
        }

        /// <summary>在当前光标位置滚动滚轮（不移动鼠标），用法同 Press。</summary>
        public static bool Wheel(int delta, bool horizontal)
        {
            uint flag = horizontal ? Native.MOUSEEVENTF_HWHEEL : Native.MOUSEEVENTF_WHEEL;
            return Native.Send(new[] { Native.MouseInput(flag, 0, 0, (uint)delta) });
        }

        public static bool Drag(int x1, int y1, int x2, int y2, int durationMs)
        {
            if (!MoveTo(x1, y1) || Program.Pause(40) || !EnsureAt(x1, y1)) return false;
            if (!Native.Send(new[] { Native.MouseInput(Native.MOUSEEVENTF_LEFTDOWN, 0, 0, 0) })) return false;
            bool ok = true;
            try
            {
                durationMs = Math.Min(3000, Math.Max(10, durationMs));
                int steps = Math.Max(4, Math.Min(40, durationMs / 15));
                for (int i = 1; i <= steps; i++)
                {
                    int px = x1 + (x2 - x1) * i / steps;
                    int py = y1 + (y2 - y1) * i / steps;
                    if (!MoveTo(px, py, i == steps) || Program.Pause(Math.Max(1, durationMs / steps)))
                    { ok = false; break; }
                }
            }
            finally
            {
                ok &= Native.SendRelease(new[] { Native.MouseInput(Native.MOUSEEVENTF_LEFTUP, 0, 0, 0) });
            }
            return ok;
        }

        /// <summary>
        /// Types a string with KEYEVENTF_UNICODE so non-ASCII arrives intact.
        /// plan-r0108-14：charDelayMs &lt; 0 时启用自适应防丢字节奏（CJK/非 ASCII 14ms，ASCII 5ms），消除 0ms 突发吞末字。
        /// </summary>
        public static int TypeText(string text, int charDelayMs)
        {
            if (string.IsNullOrEmpty(text)) return 0;
            int sent = 0;

            for (int i = 0; i < text.Length; i++)
            {
                if (Program.Interrupted) break;
                char c = text[i];
                if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    char low = text[++i];
                    Native.INPUT[] sp = new Native.INPUT[4];
                    sp[0] = Native.KeyInput(0, c, Native.KEYEVENTF_UNICODE);
                    sp[1] = Native.KeyInput(0, low, Native.KEYEVENTF_UNICODE);
                    sp[2] = Native.KeyInput(0, c, Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP);
                    sp[3] = Native.KeyInput(0, low, Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP);
                    if (!Native.Send(sp)) break;
                    sent += 2;
                    int d = charDelayMs < 0 ? 14 : charDelayMs;
                    if (d > 0) Program.Pause(d);
                    continue;
                }

                if (c == '\n' || c == '\r')
                {
                    if (!PressVirtualKey(0x0D)) break;
                    sent++;
                    if (c == '\r' && i + 1 < text.Length && text[i+1] == '\n') { i++; sent++; }
                    int d = charDelayMs < 0 ? 10 : charDelayMs;
                    if (d > 0) Program.Pause(d);
                    continue;
                }
                if (c == '\t')
                {
                    if (!PressVirtualKey(0x09)) break;
                    sent++;
                    int d = charDelayMs < 0 ? 10 : charDelayMs;
                    if (d > 0) Program.Pause(d);
                    continue;
                }

                Native.INPUT[] pair = new Native.INPUT[2];
                pair[0] = Native.KeyInput(0, c, Native.KEYEVENTF_UNICODE);
                pair[1] = Native.KeyInput(0, c, Native.KEYEVENTF_UNICODE | Native.KEYEVENTF_KEYUP);
                if (!Native.Send(pair)) break;
                sent++;
                int delay = charDelayMs < 0 ? (c > 0x7F ? 14 : 5) : charDelayMs;
                if (delay > 0) Program.Pause(delay);
            }
            return sent;
        }

        private static readonly System.Collections.Generic.Dictionary<string, ushort> VkMap =
            new System.Collections.Generic.Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase)
        {
            {"ENTER", 0x0D}, {"RETURN", 0x0D}, {"TAB", 0x09}, {"ESC", 0x1B}, {"ESCAPE", 0x1B},
            {"SPACE", 0x20}, {"BACKSPACE", 0x08}, {"DELETE", 0x2E}, {"DEL", 0x2E}, {"INSERT", 0x2D},
            {"HOME", 0x24}, {"END", 0x23}, {"PAGEUP", 0x21}, {"PAGEDOWN", 0x22},
            {"UP", 0x26}, {"DOWN", 0x28}, {"LEFT", 0x25}, {"RIGHT", 0x27},
            {"CTRL", 0x11}, {"CONTROL", 0x11}, {"SHIFT", 0x10}, {"ALT", 0x12},
            {"LWIN", 0x5B}, {"WIN", 0x5B}, {"RWIN", 0x5C},
            {"F1", 0x70}, {"F2", 0x71}, {"F3", 0x72}, {"F4", 0x73}, {"F5", 0x74}, {"F6", 0x75},
            {"F7", 0x76}, {"F8", 0x77}, {"F9", 0x78}, {"F10", 0x79}, {"F11", 0x7A}, {"F12", 0x7B},
        };

        private static bool PressVirtualKey(ushort vk)
        {
            return Native.Send(new[] {
                Native.KeyInput(vk, 0, 0),
                Native.KeyInput(vk, 0, Native.KEYEVENTF_KEYUP),
            });
        }

        /// <summary>
        /// Parses "ctrl+shift+s" / "ENTER" / "alt+F4" style key chords and sends them as one
        /// combination: modifiers are held down for the whole chord rather than pressed in
        /// sequence, which is what applications expect.
        /// </summary>
        public static string Keys(string chord)
        {
            if (string.IsNullOrEmpty(chord)) return "未提供按键";
            string[] parts = chord.Split(new[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) return "未提供按键";

            var mods = new System.Collections.Generic.List<ushort>();
            var keys = new System.Collections.Generic.List<ushort>();

            foreach (string raw in parts)
            {
                string p = raw.Trim();
                if (p.Length == 0) continue;

                if (p.Length == 1)
                {
                    char c = char.ToUpperInvariant(p[0]);
                    if (c == '^') { mods.Add(0x11); continue; }
                    if (c == '%') { mods.Add(0x12); continue; }
                    if (c == '+') { mods.Add(0x10); continue; }
                    keys.Add((ushort)c);
                    continue;
                }

                ushort vk;
                if (VkMap.TryGetValue(p, out vk))
                {
                    bool isMod = (p.Equals("CTRL", StringComparison.OrdinalIgnoreCase)
                               || p.Equals("CONTROL", StringComparison.OrdinalIgnoreCase)
                               || p.Equals("SHIFT", StringComparison.OrdinalIgnoreCase)
                               || p.Equals("ALT", StringComparison.OrdinalIgnoreCase)
                               || p.Equals("WIN", StringComparison.OrdinalIgnoreCase));
                    if (isMod) mods.Add(vk); else keys.Add(vk);
                    continue;
                }
                return "未知按键: " + p;
            }

            if (keys.Count == 0) return "未提供有效按键";

            int down = 0;
            try
            {
                foreach (ushort m in mods)
                {
                    if (!Native.Send(new[] { Native.KeyInput(m, 0, 0) })) return "修饰键发送中止";
                    down++;
                }
                foreach (ushort k in keys)
                    if (!Native.Send(new[] {
                        Native.KeyInput(k, 0, 0),
                        Native.KeyInput(k, 0, Native.KEYEVENTF_KEYUP),
                    })) return "按键发送中止";
            }
            finally
            {
                for (int i = down - 1; i >= 0; i--)
                    Native.SendRelease(new[] { Native.KeyInput(mods[i], 0, Native.KEYEVENTF_KEYUP) });
            }

            return "";
        }

        /// <summary>
        /// 按键序列：空格分隔的多个按键依次发送（"TAB TAB TAB"、"DOWN DOWN ENTER"、"ctrl+c ctrl+v"），
        /// repeat 把整串重复若干次（1–50）。返回错误文本，空串表示全部发送成功；pressed 为成功发出的按键次数。
        ///
        /// 为什么要支持（plan-20261019-desktop-targeting）：模型习惯把连按写成「TAB TAB TAB」或额外传 repeat，
        /// 旧实现把整串当成一个未知按键报错，或忽略 repeat 只按一次却回报成功，模型据此误判焦点位置。
        /// </summary>
        public static string KeysSeq(string raw, int repeat, out int pressed)
        {
            pressed = 0;
            if (string.IsNullOrEmpty(raw) || raw.Trim().Length == 0) return "未提供按键";
            // 「ctrl + a」这类带空格的写法先收成「ctrl+a」，免得被当成三个按键
            raw = System.Text.RegularExpressions.Regex.Replace(raw, @"\s*\+\s*", "+");
            string[] chords = raw.Split(new char[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
            if (chords.Length == 0) return "未提供按键";
            if (repeat < 1) repeat = 1;
            if (repeat > 50) repeat = 50;
            bool many = chords.Length * repeat > 1;
            for (int r = 0; r < repeat; r++)
            {
                for (int c = 0; c < chords.Length; c++)
                {
                    string err = Keys(chords[c]);
                    if (err.Length > 0) return err;
                    pressed++;
                    if (many && Program.Pause(35)) return Program.StopReason();
                }
            }
            return "";
        }

        /// <summary>
        /// Sets text through the UIA ValuePattern. This works without the window being
        /// foreground and without stealing focus, so it is the preferred path for filling
        /// text fields when the control exposes the pattern.
        /// </summary>
        public static string SetValuePattern(IntPtr root, string automationId, string nameContains, string text)
        {
            AutomationElement el = AutomationElement.FromHandle(root);
            CacheRequest cr = new CacheRequest();
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.TreeScope = TreeScope.Element | TreeScope.Descendants;
            cr.TreeFilter = Automation.ControlViewCondition;

            using (cr.Activate())
            {
                AutomationElementCollection col = el.FindAll(TreeScope.Descendants, Automation.ControlViewCondition);
                for (int i = 0; i < col.Count; i++)
                {
                    AutomationElement e;
                    try { e = col[i]; } catch { continue; }

                    string id = "", nm = "";
                    try { id = e.Cached.AutomationId ?? ""; nm = e.Cached.Name ?? ""; } catch { continue; }

                    bool idOk = !string.IsNullOrEmpty(automationId) && id == automationId;
                    bool nameOk = !string.IsNullOrEmpty(nameContains)
                                  && nm.IndexOf(nameContains, StringComparison.OrdinalIgnoreCase) >= 0;
                    if (string.IsNullOrEmpty(automationId) && string.IsNullOrEmpty(nameContains)) continue;
                    if (!idOk && !nameOk) continue;

                    try
                    {
                        object pattern;
                        if (e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                        {
                            ((ValuePattern)pattern).SetValue(text);
                            return "";
                        }
                    }
                    catch (Exception ex) { return "UIA 设置值失败: " + ex.Message; }
                }
            }
            return "未找到支持 ValuePattern 的控件";
        }

        /// <summary>Invokes a control through UIA without moving the mouse.</summary>
        public static string InvokePattern(IntPtr root, string automationId, string nameContains)
        {
            AutomationElement el = AutomationElement.FromHandle(root);
            CacheRequest cr = new CacheRequest();
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.TreeScope = TreeScope.Element | TreeScope.Descendants;
            cr.TreeFilter = Automation.ControlViewCondition;

            using (cr.Activate())
            {
                AutomationElementCollection col = el.FindAll(TreeScope.Descendants, Automation.ControlViewCondition);
                for (int i = 0; i < col.Count; i++)
                {
                    AutomationElement e;
                    try { e = col[i]; } catch { continue; }
                    string id = "", nm = "";
                    try { id = e.Cached.AutomationId ?? ""; nm = e.Cached.Name ?? ""; } catch { continue; }

                    bool idOk = !string.IsNullOrEmpty(automationId) && id == automationId;
                    bool nameOk = !string.IsNullOrEmpty(nameContains)
                                  && nm.IndexOf(nameContains, StringComparison.OrdinalIgnoreCase) >= 0;
                    if (string.IsNullOrEmpty(automationId) && string.IsNullOrEmpty(nameContains)) continue;
                    if (!idOk && !nameOk) continue;

                    try
                    {
                        object pattern;
                        // Fully qualified: this method is itself named InvokePattern, so the
                        // bare type name would resolve to the method.
                        if (e.TryGetCurrentPattern(System.Windows.Automation.InvokePattern.Pattern, out pattern))
                        {
                            ((System.Windows.Automation.InvokePattern)pattern).Invoke();
                            return "";
                        }
                    }
                    catch (Exception ex) { return "UIA 调用失败: " + ex.Message; }
                }
            }
            return "未找到支持 InvokePattern 的控件";
        }
    }
}
