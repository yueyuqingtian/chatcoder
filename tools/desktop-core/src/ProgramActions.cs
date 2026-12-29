// plan-core4-1228：按职责拆分桌面内核，保持同一管道、状态与互斥边界。
using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

namespace DesktopCore
{
    internal static partial class Program
    {
        // ── applications ─────────────────────────────────────────────────────

        private static string FindApp(string line)
        {
            System.Collections.Generic.List<AppHit> hits =
                Apps.Find(Js.GetStr(line, "keyword", ""), Js.GetInt(line, "limit", 10));
            StringBuilder sb = new StringBuilder(2048);
            int n = 0;
            foreach (AppHit h in hits)
            {
                if (n > 0) sb.Append(',');
                sb.Append("{\"name\":\"").Append(Js.Esc(h.Name))
                  .Append("\",\"exe\":\"").Append(Js.Esc(h.Exe))
                  .Append("\",\"score\":").Append(h.Score).Append('}');
                n++;
            }
            return "{\"count\":" + n + ",\"items\":[" + sb + "]}";
        }

        private static string StartApp(string line)
        {
            return Apps.Start(Js.GetStr(line, "exe", ""), Js.GetStr(line, "keyword", ""),
                              Js.GetInt(line, "timeout", 8000));
        }

        // ── execution ops ────────────────────────────────────────────────────

        private static string FocusOp(string line)
        {
            InvalidateUiaCache();
            IntPtr h = Sensing.Resolve(Js.GetLong(line, "handle", 0),
                                       Js.GetStr(line, "title", ""), Js.GetStr(line, "proc", ""));
            if (h == IntPtr.Zero) return "{\"error\":\"未找到目标窗口\"}";
            bool ok = Sensing.Focus(h);
            // Chromium 窗口：后台提前触发网页无障碍树构建，之后取元素时树已就绪
            Sensing.WarmAsync(h);
            return "{\"focused\":" + (ok ? "true" : "false")
                 + ",\"handle\":" + h.ToInt64()
                 + ",\"foreground\":" + (Native.GetForegroundWindow() == h ? "true" : "false") + "}";
        }

        /// <summary>
        /// 字段是否存在（plan-537-2251 M11）：区分「调用方没给坐标」与「给了 0 / 负坐标」。
        /// 副屏位于主屏左侧或上方时负坐标是合法的，不能用 x &lt; 0 当成「未提供」。
        /// </summary>
        private static bool HasField(string line, string key)
        {
            return Js.Field(line, key) != null;
        }

