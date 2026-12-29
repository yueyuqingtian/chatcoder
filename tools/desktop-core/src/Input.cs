// Execution layer: mouse and keyboard injection, plus UIA pattern fallbacks.
//
// WHY SendInput: it produces real input events through the system input queue, so it works
// with applications that ignore synthetic window messages. Text is delivered with
// KEYEVENTF_UNICODE, which types CJK literally instead of going through the clipboard
// (clipboard mode is available as an explicit opt-in for apps that reject Unicode input).
//
// SAFETY: every write operation resolves a target window and, unless the caller explicitly
// opts out, refuses to act when that window is not foreground. This prevents the classic
// failure where an agent types a message into whatever window happened to have focus.
// It is deliberately a refusal rather than a silent focus change: the caller decides
// whether focusing is acceptable.

using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace DesktopCore
{
    internal static partial class Input
    {
        private static readonly uint SelfPid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
        private static readonly uint OwnerPid = ReadEnvPid("CHATCODER_OWNER_PID");
        private static readonly uint MainPid = ReadEnvPid("CHATCODER_MAIN_PID");
        private static readonly uint ServerPid = ReadEnvPid("CHATCODER_SERVER_PID");

        private static uint ReadEnvPid(string name)
        {
            uint v;
            string raw = Environment.GetEnvironmentVariable(name);
            return (!string.IsNullOrEmpty(raw) && uint.TryParse(raw.Trim(), out v)) ? v : 0;
        }

        /// <summary>
        /// plan-r0108-14：判定给定窗口句柄是否属于 ChatCoder 主窗口自身（不自动最小化，仅做防误点硬护栏）。
        /// </summary>
        public static bool IsOwnChatCoderWindow(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            IntPtr root = Native.GetAncestor(hwnd, Native.GA_ROOT);
            if (root != IntPtr.Zero) hwnd = root;

            uint pid;
            Native.GetWindowThreadProcessId(hwnd, out pid);
            if (pid == 0) return false;

            StringBuilder titleSb = new StringBuilder(256);
            Native.GetWindowTextW(hwnd, titleSb, 256);
            string title = titleSb.ToString();
            // 透明悬浮指示层不视为阻断主窗（其本身穿透点击）
            if (title.IndexOf("overlay", StringComparison.OrdinalIgnoreCase) >= 0)
                return false;

            if (pid == SelfPid || (OwnerPid > 0 && pid == OwnerPid)
                || (MainPid > 0 && pid == MainPid) || (ServerPid > 0 && pid == ServerPid))
            {
                return true;
            }
            string proc = Sensing.ProcName(pid);
            if (proc.Equals("chatcoder", StringComparison.OrdinalIgnoreCase))
                return true;
            if (proc.Equals("electron", StringComparison.OrdinalIgnoreCase)
                && title.IndexOf("chatcoder", StringComparison.OrdinalIgnoreCase) >= 0)
                return true;
            return false;
        }

        /// <summary>
        /// plan-r0108-14：点击/输入/按键前防误触 ChatCoder 自身硬护栏；若传入了外部业务窗口 lockedHandle 则尝试切回后再复检。
        /// </summary>
        public static bool EnsureNotOwnWindow(bool hasPoint, int x, int y, long lockedHandle, string reqTitle, bool allowSelf, out string blockErr)
        {
            blockErr = "";
            if (allowSelf) return true;
            if (!string.IsNullOrEmpty(reqTitle) && reqTitle.IndexOf("chatcoder", StringComparison.OrdinalIgnoreCase) >= 0)
                return true;

            for (int attempt = 0; attempt < 2; attempt++)
            {
                bool fgOwn = IsOwnChatCoderWindow(Native.GetForegroundWindow());
                bool ptOwn = false;
                if (hasPoint)
                {
                    Native.POINT pt;
                    pt.X = x; pt.Y = y;
                    ptOwn = IsOwnChatCoderWindow(Native.WindowFromPoint(pt));
                }
                if (!fgOwn && !ptOwn) return true;

                if (attempt == 0 && lockedHandle > 0)
                {
                    IntPtr ext = new IntPtr(lockedHandle);
                    if (ext != IntPtr.Zero && !IsOwnChatCoderWindow(ext))
                    {
                        Sensing.Focus(ext);
                        Program.Pause(60);
                        continue;
                    }
                }
                blockErr = "目标点或前台窗口属于 ChatCoder 自身，已拦截防误点（如确需操作请先切回目标软件）";
                return false;
            }
            blockErr = "目标点或前台窗口属于 ChatCoder 自身，已拦截防误点（如确需操作请先切回目标软件）";
            return false;
        }

        /// <summary>当前焦点控件的快速 UIA 读回快照（plan-r0108-14）。</summary>
        internal sealed class FocusedInfo
        {
            public string Name = "";
            public string Ct = "";
            public bool IsPassword;
            public bool HasValue, CanClear;
            public string RuntimeId = "";
            public string Value = "";

            internal bool IsSame(FocusedInfo other)
            {
                return RuntimeId.Length > 0 && RuntimeId == other.RuntimeId && Ct == other.Ct && IsPassword == other.IsPassword;
            }
        }

        public static FocusedInfo ReadFocusedInfo()
        {
            FocusedInfo info = new FocusedInfo();
            try
            {
                AutomationElement el = AutomationElement.FocusedElement;
                if (el == null) return info;
                try { info.Name = el.Current.Name ?? ""; } catch { }
                try { info.Ct = Sensing.CtName(el.Current.ControlType); } catch { }
                try { info.IsPassword = el.Current.IsPassword; } catch { }
                try { info.RuntimeId = string.Join(".", el.GetRuntimeId()); } catch { }
                object pat;
                bool editableType = info.Ct == "Edit" || info.Ct == "ComboBox" || info.Ct == "Document" || info.Ct == "Custom";
                if (el.TryGetCurrentPattern(ValuePattern.Pattern, out pat))
                {
                    var value = ((ValuePattern)pat).Current;
                    info.CanClear = editableType && !value.IsReadOnly;
                    if (!info.IsPassword)
                    {
                        info.Value = value.Value ?? "";
                        info.HasValue = true;
                    }
                }
                else if (editableType && el.TryGetCurrentPattern(TextPattern.Pattern, out pat))
                {
                    var readOnly = ((TextPattern)pat).DocumentRange.GetAttributeValue(TextPattern.IsReadOnlyAttribute);
                    info.CanClear = readOnly is bool && !(bool)readOnly;
                }
                else if (info.IsPassword && info.Ct == "Edit") info.CanClear = true;
            }
            catch { }
            return info;
        }

        private static bool TryOpenClipboard()
        {
            for (int i = 0; i < 6; i++)
            {
                if (Native.OpenClipboard(IntPtr.Zero)) return true;
                Program.Pause(10);
            }
            return false;
        }

        private static bool WriteClipboardUnicodeLocked(string text)
        {
            string safe = text ?? "";
            int bytes = (safe.Length + 1) * 2;
            IntPtr hMem = Native.GlobalAlloc(Native.GMEM_MOVEABLE, new UIntPtr((uint)bytes));
            if (hMem == IntPtr.Zero) return false;
            IntPtr ptr = Native.GlobalLock(hMem);
            if (ptr == IntPtr.Zero)
            {
                Native.GlobalFree(hMem);
                return false;
            }
            try
            {
                char[] chars = new char[safe.Length + 1];
                safe.CopyTo(0, chars, 0, safe.Length);
                chars[safe.Length] = '\0';
                Marshal.Copy(chars, 0, ptr, chars.Length);
            }
            finally
            {
                Native.GlobalUnlock(hMem);
            }
            if (!Native.EmptyClipboard() || Native.SetClipboardData(Native.CF_UNICODETEXT, hMem) == IntPtr.Zero)
            {
                Native.GlobalFree(hMem);
                return false;
            }
            return true;
        }

        /// <summary>
        /// plan-r0108-14：长文本（>=20 字且非密码框）剪贴板安全粘贴，粘贴前备份用户原有剪贴板文本并在完成后自动还原。
        /// </summary>
        public static bool PasteTextWithRestore(string text)
        {
            if (string.IsNullOrEmpty(text)) return false;
            bool hadBackup = false;
            string backup = null;
            if (!TryOpenClipboard()) return false;
            try
            {
                if (Native.IsClipboardFormatAvailable(Native.CF_UNICODETEXT))
                {
                    IntPtr hData = Native.GetClipboardData(Native.CF_UNICODETEXT);
                    if (hData != IntPtr.Zero)
                    {
                        IntPtr p = Native.GlobalLock(hData);
                        if (p != IntPtr.Zero)
                        {
                            try
                            {
                                backup = Marshal.PtrToStringUni(p);
                                hadBackup = true;
                            }
                            finally { Native.GlobalUnlock(hData); }
                        }
                    }
                }
                if (!WriteClipboardUnicodeLocked(text)) return false;
            }
            finally
            {
                Native.CloseClipboard();
            }

            try
            {
                Keys("ctrl+v");
                Program.Pause(45);
                return true;
            }
            finally
            {
                if (TryOpenClipboard())
                {
                    try
                    {
                        if (hadBackup) WriteClipboardUnicodeLocked(backup);
                        else Native.EmptyClipboard();
                    }
                    finally { Native.CloseClipboard(); }
                }
            }
        }

        /// <summary>
        /// plan-r0108-14：防丢字可靠输入管线——自动填充弹窗逃逸 + 安全清空 + 分节奏键入/剪贴板粘贴 + UIA 回读与缺尾字自愈。
        /// </summary>
        public static void DeliverTextVerified(
            string text, int charDelayMs, bool clearFirst, bool useClipboard, bool triggerSearch,
            bool canReclick, int clickX, int clickY,
            out int typedCount, out bool usedPaste, out bool verified, out bool healed, out FocusedInfo afterInfo)
        {
            typedCount = 0;
            usedPaste = false;
            verified = false;
            healed = false;
            afterInfo = new FocusedInfo();
            if (string.IsNullOrEmpty(text)) return;

            // 1. 输入前检查焦点是否被浏览器自动填充下拉项劫持
            FocusedInfo pre = ReadFocusedInfo();
            if (pre.Ct == "ListItem" || pre.Ct == "MenuItem")
            {
                Keys("ESC");
                Program.Pause(45);
                if (canReclick)
                {
                    if (!MoveTo(clickX, clickY) || !EnsureAt(clickX, clickY) || !Press("left", 1)) return;
                    Program.Pause(60);
                }
                pre = ReadFocusedInfo();
            }

            // 2. 可靠清空（Ctrl+A + BackSpace）；仅在焦点为可编辑/空类型控件时发送，防止误触发整页全选或浏览器后退
            if (clearFirst)
            {
                // plan-core4-1228：同窗内目标可能在全选后变化，未确认可编辑性时不能删除已有内容。
                if (!pre.CanClear || pre.RuntimeId.Length == 0)
                {
                    if (FrameFence.Active != null) FrameFence.Active.Failure = "未确认焦点位于可编辑控件，未执行清空";
                    return;
                }
                if (Keys("ctrl+a").Length > 0 || Program.Pause(35)) return;
                FocusedInfo selected = ReadFocusedInfo();
                if (!pre.IsSame(selected) || !selected.CanClear) return;
                if (Keys("BACKSPACE").Length > 0 || Program.Pause(25)) return;
                FocusedInfo empty = ReadFocusedInfo();
                if (!pre.IsSame(empty) || !empty.CanClear || (empty.HasValue && !string.IsNullOrEmpty(empty.Value))) return;
            }

            // 3. 长非密码文本优先剪贴板安全粘贴，短文本或密码框走 CJK 14ms / ASCII 5ms 节奏键入
            bool tryPaste = useClipboard && !pre.IsPassword && text.Length >= 20;
            if (tryPaste && PasteTextWithRestore(text))
            {
                usedPaste = true;
                typedCount = text.Length;
                if (triggerSearch)
                {
                    TypeText(" ", 10);
                    Program.Pause(25);
                    Keys("BACKSPACE");
                }
            }
            else
            {
                typedCount = TypeText(text, charDelayMs);
            }

            // 4. UIA 回读校验与丢尾字/落空自动自愈（密码框绝不读回明文）
            Program.Pause(45);
            afterInfo = ReadFocusedInfo();
            if (clearFirst && (!pre.IsSame(afterInfo) || (pre.HasValue && !afterInfo.HasValue)))
            {
                if (FrameFence.Active != null) FrameFence.Active.Failure = "输入后焦点或回读能力已改变，已停止后续动作";
                typedCount = 0;
                return;
            }
            if (!Program.Interrupted && afterInfo.HasValue && !afterInfo.IsPassword)
            {
                string actual = afterInfo.Value ?? "";
                if (actual == text)
                {
                    verified = true;
                }
                else if (clearFirst && actual.Length > 0 && actual.Length < text.Length
                         && text.StartsWith(actual, StringComparison.Ordinal))
                {
                    // plan-core4-1228：异步表单可能延迟回读，不能仅凭前缀判断少打并重输。
                    if (Program.Pause(55)) return;
                    FocusedInfo latest = ReadFocusedInfo();
                    verified = pre.IsSame(latest) && latest.HasValue && latest.Value == text;
                    if (verified) afterInfo = latest;
                }
                // plan-core4-1228：空回读可能来自异步渲染。再次点击或重放全部文本有重复提交风险。
            }
        }
        /// <summary>Result of resolving and validating a write target.</summary>
        internal sealed class Target
        {
            public IntPtr Handle = IntPtr.Zero;
            public uint Pid;
            public long StartTicks;
            public string Title = "";
            public string ProcessName = "";
            public bool IsForeground;
            public bool IsOwnedPopup;
            public string Error = "";
        }

        public static Target ResolveTarget(long handle, string title, string processName, bool requireForeground)
        {
            return ResolveTarget(handle, title, processName, requireForeground, 0, 0);
        }

        public static Target ResolveTarget(long handle, string title, string processName, bool requireForeground,
                                           uint expectedPid, long expectedStartTicks)
        {
            Target t = new Target();
            IntPtr h = Sensing.Resolve(handle, title, processName);

            if (h == IntPtr.Zero)
            {
                // No target specified: allowed only when the caller did not demand proof.
                // This is the "click where the user is already looking" case.
                if (string.IsNullOrEmpty(title) && string.IsNullOrEmpty(processName) && handle == 0)
                {
                    IntPtr fg = Native.GetForegroundWindow();
                    t.IsForeground = true;
                    if (fg != IntPtr.Zero)
                    {
                        uint fgPid;
                        Native.GetWindowThreadProcessId(fg, out fgPid);
                        t.Pid = fgPid;
                        t.StartTicks = Native.ProcessStartTicks(fgPid);
                    }
                    return t;
                }
                t.Error = "未找到目标窗口"
                    + (string.IsNullOrEmpty(title) ? "" : ("（标题包含 \"" + title + "\"）"))
                    + (string.IsNullOrEmpty(processName) ? "" : ("（进程 " + processName + "）"));
                return t;
            }

            t.Handle = h;
            StringBuilder sb = new StringBuilder(512);
            Native.GetWindowTextW(h, sb, 512);
            t.Title = sb.ToString();
            uint pid;
            Native.GetWindowThreadProcessId(h, out pid);
            t.Pid = pid;
            t.StartTicks = Native.ProcessStartTicks(pid);
            t.ProcessName = Sensing.ProcName(pid);

            // plan-dkbw-1226：校验窗口身份三元组 (HWND, PID, StartTicks)，防止窗口关闭后操作系统复用旧 HWND
            if (expectedPid > 0 && pid != expectedPid)
            {
                t.Error = "目标窗口进程已变更（预期 PID=" + expectedPid + "，实际 PID=" + pid + "），句柄可能已被复用，已中止操作";
                return t;
            }
            if (expectedStartTicks > 0 && t.StartTicks != expectedStartTicks)
            {
                t.Error = "目标窗口进程实例已重启或句柄已被复用，已中止操作";
                return t;
            }

            IntPtr fgNow = Native.GetForegroundWindow();
            t.IsForeground = (fgNow == h);
            if (!t.IsForeground && fgNow != IntPtr.Zero && Native.IsOwnedPopupOrMenu(fgNow, h))
            {
                t.IsOwnedPopup = true;
                t.IsForeground = true;
            }
            if (requireForeground && !t.IsForeground)
            {
                t.Error = "目标窗口不在前台（" + t.Title + "）。出于安全考虑已拒绝输入；"
                        + "请先用 desktop_focus 激活该窗口，或确认后重试。";
            }
            return t;
        }

        // 最近一次 MoveTo 的落点读回：点击 / 移动 / 拖动的响应据此报告「光标实际停在哪、差了多少」
        public static int LastX, LastY;
        public static int LastErr;
        // 校正前 SendInput 本身的落点偏差（calib 自检据此评估归一化公式的质量）
        public static int LastRawErr;
        public static bool LastCorrected;

    }
}
