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
        private static string Snapshot(string line)
        {
            long handle = Js.GetLong(line, "handle", 0);
            IntPtr h = Sensing.Resolve(handle, Js.GetStr(line, "title", ""), Js.GetStr(line, "proc", ""));
            if (h == IntPtr.Zero) return "{\"error\":\"未找到目标窗口\"}";
            int budget = Js.GetInt(line, "budget", 400);
            bool interactiveOnly = Js.GetBool(line, "interactiveOnly", true);
            int depth = Js.GetInt(line, "depth", 0);
            int timeBudgetMs = Js.GetInt(line, "timeBudgetMs", 0);
            // 预热上限：Chromium 窗口首次读取时等网页无障碍树就绪的最长时间；0 = 不等（旧调用方的默认行为）
            int warmupMs = Js.GetInt(line, "warmupMs", 0);
            return Sensing.Snapshot(h, budget, interactiveOnly, depth, timeBudgetMs, warmupMs);
        }

        private static string Hit(string line)
        {
            int x = Js.GetInt(line, "x", 0), y = Js.GetInt(line, "y", 0);
            bool chain = Js.GetBool(line, "chain", true);
            return Sensing.HitAt(x, y, chain);
        }

        /// <summary>
        /// plan-r0108-4（Skydive 路线）：融合观察原语——并行执行内存截图 + 窗口列表 + 目标窗口 UIA 快查，
        /// 一次管道往返完成全部感知并零磁盘 I/O，显著降低每轮视觉观察延迟。
        /// </summary>
        // plan-r0108-9：窗口级短期 UIA 缓存 + 单管道融合原语 op=act（5 次 IPC 往返压成 1 次，大幅降低桌面操控延迟）。
        private static readonly object UiaCacheLock = new object();
        private static long _cachedUiaHandle;
        private static int _cachedUiaIdBase;
        private static int _cachedUiaL, _cachedUiaT, _cachedUiaW, _cachedUiaH;
        private static string _cachedUiaJson = "{\"items\":[]}";
        private static long _cachedUiaTicks;

        private static void InvalidateUiaCache()
        {
            lock (UiaCacheLock) { _cachedUiaTicks = 0; _cachedUiaHandle = 0; _cachedUiaIdBase = 0; _cachedUiaW = 0; _cachedUiaH = 0; }
        }

        private static bool IsGenericContainerCt(string ct)
        {
            if (string.IsNullOrEmpty(ct)) return true;
            return ct == "Document" || ct == "Pane" || ct == "Group" || ct == "Window" || ct == "Custom";
        }

        /// <summary>
        /// plan-dkbw-1226：收紧点击前语义错位判定——彻底移除「任意 2 字二元组重合即放行」漏洞
        /// （避免「删除草稿」误放行「删除项目」）；仅在完全相等、或归一化后完整包含（较短串 ≥ 3 字）时放行。
        /// </summary>
        private static bool IsClearMismatch(string intended, string actual)
        {
            string a = StripWsLower(intended);
            string b = StripWsLower(actual);
            if (a.Length == 0 || b.Length == 0) return false;
            if (a == b) return false;
            int minLen = Math.Min(a.Length, b.Length);
            if (minLen >= 3 && (a.IndexOf(b, StringComparison.Ordinal) >= 0 || b.IndexOf(a, StringComparison.Ordinal) >= 0))
                return false;
            return true;
        }

        private static string StripWsLower(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            StringBuilder sb = new StringBuilder(s.Length);
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                if (!char.IsWhiteSpace(c)) sb.Append(char.ToLowerInvariant(c));
            }
            return sb.ToString();
        }

        // plan-core4-1228：一条输入指令对应一份栅栏，异常、取消也必须撤销，避免串到下一会话。
        private static string ActOp(string line)
        {
            string kind = Js.GetStr(line, "kind", "");
            string reason = CheckGuard();
            var fence = new FrameFence();
            if (reason.Length == 0) reason = fence.Bind(ref line, kind);
            if (reason.Length > 0)
            {
                string fresh = "null";
                if (!Interrupted && Js.GetBool(line,"thenObserve",false))
                    fresh = ObserveOp(line, true);
                return "{\"aborted\":true,\"dispatched\":false,\"actionState\":\"not_dispatched\",\"action\":"
                    + Refused(reason) + ",\"observe\":" + fresh + "}";
            }
            FrameFence.Active = fence;
            try { return BoundAct(line, fence); }
            finally { FrameFence.Active = null; }
        }

        private static string BoundAct(string line, FrameFence fence)
        {
            Stopwatch totalSw = Stopwatch.StartNew();
            string actionId = Js.GetStr(line, "actionId", "");
            string kind = Js.GetStr(line, "kind", "");
            bool isClick = kind == "click";
            bool isMutating = isClick || kind == "wait_click" || kind == "type" || kind == "keys" || kind == "scroll" || kind == "drag";
            StreamBuffer.EnsureActive(20000);
            if (isMutating)
            {
                string refusal = CheckGuard();
                if (refusal.Length > 0) return Refused(refusal);
            }
            if (isMutating && StreamBuffer.IsUserTookOver())
                return "{\"actionId\":\"" + Js.Esc(actionId) + "\",\"userTookOver\":true,\"aborted\":true,\"dispatched\":false,\"actionState\":\"not_dispatched\"}";

            long sinceFrame = Js.GetLong(line, "sinceFrame", 0);
            if (isClick && sinceFrame > 0 && Js.GetInt(line, "gw", 0) > 0)
            {
                string guard = StreamBuffer.GuardCheck(sinceFrame, Js.GetInt(line, "gx", 0), Js.GetInt(line, "gy", 0), Js.GetInt(line, "gw", 0), Js.GetInt(line, "gh", 0));
                if (guard.IndexOf("\"userTookOver\":true", StringComparison.Ordinal) >= 0)
                    return "{\"actionId\":\"" + Js.Esc(actionId) + "\",\"userTookOver\":true,\"aborted\":true,\"dispatched\":false,\"actionState\":\"not_dispatched\"}";
                if (guard.IndexOf("\"mutated\":true", StringComparison.Ordinal) >= 0)
                {
                    InvalidateUiaCache();
                    string freshObs = Js.GetBool(line, "thenObserve", true) ? ObserveOp(line, Js.GetBool(line, "observeFg", false)) : "null";
                    return "{\"actionId\":\"" + Js.Esc(actionId) + "\",\"mutated\":true,\"dispatched\":false,\"actionState\":\"aborted\",\"guard\":" + guard + ",\"observe\":" + freshObs + "}";
                }
            }

            if (Interrupted)
                return "{\"actionId\":\"" + Js.Esc(actionId) + "\",\"cancelled\":true,\"aborted\":true,\"dispatched\":false,\"actionState\":\"not_dispatched\"}";

            if (isMutating)
            {
                InvalidateUiaCache();
                if (HasField(line, "x") && HasField(line, "y"))
                    StreamBuffer.FocusPoint(Js.GetInt(line, "x", 0), Js.GetInt(line, "y", 0));
                StreamBuffer.NotifyAction();
            }
            Stopwatch actSw = Stopwatch.StartNew();
            string actRes;
            switch (kind)
            {
                case "click": actRes = ClickOp(line); break;
                case "wait_click": actRes = WaitClickOp(line); break;
                case "type": actRes = TypeOp(line); break;
                case "keys": actRes = KeysOp(line); break;
                case "scroll": actRes = ScrollOp(line); break;
                case "drag": actRes = DragOp(line); break;
                case "focus": actRes = FocusOp(line); break;
                default: return "{\"actionId\":\"" + Js.Esc(actionId) + "\",\"dispatched\":false,\"actionState\":\"not_dispatched\",\"error\":\"unsupported act kind: " + Js.Esc(kind) + "\"}";
            }
            actSw.Stop();

            if (fence.Failure.Length > 0 || Interrupted)
            {
                string why = fence.Failure.Length > 0 ? fence.Failure : StopReason();
                var stopped = Js.Object(Refused(why));
                stopped["dispatched"] = fence.Sent;
                stopped["actionState"] = fence.Sent ? "dispatched_failed" : "not_dispatched";
                actRes = Js.Json().Serialize(stopped);
            }
            bool actAborted = Js.GetBool(actRes, "aborted", false) || Js.GetBool(actRes, "timedOut", false);
            bool actHasErr = Js.GetStr(actRes, "error", "").Length > 0 || Js.GetStr(actRes, "keysError", "").Length > 0;
            bool actClickFail = !Js.GetBool(actRes, "clicked", true) && !Js.GetBool(actRes,"fallbackKeysSent",false)
                || !Js.GetBool(actRes, "scrolled", true) || !Js.GetBool(actRes, "dragged", true)
                || !Js.GetBool(actRes, "sent", true) || !Js.GetBool(actRes, "focused", true);
            bool actDispatched = fence.Sent || Js.GetBool(actRes, "dispatched", !actAborted && !actHasErr && !actClickFail);
            string settleJson = "null";
            Stopwatch settleSw = Stopwatch.StartNew();
            if (!actAborted && !actHasErr && !actClickFail && !Interrupted && isMutating && Js.GetBool(line, "streamSettle", true))
            {
                settleJson = StreamBuffer.WaitSettle(
                    Js.GetInt(line, "minMs", 15),
                    Js.GetInt(line, "timeoutMs", 550),
                    Js.GetInt(line, "stillMs", 55),
                    Js.GetInt(line, "noChangeMs", 150));
            }
            settleSw.Stop();
            if (isMutating) InvalidateUiaCache();
            bool wantObs = Js.GetBool(line, "thenObserve", false);
            // plan-r0108-13：点击成功后在动作后回传截图上标注红白十字落点，便于模型自我校验。
            bool hasClickMark = (isClick || kind == "wait_click") && Js.GetBool(actRes, "clicked", false);
            int markX = hasClickMark ? (Input.LastErr <= 4 ? Input.LastX : Js.GetInt(line, "x", 0)) : 0;
            int markY = hasClickMark ? (Input.LastErr <= 4 ? Input.LastY : Js.GetInt(line, "y", 0)) : 0;
            Stopwatch obsSw = Stopwatch.StartNew();
            string obsJson = (wantObs && !Interrupted)
                ? ObserveOp(line, Js.GetBool(line, "observeFg", false), hasClickMark, markX, markY)
                : "null";
            obsSw.Stop();
            totalSw.Stop();
            string actionState = (actAborted || actHasErr || actClickFail)
                ? (actDispatched ? "dispatched_failed" : "not_dispatched")
                : (actDispatched ? "dispatched_ok" : "not_dispatched");
            return "{\"actionId\":\"" + Js.Esc(actionId) + "\""
                 + ",\"dispatched\":" + (actDispatched ? "true" : "false")
                 + ",\"actionState\":\"" + actionState + "\""
                 + ",\"reprojected\":" + (fence.Moved ? "true" : "false")
                 + ",\"timing\":{\"actMs\":" + actSw.ElapsedMilliseconds
                 + ",\"settleMs\":" + settleSw.ElapsedMilliseconds
                 + ",\"observeMs\":" + obsSw.ElapsedMilliseconds
                 + ",\"totalMs\":" + totalSw.ElapsedMilliseconds + "}"
                 + ",\"action\":" + actRes + ",\"settle\":" + settleJson + ",\"observe\":" + obsJson + "}";
        }

        private static string ObserveOp(string line) { return ObserveOp(line, false); }

        private static string ObserveOp(string line, bool preferFg)
        {
            bool hasMark = HasField(line, "markX") && HasField(line, "markY");
            return ObserveOp(line, preferFg, hasMark, Js.GetInt(line, "markX", 0), Js.GetInt(line, "markY", 0));
        }

        private static string ObserveOp(string line, bool preferFg, bool hasClickMark, int markX, int markY)
        {
            // plan-r0108-12：默认分辨率提至 1280px q=68（此前 1024px 在 2560×1600 屏上文字仅 ~4.8px 易误判）。
            int maxDim = Js.GetInt(line, "maxDim", 1280);
            int quality = Js.GetInt(line, "quality", 66);
            bool allMonitors = Js.GetBool(line, "allMonitors", false);
            long reqHandle = preferFg ? 0 : Js.GetLong(line, "handle", 0);
            string reqTitle = preferFg ? "" : Js.GetStr(line, "title", "");
            bool wantElems = Js.GetBool(line, "includeElements", true);
            bool wantMarks = wantElems && Js.GetBool(line, "marks", true);
            bool wantFilmstrip = Js.GetBool(line, "filmstrip", false);
            bool wantRoi = Js.GetBool(line, "roi", true);
            bool forceFresh = Js.GetBool(line, "forceFresh", false);
            long sinceFrame = Js.GetLong(line, "sinceFrame", 0);
            int budget = Js.GetInt(line, "budget", 85);
            int timeBudgetMs = Js.GetInt(line, "timeBudgetMs", 650);
            int idBase = Js.GetInt(line, "idBase", 1);
            if (idBase < 1) idBase = 1;

            StreamBuffer.EnsureActive(20000);
            StreamBuffer.PauseCaptureFor(25);
            long curFrameSeq;
            int[] dirtyRect;
            bool userTookOver;
            StreamBuffer.CurrentMetrics(out curFrameSeq, out dirtyRect, out userTookOver);

            // 预解析目标窗口与活跃显示器矩形（多屏下仅截取目标所在显示器，保持图标清晰且不膨胀 token）。
            int virtX, virtY, virtW, virtH;
            Native.VirtualScreen(out virtX, out virtY, out virtW, out virtH);
            int capX = 0, capY = 0, capW = 0, capH = 0;

            string winsJson = "{\"items\":[]}";
            string snapJson = "{\"items\":[]}";
            long targetH = reqHandle;
            int targetL = 0, targetT = 0, targetW = 0, targetHpx = 0;
            System.Collections.Generic.List<WinInfo> list = Sensing.ListWindows(true, 20);
            StringBuilder sbWin = new StringBuilder(3072);
            string tl = reqTitle ?? "";
            for (int i = 0; i < list.Count; i++)
            {
                WinInfo w = list[i];
                if (i > 0) sbWin.Append(',');
                sbWin.Append("{\"h\":").Append(w.Handle)
                  .Append(",\"title\":\"").Append(Js.Esc(w.Title))
                  .Append("\",\"proc\":\"").Append(Js.Esc(w.ProcessName))
                  .Append("\",\"fg\":").Append(w.Foreground ? "true" : "false").Append('}');
                if (targetH == 0 && tl.Length > 0 && w.Title.IndexOf(tl, StringComparison.OrdinalIgnoreCase) >= 0)
                    targetH = w.Handle;
            }
            if (targetH == 0)
            {
                for (int i = 0; i < list.Count; i++)
                    if (list[i].Foreground) { targetH = list[i].Handle; break; }
            }
            if (targetH != 0)
            {
                for (int i = 0; i < list.Count; i++)
                {
                    if (list[i].Handle == targetH)
                    {
                        targetL = list[i].Left; targetT = list[i].Top;
                        targetW = list[i].Width; targetHpx = list[i].Height;
                        break;
                    }
                }
            }
            winsJson = "{\"items\":[" + sbWin + "]}";
            if (!allMonitors && (virtW > 2800 || virtH > 1900) && targetW > 0 && targetHpx > 0)
            {
                int mx, my, mw, mh;
                if (Sensing.FindMonitorForPoint(targetL + targetW / 2, targetT + targetHpx / 2, out mx, out my, out mw, out mh))
                {
                    capX = mx; capY = my; capW = mw; capH = mh;
                }
            }
            int clipX = capW > 0 ? capX : virtX;
            int clipY = capH > 0 ? capY : virtY;
            int clipW = capW > 0 ? capW : virtW;
            int clipH = capH > 0 ? capH : virtH;

            System.Threading.Tasks.Task uiTask = System.Threading.Tasks.Task.Run(() =>
            {
                try
                {
                    if (wantElems && targetH != 0)
                    {
                        long nowTicks = DateTime.UtcNow.Ticks;
                        bool cacheHit = false;
                        // 仅在无任何动作发生、帧完全静止且 < 450ms 时复用缓存，防止动作后把旧 eN 画在新图上。
                        if (!forceFresh && dirtyRect[2] == 0)
                        {
                            lock (UiaCacheLock)
                            {
                                double ageMs = (nowTicks - _cachedUiaTicks) / 10000.0;
                                if (_cachedUiaHandle == targetH && _cachedUiaIdBase == idBase
                                    && _cachedUiaL == targetL && _cachedUiaT == targetT
                                    && _cachedUiaW == targetW && _cachedUiaH == targetHpx
                                    && ageMs >= 0 && ageMs < 450.0)
                                {
                                    snapJson = _cachedUiaJson;
                                    cacheHit = true;
                                }
                            }
                        }
                        if (!cacheHit)
                        {
                            snapJson = Sensing.Snapshot(new IntPtr(targetH), budget, true, 0, timeBudgetMs, 450, clipX, clipY, clipW, clipH, idBase);
                            lock (UiaCacheLock)
                            {
                                _cachedUiaHandle = targetH;
                                _cachedUiaIdBase = idBase;
                                _cachedUiaL = targetL; _cachedUiaT = targetT;
                                _cachedUiaW = targetW; _cachedUiaH = targetHpx;
                                _cachedUiaJson = snapJson;
                                _cachedUiaTicks = nowTicks;
                            }
                        }
                    }
                }
                catch { /* 并行感知失败时仍返回有效屏幕截图 */ }
            });

            // plan-r0108-13：截图与 UIA 树遍历真正并行执行——先立即抓帧缩放，再汇合 UIA 结果叠加 SoM/点击标记并编码。
            int srcX, srcY, srcW, srcH, outW, outH;
            double deltaPct;
            bool changed;
            string roiB64;
            string b64;
            // plan-core4-1228：时间戳和帧序号必须与截图同刻，不能把随后等待 UIA 的时间算进新鲜度。
            long frameTs = FrameFence.Now();
            long shotSeq = curFrameSeq;
            using (Sensing.CapturedFrame frame = Sensing.CaptureRawFrame(maxDim, quality, capX, capY, capW, capH, wantRoi ? StreamBuffer.ActionDirty() : null))
            {
                uiTask.Wait(Math.Max(700, timeBudgetMs + 150));
                srcX = frame.SrcX; srcY = frame.SrcY; srcW = frame.SrcW; srcH = frame.SrcH;
                outW = frame.OutW; outH = frame.OutH;
                deltaPct = frame.DeltaPct;
                changed = frame.Changed;
                roiB64 = frame.RoiBase64;
                b64 = Sensing.EncodeFrameBase64(frame, wantMarks ? snapJson : null, hasClickMark, markX, markY);
            }
            string filmB64 = wantFilmstrip && sinceFrame > 0 ? StreamBuffer.BuildFilmstripBase64(sinceFrame, 56) : null;
            StreamBuffer.CurrentMetrics(out curFrameSeq, out dirtyRect, out userTookOver);

            StringBuilder outJson = new StringBuilder(b64.Length + 4096);
            uint targetPid = 0;
            long targetStartTicks = 0;
            if (targetH != 0)
            {
                Native.GetWindowThreadProcessId(new IntPtr(targetH), out targetPid);
                targetStartTicks = Native.ProcessStartTicks(targetPid);
            }
            outJson.Append("{\"srcX\":").Append(srcX).Append(",\"srcY\":").Append(srcY)
                .Append(",\"srcW\":").Append(srcW).Append(",\"srcH\":").Append(srcH)
                .Append(",\"outW\":").Append(outW).Append(",\"outH\":").Append(outH)
                .Append(",\"targetH\":").Append(targetH)
                .Append(",\"targetPid\":").Append(targetPid)
                .Append(",\"targetStartTicks\":").Append(targetStartTicks)
                .Append(",\"targetRect\":[").Append(targetL).Append(',').Append(targetT).Append(',').Append(targetW).Append(',').Append(targetHpx).Append(']')
                .Append(",\"frameSeq\":").Append(shotSeq)
                .Append(",\"frameTsMs\":").Append(frameTs)
                .Append(",\"dirtyRect\":[").Append(dirtyRect[0]).Append(',').Append(dirtyRect[1]).Append(',').Append(dirtyRect[2]).Append(',').Append(dirtyRect[3]).Append(']')
                .Append(",\"userTookOver\":").Append(userTookOver ? "true" : "false")
                .Append(",\"deltaPct\":").Append(deltaPct.ToString("F2", CultureInfo.InvariantCulture))
                .Append(",\"changed\":").Append(changed ? "true" : "false")
                .Append(",\"mime\":\"image/jpeg\"")
                .Append(",\"base64\":\"").Append(b64).Append('"');
            if (!string.IsNullOrEmpty(roiB64))
                outJson.Append(",\"roiBase64\":\"").Append(roiB64).Append('"');
            if (!string.IsNullOrEmpty(filmB64))
                outJson.Append(",\"filmstripBase64\":\"").Append(filmB64).Append('"');
            outJson.Append(",\"windows\":").Append(winsJson)
                .Append(",\"snap\":").Append(snapJson).Append('}');
            return outJson.ToString();
        }

        private static string Shot(string line)
        {
            return Sensing.Capture(
                Js.GetStr(line, "path", ""),
                Js.GetInt(line, "x", 0), Js.GetInt(line, "y", 0),
                Js.GetInt(line, "w", 0), Js.GetInt(line, "h", 0),
                Js.GetInt(line, "maxDim", 1600),
                Js.GetStr(line, "format", "jpg"),
                Js.GetInt(line, "quality", 75),
                Js.GetBool(line, "fit", false));
        }

        /// <summary>
        /// 围绕给定屏幕坐标放大截取一小块（plan-365-1757 A5）。
        ///
        /// 用途：列表里的小目标（复选框、缩略图、16px 级图标）在全屏缩放图上看不清，
        /// 业界（Anthropic 官方建议、通义 InnerZoom）验证「先粗定位、再放大复核」能显著提准。
        /// 裁剪范围自动夹在虚拟桌面内，避免越界取到黑边。
        /// </summary>
        private static string ZoomOp(string line)
        {
            int x = Js.GetInt(line, "x", 0), y = Js.GetInt(line, "y", 0);
            int radius = Js.GetInt(line, "radius", 160);
            if (radius < 20) radius = 20;
            if (radius > 1200) radius = 1200;

            int vx = Native.GetSystemMetrics(Native.SM_XVIRTUALSCREEN);
            int vy = Native.GetSystemMetrics(Native.SM_YVIRTUALSCREEN);
            int vw = Native.GetSystemMetrics(Native.SM_CXVIRTUALSCREEN);
            int vh = Native.GetSystemMetrics(Native.SM_CYVIRTUALSCREEN);
            if (vw <= 0) vw = Native.GetSystemMetrics(Native.SM_CXSCREEN);
            if (vh <= 0) vh = Native.GetSystemMetrics(Native.SM_CYSCREEN);

            int left = Math.Max(vx, x - radius);
            int top = Math.Max(vy, y - radius);
            int right = Math.Min(vx + vw, x + radius);
            int bottom = Math.Min(vy + vh, y + radius);
            int w = Math.Max(1, right - left);
            int h = Math.Max(1, bottom - top);

            return Sensing.Capture(
                Js.GetStr(line, "path", ""), left, top, w, h,
                Js.GetInt(line, "maxDim", 1200),
                Js.GetStr(line, "format", "jpg"),
                Js.GetInt(line, "quality", 75),
                Js.GetBool(line, "fit", true),
                Js.GetBool(line, "grid", true));
        }

        /// <summary>等待界面稳定（旧 op，保留兼容）：口径已改为容差比较，见 Sensing.Settle。</summary>
        private static string WaitStableOp(string line)
        {
            return Sensing.WaitStable(
                Js.GetInt(line, "x", 0), Js.GetInt(line, "y", 0),
                Js.GetInt(line, "w", 0), Js.GetInt(line, "h", 0),
                Js.GetInt(line, "timeout", 3000),
                Js.GetInt(line, "settle", 60));
        }

        /// <summary>
        /// 独立的稳定等待（plan-20261019-desktop-precision）：截图前 wait_stable、批量动作收尾时用，
        /// 只判稳定、不比较动作前后。区域缺省为整个虚拟桌面。
        /// </summary>
        private static string SettleOp(string line)
        {
            return Sensing.Settle(
                Js.GetInt(line, "x", 0), Js.GetInt(line, "y", 0),
                Js.GetInt(line, "w", 0), Js.GetInt(line, "h", 0),
                null, false, 0, 0,
                Js.GetInt(line, "minMs", 0), Js.GetInt(line, "timeout", 1500),
                Js.GetInt(line, "interval", 60), 0);
        }

        // 请求里没有动作点（lx/ly）时的占位值
        private const int NoPoint = int.MinValue;

        /// <summary>
        /// 动作前按需采样（请求带 settle=true 时，plan-20261019-desktop-precision）。
        /// 区域 sx/sy/sw/sh 为调用方的当前画面范围（窗口或整屏），缺省为整个虚拟桌面。
        /// </summary>
        private static Sensing.Sample BeginSettle(string line, int px, int py)
        {
            if (!Js.GetBool(line, "settle", false)) return null;
            return Sensing.TakeSample(
                Js.GetInt(line, "sx", 0), Js.GetInt(line, "sy", 0),
                Js.GetInt(line, "sw", 0), Js.GetInt(line, "sh", 0),
                px != NoPoint, px, py);
        }

        /// <summary>动作后等待稳定并判断有无可见变化，返回拼到响应里的 ,"settle":{...} 片段。</summary>
        private static string EndSettle(string line, Sensing.Sample before, int px, int py)
        {
            if (before == null) return "";
            return ",\"settle\":" + Sensing.Settle(
                Js.GetInt(line, "sx", 0), Js.GetInt(line, "sy", 0),
                Js.GetInt(line, "sw", 0), Js.GetInt(line, "sh", 0),
                before, px != NoPoint, px, py,
                Js.GetInt(line, "settleMinMs", 150), Js.GetInt(line, "settleMs", 1500),
                Js.GetInt(line, "settleIntervalMs", 60), Js.GetInt(line, "noChangeMs", 900));
        }

        /// <summary>
        /// 窗口可见边界（plan-365-1757 A6）：同时给出 DWM 扩展帧与 GetWindowRect 两种矩形，
        /// 调用方据此把 CDP 的视口坐标换算到屏幕，消除不可见边框带来的系统偏差。
        /// </summary>
        private static string FrameOp(string line)
        {
            IntPtr h = Sensing.Resolve(Js.GetLong(line, "handle", 0),
                                       Js.GetStr(line, "title", ""), Js.GetStr(line, "proc", ""));
            if (h == IntPtr.Zero) return "{\"error\":\"未找到目标窗口\"}";

            Native.RECT fr = Sensing.VisibleFrame(h);
            Native.RECT wr;
            Native.GetWindowRect(h, out wr);
            return "{\"handle\":" + h.ToInt64()
                 + ",\"frame\":[" + fr.Left + "," + fr.Top + ","
                 + (fr.Right - fr.Left) + "," + (fr.Bottom - fr.Top) + "]"
                 + ",\"window\":[" + wr.Left + "," + wr.Top + ","
                 + (wr.Right - wr.Left) + "," + (wr.Bottom - wr.Top) + "]}";
        }

    }
}