        /// <summary>
        /// focusFirst=true 表示调用方显式授权本次操作主动激活目标窗口：先激活，再做前台校验，
        /// 使「激活 + 操作」一步完成，省掉模型单独跑一次 focus 的往返；
        /// 激活失败时前台校验照样拦截，安全护栏没有被绕过。
        /// </summary>
        private static bool MaybeFocusFirst(string line)
        {
            if (!Js.GetBool(line, "focusFirst", false)) return false;
            Input.Target t0 = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), Js.GetStr(line, "title", ""),
                Js.GetStr(line, "proc", ""), false);
            if (t0.Handle == IntPtr.Zero) return false;
            return Sensing.Focus(t0.Handle);
        }

        private static string WaitClickOp(string line)
        {
            InvalidateUiaCache();
            string text = Js.GetStr(line, "text", "").Trim();
            if (text.Length == 0) return "{\"error\":\"wait_click 缺少 text 参数\",\"dispatched\":false,\"aborted\":true}";
            int timeoutMs = Js.GetInt(line, "timeoutMs", 1800);
            if (timeoutMs < 300) timeoutMs = 300;
            if (timeoutMs > 5000) timeoutMs = 5000;
            int intervalMs = Js.GetInt(line, "intervalMs", 80);
            if (intervalMs < 40) intervalMs = 40;
            if (intervalMs > 300) intervalMs = 300;
            bool preferPopup = Js.GetBool(line, "preferPopup", true);
            bool hasAnchor = HasField(line, "anchorX") && HasField(line, "anchorY");
            int anchorX = Js.GetInt(line, "anchorX", 0);
            int anchorY = Js.GetInt(line, "anchorY", 0);
            string fallbackKeys = Js.GetStr(line, "fallbackKeys", "");
            long lockedHandle = Js.GetLong(line, "lockedHandle", 0);
            uint expectedPid = (uint)Math.Max(0, Js.GetLong(line, "expectedPid", 0));
            long expectedStartTicks = Js.GetLong(line, "expectedStartTicks", 0);
            string reqTitle = Js.GetStr(line, "title", "");
            bool allowSelf = Js.GetBool(line, "allowSelf", false);

            IntPtr target = Sensing.Resolve(Js.GetLong(line, "handle", 0), reqTitle, Js.GetStr(line, "proc", ""));
            if (target == IntPtr.Zero && lockedHandle > 0) target = new IntPtr(lockedHandle);
            if (target == IntPtr.Zero) target = Native.GetForegroundWindow();
            if (target == IntPtr.Zero)
                return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"error\":\"未找到等待下拉的目标窗口\"}";

            if (expectedPid > 0 || expectedStartTicks > 0)
            {
                uint tPid;
                Native.GetWindowThreadProcessId(target, out tPid);
                long tStart = Native.ProcessStartTicks(tPid);
                if ((expectedPid > 0 && tPid != expectedPid) || (expectedStartTicks > 0 && tStart != expectedStartTicks))
                    return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"error\":\"目标窗口身份已变化，已中止等待点击\"}";
            }

            Stopwatch sw = Stopwatch.StartNew();
            while (true)
            {
                if (Cancelled || StreamBuffer.IsUserTookOver())
                    return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"userTookOver\":" + (StreamBuffer.IsUserTookOver() ? "true" : "false") + ",\"waitedMs\":" + sw.ElapsedMilliseconds + "}";

                // plan-dkbw-1226：严格绑定原目标窗口及其合法子弹窗/系统菜单，绝不漂移到任意无关前台窗口
                IntPtr fg = Native.GetForegroundWindow();
                if (fg == IntPtr.Zero || !Native.IsOwnedPopupOrMenu(fg, target))
                    return Refused("等待期间焦点已离开目标窗口");
                IntPtr root = (fg != IntPtr.Zero && !Input.IsOwnChatCoderWindow(fg) && Native.IsOwnedPopupOrMenu(fg, target))
                    ? fg
                    : target;
                string mName, mCt;
                int cx, cy;
                bool ambiguous;
                if (Sensing.FindPopupMatch(root, text, preferPopup, hasAnchor, anchorX, anchorY, 220, out mName, out mCt, out cx, out cy, out ambiguous))
                {
                    string blockErr;
                    if (!Input.EnsureNotOwnWindow(true, cx, cy, lockedHandle, reqTitle, allowSelf, out blockErr))
                    {
                        return "{\"error\":\"" + Js.Esc(blockErr) + "\",\"selfWindowBlocked\":true,\"aborted\":true,\"dispatched\":false}";
                    }
                    if (Interrupted || Native.GetForegroundWindow() != fg || !Input.MoveTo(cx, cy) || !Input.EnsureAt(cx, cy))
                        return Refused("等待目标、焦点或光标发生变化，已停止点击");
                    string liveHit = Sensing.HitBrief(cx, cy, 160);
                    if (!Js.GetBool(liveHit, "enabled", false) || !FrameFence.At(target,cx,cy,false)
                        || StripWsLower(Js.GetStr(liveHit,"n","")) != StripWsLower(mName))
                        return Refused("下拉候选位置、名称或可用状态已改变，未点击");
                    bool ok = Input.Press("left", 1);
                    return "{\"clicked\":" + (ok ? "true" : "false")
                         + ",\"dispatched\":true"
                         + ",\"actionState\":\"" + (ok ? "dispatched_ok" : "dispatched_failed") + "\""
                         + ",\"matched\":\"" + Js.Esc(mName)
                         + "\",\"ct\":\"" + Js.Esc(mCt)
                         + "\",\"at\":[" + cx + "," + cy + "]"
                         + ",\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
                }
                if (ambiguous)
                {
                    return "{\"clicked\":false,\"aborted\":true,\"ambiguous\":true,\"dispatched\":false"
                         + ",\"error\":\"检测到多个同分候选「" + Js.Esc(mName) + "」，已拒绝盲点，请重新观察明确选择\""
                         + ",\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
                }
                if (sw.ElapsedMilliseconds >= timeoutMs) break;
                Pause(intervalMs);
            }

            if (fallbackKeys.Length > 0)
            {
                if (Cancelled || StreamBuffer.IsUserTookOver())
                    return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
                string blockErr;
                if (!Input.EnsureNotOwnWindow(false, 0, 0, lockedHandle, reqTitle, allowSelf, out blockErr))
                {
                    return "{\"error\":\"" + Js.Esc(blockErr) + "\",\"selfWindowBlocked\":true,\"aborted\":true,\"dispatched\":false}";
                }
                // 发送后备按键前再次确认当前前台仍属于目标窗口或其子弹窗
                IntPtr fgAfter = Native.GetForegroundWindow();
                if (fgAfter != IntPtr.Zero && !Native.IsOwnedPopupOrMenu(fgAfter, target))
                    return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"error\":\"等待期间焦点已切离目标窗口，已取消后备按键\",\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
                int pressed;
                string err = Input.KeysSeq(fallbackKeys, 1, out pressed);
                return "{\"clicked\":false,\"dispatched\":true,\"fallbackKeysSent\":" + (err.Length == 0 ? "true" : "false")
                     + (err.Length > 0 ? ",\"keysError\":\"" + Js.Esc(err) + "\"" : "")
                     + ",\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
            }
            return "{\"clicked\":false,\"timedOut\":true,\"dispatched\":false,\"waitedMs\":" + sw.ElapsedMilliseconds + "}";
        }

        private static string ClickOp(string line)
        {
            InvalidateUiaCache();
            int x = Js.GetInt(line, "x", 0), y = Js.GetInt(line, "y", 0);
            bool requireFg = Js.GetBool(line, "requireForeground", true);
            long lockedHandle = Js.GetLong(line, "lockedHandle", 0);
            uint expectedPid = (uint)Math.Max(0, Js.GetLong(line, "expectedPid", 0));
            long expectedStartTicks = Js.GetLong(line, "expectedStartTicks", 0);
            string reqTitle = Js.GetStr(line, "title", "");
            bool allowSelf = Js.GetBool(line, "allowSelf", false);
            bool strictHit = Js.GetBool(line, "strictHit", false);

            // plan-dkbw-1226：先做自窗护栏与窗口身份校验，通过后再尝试聚焦，避免拦截前已把窗口拉到前台
            string blockErr;
            if (!Input.EnsureNotOwnWindow(true, x, y, lockedHandle, reqTitle, allowSelf, out blockErr))
                return "{\"error\":\"" + Js.Esc(blockErr) + "\",\"selfWindowBlocked\":true,\"aborted\":true,\"dispatched\":false}";

            Input.Target preTarget = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), false, expectedPid, expectedStartTicks);
            if (preTarget.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(preTarget.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            bool focusedNow = MaybeFocusFirst(line);

            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), requireFg, expectedPid, expectedStartTicks);
            if (t.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(t.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            // 先移到目标、等悬停态生效，再采样「动作前」画面（plan-20261019-desktop-precision），
            // 最后按下：悬停效果不会被算成点击引起的变化
            if (!Input.MoveTo(x, y)) return Refused("光标无法定位或已接管");
            bool verifyHit = Js.GetBool(line, "verifyHit", true);
            string expectName = Js.GetStr(line, "expectName", "").Trim();
            if (verifyHit || expectName.Length > 0) Pause(12);
            string hit = (verifyHit || expectName.Length > 0) ? Sensing.HitBrief(x, y, 180) : null;

            // plan-core4-1228：名称不符不能用相邻按钮的文字放行。自绘控件须在落点内另行核实。
            bool exact = Js.GetBool(line, "requireExact", false);
            string source = "uia";
            if (strictHit && expectName.Length != 0 && string.IsNullOrWhiteSpace(Js.GetStr(hit, "n", "")))
            {
                if (exact || !PointCheck.Match(x, y, hit, expectName, out source))
                    return PointCheck.Refusal(x, y, expectName);
                var fallbackHit = Js.Object(hit) ?? new System.Collections.Generic.Dictionary<string,object>();
                fallbackHit["n"] = expectName;
                fallbackHit["verifiedBy"] = source;
                hit = Js.Json().Serialize(fallbackHit);
            }
            bool hitVerified = false;
            string hitNote = "";
            if (!string.IsNullOrEmpty(hit))
            {
                bool hitEnabled = Js.GetBool(hit, "enabled", true);
                if (!hitEnabled)
                {
                    return "{\"clicked\":false,\"aborted\":true,\"targetDisabled\":true,\"dispatched\":false"
                         + ",\"error\":\"目标控件处于禁用状态，已取消点击\""
                         + ",\"at\":[" + x + "," + y + "]"
                         + ",\"hit\":" + hit + "}";
                }
                string hitName = Js.GetStr(hit, "n", "");
                string hitCt = Js.GetStr(hit, "ct", "");
                // 校验命中窗口归属，避免弹窗或其它进程窗体恰好压在坐标上方时误点
                long hitRoot = Js.GetLong(hit, "rootH", 0);
                if (t.Handle != IntPtr.Zero && hitRoot > 0 && !Native.IsOwnedPopupOrMenu(new IntPtr(hitRoot), t.Handle))
                {
                    return "{\"clicked\":false,\"aborted\":true,\"preHitMismatch\":true,\"dispatched\":false"
                         + ",\"expected\":\"" + Js.Esc(expectName.Length > 0 ? expectName : t.Title) + "\""
                         + ",\"error\":\"坐标实际命中了其他进程窗口，已取消按下防误点\""
                         + ",\"at\":[" + x + "," + y + "]"
                         + ",\"hit\":" + hit + "}";
                }
                if (expectName.Length > 0)
                {
                    if (string.IsNullOrEmpty(hitName))
                    {
                        hitVerified = false;
                        hitNote = "命中控件无可读名称";
                        if (strictHit)
                        {
                            return "{\"clicked\":false,\"aborted\":true,\"preHitMismatch\":true,\"dispatched\":false"
                                 + ",\"expected\":\"" + Js.Esc(expectName) + "\""
                                 + ",\"at\":[" + x + "," + y + "]"
                                 + ",\"hit\":" + hit + "}";
                        }
                    }
                    else if (IsClearMismatch(expectName, hitName) || (exact && StripWsLower(expectName) != StripWsLower(hitName)))
                    {
                        // 即使在 Group/Custom/Pane 上，只要控件有明确可读名称且与预期明显不符，同样拦截
                        return "{\"clicked\":false,\"aborted\":true,\"preHitMismatch\":true,\"dispatched\":false"
                             + ",\"expected\":\"" + Js.Esc(expectName) + "\""
                             + ",\"at\":[" + x + "," + y + "]"
                             + ",\"hit\":" + hit + "}";
                    }
                    else
                    {
                        hitVerified = !IsGenericContainerCt(hitCt) || hitName.Equals(expectName, StringComparison.OrdinalIgnoreCase);
                    }
                }
                else
                {
                    hitVerified = !string.IsNullOrEmpty(hitName);
                }
            }
            else if (strictHit && expectName.Length > 0)
            {
                return "{\"clicked\":false,\"aborted\":true,\"preHitMismatch\":true,\"dispatched\":false"
                     + ",\"expected\":\"" + Js.Esc(expectName) + "\""
                     + ",\"error\":\"未获取到点击前命中控件信息，严格模式已拒绝按下\""
                     + ",\"at\":[" + x + "," + y + "]}";
            }

            if (Cancelled || StreamBuffer.IsUserTookOver())
                return "{\"clicked\":false,\"aborted\":true,\"dispatched\":false,\"userTookOver\":" + (StreamBuffer.IsUserTookOver() ? "true" : "false") + "}";

            Sensing.Sample before = BeginSettle(line, x, y);
            // 悬停等待与命中测试期间用户可能碰了鼠标：按下前最后一刻再确认并拉回目标点
            if (!Input.EnsureAt(x, y) || (t.Handle != IntPtr.Zero && !FrameFence.At(t.Handle, x, y, exact)))
                return Refused("光标或目标窗口已发生变化");
            int landX = Input.LastX, landY = Input.LastY, landErr = Input.LastErr;
            bool landFixed = Input.LastCorrected;
            bool ok = Input.Press(Js.GetStr(line, "button", "left"), Js.GetInt(line, "count", 1));

            // plan-dkbw-1226：点击失败立即中止，绝不继续执行后续 text / keys 输入
            StringBuilder extra = new StringBuilder();
            string thenText = Js.GetStr(line, "text", "");
            string thenKeys = Js.GetStr(line, "keys", "");
            if (ok && thenText.Length > 0 && !Cancelled && !StreamBuffer.IsUserTookOver())
            {
                Pause(95);
                int typedN;
                bool usedPaste, verified, healed;
                Input.FocusedInfo afterInfo;
                Input.DeliverTextVerified(
                    thenText,
                    Js.GetInt(line, "charDelay", -1),
                    Js.GetBool(line, "clearFirst", false),
                    Js.GetBool(line, "useClipboard", true),
                    Js.GetBool(line, "triggerSearch", false),
                    true, x, y,
                    out typedN, out usedPaste, out verified, out healed, out afterInfo);
                if (typedN != thenText.Length || (Js.GetBool(line, "clearFirst", false) && afterInfo.HasValue && !afterInfo.IsPassword && !verified))
                    return "{\"aborted\":true,\"dispatched\":true,\"reason\":\"文本输入不完整或回读不符，未继续发送按键\"}";
                extra.Append(",\"typed\":").Append(typedN)
                     .Append(",\"pasted\":").Append(usedPaste ? "true" : "false")
                     .Append(",\"verified\":").Append(verified ? "true" : "false")
                     .Append(",\"healed\":").Append(healed ? "true" : "false")
                     .Append(",\"focusedName\":\"").Append(Js.Esc(afterInfo.Name)).Append('"')
                     .Append(",\"focusedCt\":\"").Append(Js.Esc(afterInfo.Ct)).Append('"')
                     .Append(",\"focusedPwd\":").Append(afterInfo.IsPassword ? "true" : "false");
                if (!afterInfo.IsPassword && afterInfo.HasValue)
                    extra.Append(",\"actualValue\":\"").Append(Js.Esc(afterInfo.Value)).Append('"');
            }
            if (ok && thenKeys.Length > 0 && !Cancelled && !StreamBuffer.IsUserTookOver())
            {
                Pause(30);
                int thenPressed;
                string err = Input.KeysSeq(thenKeys, Js.GetInt(line, "repeat", 1), out thenPressed);
                if (err.Length > 0) extra.Append(",\"keysError\":\"").Append(Js.Esc(err)).Append('"');
            }
            extra.Append(EndSettle(line, before, x, y));

            return "{\"clicked\":" + (ok ? "true" : "false")
                 + ",\"dispatched\":true"
                 + ",\"actionState\":\"" + (ok ? "dispatched_ok" : "dispatched_failed") + "\""
                 + ",\"hitVerified\":" + (hitVerified ? "true" : "false")
                 + (hitNote.Length > 0 ? ",\"hitNote\":\"" + Js.Esc(hitNote) + "\"" : "")
                 + ",\"at\":[" + x + "," + y + "]"
                 + ",\"cursor\":[" + landX + "," + landY + "],\"landErr\":" + landErr
                 + ",\"landFixed\":" + (landFixed ? "true" : "false")
                 + (hit != null ? ",\"hit\":" + hit : "")
                 + ",\"targetH\":" + t.Handle.ToInt64()
                 + ",\"targetPid\":" + t.Pid
                 + ",\"targetStartTicks\":" + t.StartTicks
                 + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"targetProc\":\"" + Js.Esc(t.ProcessName) + "\""
                 + ",\"foreground\":" + (t.IsForeground ? "true" : "false")
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + extra + "}";
        }

        private static string TypeOp(string line)
        {
            InvalidateUiaCache();
            bool requireFg = Js.GetBool(line, "requireForeground", true);
            long lockedHandle = Js.GetLong(line, "lockedHandle", 0);
            uint expectedPid = (uint)Math.Max(0, Js.GetLong(line, "expectedPid", 0));
            long expectedStartTicks = Js.GetLong(line, "expectedStartTicks", 0);
            string reqTitle = Js.GetStr(line, "title", "");
            bool allowSelf = Js.GetBool(line, "allowSelf", false);

            string blockErr;
            if (!Input.EnsureNotOwnWindow(false, 0, 0, lockedHandle, reqTitle, allowSelf, out blockErr))
                return "{\"error\":\"" + Js.Esc(blockErr) + "\",\"selfWindowBlocked\":true,\"aborted\":true,\"dispatched\":false}";

            Input.Target preTarget = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), false, expectedPid, expectedStartTicks);
            if (preTarget.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(preTarget.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            bool focusedNow = MaybeFocusFirst(line);

            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), requireFg, expectedPid, expectedStartTicks);
            if (t.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(t.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            // 输入没有天然的动作点：调用方可用 lx/ly 传最近一次点击的位置（通常就是输入框）
            int lx = Js.GetInt(line, "lx", NoPoint), ly = Js.GetInt(line, "ly", NoPoint);
            Sensing.Sample before = BeginSettle(line, lx, lx == NoPoint ? NoPoint : ly);

            string text = Js.GetStr(line, "text", "");
            int n;
            bool usedPaste, verified, healed;
            Input.FocusedInfo afterInfo;
            Input.DeliverTextVerified(
                text,
                Js.GetInt(line, "charDelay", -1),
                Js.GetBool(line, "clearFirst", false),
                Js.GetBool(line, "useClipboard", true),
                Js.GetBool(line, "triggerSearch", false),
                false, 0, 0,
                out n, out usedPaste, out verified, out healed, out afterInfo);

            // 输入完顺手按键（如 ENTER 提交）：一步完成「输入 + 回车」（plan-365-1774）。
            if (n != text.Length || (Js.GetBool(line, "clearFirst", false) && afterInfo.HasValue && !afterInfo.IsPassword && !verified))
                return "{\"aborted\":true,\"dispatched\":true,\"reason\":\"文本输入不完整或回读不符，未继续发送按键\"}";
            string afterKeys = Js.GetStr(line, "keys", "");
            string keysErr = "";
            if (afterKeys.Length > 0)
            {
                Pause(30);
                int afterPressed;
                keysErr = Input.KeysSeq(afterKeys, Js.GetInt(line, "repeat", 1), out afterPressed);
            }

            return "{\"typed\":" + n
                 + ",\"pasted\":" + (usedPaste ? "true" : "false")
                 + ",\"verified\":" + (verified ? "true" : "false")
                 + ",\"healed\":" + (healed ? "true" : "false")
                 + ",\"focusedName\":\"" + Js.Esc(afterInfo.Name) + "\""
                 + ",\"focusedCt\":\"" + Js.Esc(afterInfo.Ct) + "\""
                 + ",\"focusedPwd\":" + (afterInfo.IsPassword ? "true" : "false")
                 + (!afterInfo.IsPassword && afterInfo.HasValue ? ",\"actualValue\":\"" + Js.Esc(afterInfo.Value) + "\"" : "")
                 + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + (keysErr.Length > 0 ? ",\"keysError\":\"" + Js.Esc(keysErr) + "\"" : "")
                 + EndSettle(line, before, lx, lx == NoPoint ? NoPoint : ly)
                 + "}";
        }

        private static string KeysOp(string line)
        {
            InvalidateUiaCache();
            bool requireFg = Js.GetBool(line, "requireForeground", true);
            long lockedHandle = Js.GetLong(line, "lockedHandle", 0);
            uint expectedPid = (uint)Math.Max(0, Js.GetLong(line, "expectedPid", 0));
            long expectedStartTicks = Js.GetLong(line, "expectedStartTicks", 0);
            string reqTitle = Js.GetStr(line, "title", "");
            bool allowSelf = Js.GetBool(line, "allowSelf", false);

            string blockErr;
            if (!Input.EnsureNotOwnWindow(false, 0, 0, lockedHandle, reqTitle, allowSelf, out blockErr))
                return "{\"error\":\"" + Js.Esc(blockErr) + "\",\"selfWindowBlocked\":true,\"aborted\":true,\"dispatched\":false}";

            Input.Target preTarget = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), false, expectedPid, expectedStartTicks);
            if (preTarget.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(preTarget.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            bool focusedNow = MaybeFocusFirst(line);

            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), reqTitle,
                Js.GetStr(line, "proc", ""), requireFg, expectedPid, expectedStartTicks);
            if (t.Error.Length > 0)
                return "{\"error\":\"" + Js.Esc(t.Error) + "\",\"aborted\":true,\"dispatched\":false}";

            int lx = Js.GetInt(line, "lx", NoPoint), ly = Js.GetInt(line, "ly", NoPoint);
            if (lx == NoPoint) ly = NoPoint;
            Sensing.Sample before = BeginSettle(line, lx, ly);

            // 空格分隔的多个按键依次发送（"TAB TAB TAB"、"DOWN DOWN ENTER"），repeat 把整串重复若干次：
            // 模型常这样写，旧实现把整串当成一个未知按键报错，或忽略 repeat 只按一次却报告成功
            int pressed;
            string err = Input.KeysSeq(Js.GetStr(line, "keys", ""), Js.GetInt(line, "repeat", 1), out pressed);
            if (err.Length > 0) return "{\"error\":\"" + Js.Esc(err) + "\"}";
            return "{\"sent\":true,\"pressed\":" + pressed + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + EndSettle(line, before, lx, ly) + "}";
        }

        private static string ScrollOp(string line)
        {
            // plan-537-2251 M11：此前用 x < 0 || y < 0 判定「未提供坐标」，副屏在主屏左侧 / 上方时
            // 合法的负坐标会被替换成主屏中心，滚动落到错误的显示器。改为按「字段是否存在」判断；
            // 上游若显式给了 has_point / hasPoint 则以它为准。
            bool hasPoint = HasField(line, "x") && HasField(line, "y");
            if (HasField(line, "has_point")) hasPoint = Js.GetBool(line, "has_point", hasPoint);
            if (HasField(line, "hasPoint")) hasPoint = Js.GetBool(line, "hasPoint", hasPoint);
            int x = Js.GetInt(line, "x", 0), y = Js.GetInt(line, "y", 0);
            if (!hasPoint)
            {
                // Default to the centre of the screen so scroll works without a hit test.
                x = Native.GetSystemMetrics(Native.SM_CXSCREEN) / 2;
                y = Native.GetSystemMetrics(Native.SM_CYSCREEN) / 2;
            }
            int delta = Js.GetInt(line, "delta", 0);
            if (delta == 0)
            {
                int clicks = Js.GetInt(line, "clicks", 3);
                delta = clicks * 120;   // WHEEL_DELTA
            }

            // plan-537-2251 L3：点名了窗口就做与点击相同的前台校验；没点名时放行（滚动当前画面）
            bool focusedNow = MaybeFocusFirst(line);
            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), Js.GetStr(line, "title", ""),
                Js.GetStr(line, "proc", ""), Js.GetBool(line, "requireForeground", true));
            if (t.Error.Length > 0) return "{\"error\":\"" + Js.Esc(t.Error) + "\"}";

            if (!Input.MoveTo(x, y)) return Refused("光标无法定位或已接管");
            Pause(20);
            Sensing.Sample before = BeginSettle(line, x, y);
            bool ok = Input.Wheel(delta, Js.GetBool(line, "horizontal", false));
            return "{\"scrolled\":" + (ok ? "true" : "false") + ",\"delta\":" + delta
                 + ",\"at\":[" + x + "," + y + "]"
                 + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + EndSettle(line, before, x, y) + "}";
        }

        private static string DragOp(string line)
        {
            InvalidateUiaCache();
            // plan-537-2251 L3：与点击一致的前台校验（起点 / 终点坐标不做 <0 判定，负坐标在多显示器下合法）
            bool focusedNow = MaybeFocusFirst(line);
            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), Js.GetStr(line, "title", ""),
                Js.GetStr(line, "proc", ""), Js.GetBool(line, "requireForeground", true));
            if (t.Error.Length > 0) return "{\"error\":\"" + Js.Esc(t.Error) + "\"}";

            int x2 = Js.GetInt(line, "x2", 0), y2 = Js.GetInt(line, "y2", 0);
            Sensing.Sample before = BeginSettle(line, x2, y2);
            bool ok = Input.Drag(Js.GetInt(line, "x1", 0), Js.GetInt(line, "y1", 0),
                                 x2, y2, Js.GetInt(line, "duration", 300));
            return "{\"dragged\":" + (ok ? "true" : "false")
                 + ",\"cursor\":[" + Input.LastX + "," + Input.LastY + "],\"landErr\":" + Input.LastErr
                 + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + EndSettle(line, before, x2, y2) + "}";
        }

        /// <summary>移动鼠标（悬停）：悬停才展开的菜单、提示需要它（plan-20261019-desktop-precision）。</summary>
        private static string MoveOp(string line)
        {
            // plan-537-2251 L3：与点击一致的前台校验；坐标按原值使用（负坐标在多显示器下合法）
            bool focusedNow = MaybeFocusFirst(line);
            Input.Target t = Input.ResolveTarget(
                Js.GetLong(line, "handle", 0), Js.GetStr(line, "title", ""),
                Js.GetStr(line, "proc", ""), Js.GetBool(line, "requireForeground", true));
            if (t.Error.Length > 0) return "{\"error\":\"" + Js.Esc(t.Error) + "\"}";

            int x = Js.GetInt(line, "x", 0), y = Js.GetInt(line, "y", 0);
            Sensing.Sample before = BeginSettle(line, x, y);
            bool ok = Input.MoveTo(x, y);
            return "{\"moved\":" + (ok ? "true" : "false") + ",\"at\":[" + x + "," + y + "]"
                 + ",\"cursor\":[" + Input.LastX + "," + Input.LastY + "],\"landErr\":" + Input.LastErr
                 + ",\"target\":\"" + Js.Esc(t.Title) + "\""
                 + ",\"focusedNow\":" + (focusedNow ? "true" : "false")
                 + EndSettle(line, before, x, y) + "}";
        }

        private static string InvokeOp(string line)
        {
            IntPtr h = Sensing.Resolve(Js.GetLong(line, "handle", 0),
                                       Js.GetStr(line, "title", ""), Js.GetStr(line, "proc", ""));
            if (h == IntPtr.Zero) return "{\"error\":\"未找到目标窗口\"}";
            string err = Input.InvokePattern(h, Js.GetStr(line, "automationId", ""),
                                                Js.GetStr(line, "name", ""));
            if (err.Length > 0) return "{\"error\":\"" + Js.Esc(err) + "\"}";
            return "{\"invoked\":true}";
        }

        private static string SetTextOp(string line)
        {
            IntPtr h = Sensing.Resolve(Js.GetLong(line, "handle", 0),
                                       Js.GetStr(line, "title", ""), Js.GetStr(line, "proc", ""));
            if (h == IntPtr.Zero) return "{\"error\":\"未找到目标窗口\"}";
            string err = Input.SetValuePattern(h, Js.GetStr(line, "automationId", ""),
                                                   Js.GetStr(line, "name", ""),
                                                   Js.GetStr(line, "text", ""));
            if (err.Length > 0) return "{\"error\":\"" + Js.Esc(err) + "\"}";
            return "{\"set\":true}";
        }
    }
}
