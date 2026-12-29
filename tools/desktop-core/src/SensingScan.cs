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
        private static readonly System.Threading.SemaphoreSlim UiaScanGate = new System.Threading.SemaphoreSlim(2, 2);
        private static readonly object InflightLock = new object();
        private static readonly HashSet<long> InflightHandles = new HashSet<long>();
        private static int _uiaScanSeq;

        /// <summary>在工作线程里做一次「屏幕内可见节点」查询；限制并发并防每窗堆积，超时返回 null 并置 timedOut。</summary>
        private static List<SnapItem> FastCollect(IntPtr root, int timeBudgetMs, out bool timedOut)
        {
            timedOut = false;
            long handleKey = root.ToInt64();
            // plan-dkbw-1226：每窗口单飞 + 全局并发上限，防止超时后的不可取消 COM 线程把慢应用 UIA 打死
            lock (InflightLock)
            {
                if (InflightHandles.Contains(handleKey))
                {
                    timedOut = true;
                    return null;
                }
                InflightHandles.Add(handleKey);
            }
            if (!UiaScanGate.Wait(0))
            {
                lock (InflightLock) { InflightHandles.Remove(handleKey); }
                timedOut = true;
                return null;
            }
            int mySeq = System.Threading.Interlocked.Increment(ref _uiaScanSeq);
            List<SnapItem> result = null;
            System.Threading.Thread t = new System.Threading.Thread(delegate()
            {
                try
                {
                    List<SnapItem> collected = FastCollectCore(root);
                    if (System.Threading.Volatile.Read(ref _uiaScanSeq) == mySeq)
                        result = collected;
                    else
                        result = collected;
                }
                catch { result = null; }
                finally
                {
                    UiaScanGate.Release();
                    lock (InflightLock) { InflightHandles.Remove(handleKey); }
                }
            });
            t.IsBackground = true;
            t.SetApartmentState(System.Threading.ApartmentState.MTA);
            t.Start();
            if (!t.Join(Math.Max(100, timeBudgetMs)))
            {
                // COM 调用无法取消：线程受 InflightHandles + UiaScanGate 保护，不会无限堆积
                timedOut = true;
                return null;
            }
            return result;
        }

        private static List<SnapItem> FastCollectCore(IntPtr root)
        {
            AutomationElement top = AutomationElement.FromHandle(root);
            if (top == null) return new List<SnapItem>();

            CacheRequest cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.Add(AutomationElement.IsKeyboardFocusableProperty);
            cr.Add(AutomationElement.BoundingRectangleProperty);
            // plan-r0108-14：同一次 FindAll 零额外往返顺带采集密码标记与输入框当前值。
            cr.Add(AutomationElement.IsPasswordProperty);
            cr.Add(ValuePattern.Pattern);
            cr.Add(ValuePattern.ValueProperty);
            cr.TreeScope = TreeScope.Element;
            // 只要缓存值、不要活的元素引用：节点多时明显更省
            cr.AutomationElementMode = AutomationElementMode.None;

            Condition onScreen = new PropertyCondition(AutomationElement.IsOffscreenProperty, false);
            List<SnapItem> list = new List<SnapItem>();
            using (cr.Activate())
            {
                AutomationElementCollection col = top.FindAll(TreeScope.Descendants, onScreen);
                for (int i = 0; i < col.Count; i++)
                {
                    try
                    {
                        AutomationElement e = col[i];
                        System.Windows.Rect r = e.Cached.BoundingRectangle;
                        if (r.IsEmpty || double.IsInfinity(r.Width) || double.IsInfinity(r.Height)) continue;
                        SnapItem s = new SnapItem();
                        s.Index = i;
                        s.Name = (e.Cached.Name ?? "").Trim();
                        s.Id = e.Cached.AutomationId ?? "";
                        s.Cls = e.Cached.ClassName ?? "";
                        s.Ct = CtName(e.Cached.ControlType);
                        s.Enabled = e.Cached.IsEnabled;
                        s.Focusable = e.Cached.IsKeyboardFocusable;
                        try { s.IsPwd = e.Cached.IsPassword; } catch { }
                        if (!s.IsPwd)
                        {
                            try
                            {
                                object vp;
                                if (e.TryGetCachedPattern(ValuePattern.Pattern, out vp))
                                {
                                    string v = (((ValuePattern)vp).Cached.Value ?? "").Trim();
                                    s.Val = v.Length > 40 ? v.Substring(0, 40) : v;
                                }
                            }
                            catch { }
                        }
                        s.L = r.Left; s.T = r.Top; s.W = r.Width; s.H = r.Height;
                        s.Interactive = IsInteractiveCt(s.Ct) || (s.Focusable && !IsContainerCt(s.Ct));
                        list.Add(s);
                    }
                    catch { /* 单个节点读取失败（元素已消失）直接跳过 */ }
                }
            }
            return list;
        }

        private static bool NeedsNearLabel(SnapItem s)
        {
            if (s.Ct != "Edit" && s.Ct != "ComboBox" && s.Ct != "CheckBox" && s.Ct != "RadioButton")
                return false;
            if (string.IsNullOrEmpty(s.Name) || s.Name.Length <= 2) return true;
            return s.Name.StartsWith("请输入", StringComparison.Ordinal)
                || s.Name.StartsWith("输入", StringComparison.Ordinal)
                || s.Name.StartsWith("搜索", StringComparison.Ordinal)
                || s.Name.StartsWith("选择", StringComparison.Ordinal)
                || s.Name.StartsWith("请选择", StringComparison.Ordinal);
        }

        private static string CleanNearLabel(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return "";
            string t = raw.Trim().TrimEnd(':', '：', '*', ' ', '\t').TrimStart('*', ' ');
            return t.Length > 24 ? t.Substring(0, 24) : t;
        }

        /// <summary>plan-r0108-14：利用已有内存节点零额外开销为匿名/占位输入框匹配左侧或上方邻近文本标签。</summary>
        private static void AttachNeighborLabels(List<SnapItem> allItems, List<SnapItem> kept)
        {
            List<SnapItem> texts = new List<SnapItem>();
            foreach (SnapItem it in allItems)
            {
                if (it.Ct == "Text" && it.Name.Length > 0 && it.Name.Length <= 40 && it.W > 1 && it.H > 1)
                    texts.Add(it);
            }
            if (texts.Count == 0) return;

            foreach (SnapItem s in kept)
            {
                if (!NeedsNearLabel(s)) continue;
                double scy = s.T + s.H * 0.5;
                string bestLeft = "";
                double bestLeftScore = double.MaxValue;
                string bestTop = "";
                double bestTopScore = double.MaxValue;
                foreach (SnapItem tn in texts)
                {
                    if (tn.Index == s.Index) continue;
                    double tRight = tn.L + tn.W;
                    double tBottom = tn.T + tn.H;
                    double tcy = tn.T + tn.H * 0.5;
                    // 优先直接位于左侧的标签
                    double leftGap = s.L - tRight;
                    double dy = Math.Abs(tcy - scy);
                    if (leftGap >= -8 && leftGap <= 180 && dy <= Math.Max(22.0, s.H * 0.8))
                    {
                        double score = Math.Max(0, leftGap) + dy * 1.5;
                        if (score < bestLeftScore)
                        {
                            bestLeftScore = score;
                            bestLeft = tn.Name;
                        }
                    }
                    // 其次直接位于上方的标签
                    double topGap = s.T - tBottom;
                    bool hOverlap = (tRight >= s.L - 12 && tn.L <= s.L + s.W + 12) || Math.Abs(tn.L - s.L) <= 60;
                    if (topGap >= -6 && topGap <= 44 && hOverlap)
                    {
                        double score = Math.Max(0, topGap) + Math.Abs(tn.L - s.L) * 0.35;
                        if (score < bestTopScore)
                        {
                            bestTopScore = score;
                            bestTop = tn.Name;
                        }
                    }
                }
                string chosen = !string.IsNullOrEmpty(bestLeft) ? bestLeft : bestTop;
                if (!string.IsNullOrEmpty(chosen))
                    s.Near = CleanNearLabel(chosen);
            }
        }

        private static bool IsDialogActionButton(string name)
        {
            if (string.IsNullOrEmpty(name)) return false;
            string n = name.Trim();
            return n == "确定" || n == "确认" || n == "取消" || n == "关闭" || n == "继续"
                || n == "知道了" || n == "我知道了"
                || n.Equals("OK", StringComparison.OrdinalIgnoreCase)
                || n.Equals("Cancel", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsModalHint(SnapItem s)
        {
            string c = (s.Cls ?? "").ToLowerInvariant();
            string id = (s.Id ?? "").ToLowerInvariant();
            return c.Contains("dialog") || c.Contains("modal") || c.Contains("message-box")
                || c.Contains("messagebox") || c.Contains("alert")
                || id.Contains("dialog") || id.Contains("modal") || id.Contains("alert");
        }

        /// <summary>plan-r0108-14：零额外 COM 调用从内存节点自动提取可见弹窗/校验提示正文，防 AI 盲点确定。</summary>
        private static string ExtractDialogsJson(IntPtr root, List<SnapItem> allItems)
        {
            Native.RECT rr = new Native.RECT();
            rr = VisibleFrame(root);
            double rootArea = Math.Max(1.0, (double)(rr.Right - rr.Left) * Math.Max(1, rr.Bottom - rr.Top));

            List<SnapItem> actionBtns = new List<SnapItem>();
            List<SnapItem> textNodes = new List<SnapItem>();
            foreach (SnapItem s in allItems)
            {
                if (s.W <= 1 || s.H <= 1) continue;
                if (s.Ct == "Button" && IsDialogActionButton(s.Name)) actionBtns.Add(s);
                else if (s.Ct == "Text" && s.Name.Length > 0) textNodes.Add(s);
            }

            List<SnapItem> cands = new List<SnapItem>();
            foreach (SnapItem s in allItems)
            {
                if (s.Index == 0 || s.W < 120 || s.H < 60) continue;
                double area = s.W * s.H;
                if (area < 4000 || area >= rootArea * 0.85) continue;
                bool isSubWin = (s.Ct == "Window" && area < rootArea * 0.75);
                bool isHint = IsModalHint(s);
                bool hasBtn = false;
                if (!isSubWin && !isHint && area < rootArea * 0.65
                    && (s.Ct == "Pane" || s.Ct == "Group" || s.Ct == "Custom" || s.Ct == "Dialog"))
                {
                    foreach (SnapItem b in actionBtns)
                    {
                        double bcx = b.L + b.W * 0.5, bcy = b.T + b.H * 0.5;
                        if (bcx >= s.L && bcx <= s.L + s.W && bcy >= s.T && bcy <= s.T + s.H)
                        {
                            hasBtn = true;
                            break;
                        }
                    }
                }
                if (isSubWin || isHint || hasBtn) cands.Add(s);
            }
            if (cands.Count == 0) return "[]";

            // 优先较紧凑的内层弹窗容器，避免嵌套重复上报
            cands.Sort(delegate(SnapItem a, SnapItem b) { return (a.W * a.H).CompareTo(b.W * b.H); });
            List<SnapItem> picked = new List<SnapItem>();
            foreach (SnapItem c in cands)
            {
                bool overlaps = false;
                foreach (SnapItem p in picked)
                {
                    if (p.L >= c.L - 8 && p.T >= c.T - 8
                        && p.L + p.W <= c.L + c.W + 8 && p.T + p.H <= c.T + c.H + 8)
                    {
                        overlaps = true;
                        break;
                    }
                }
                if (!overlaps) picked.Add(c);
                if (picked.Count >= 3) break;
            }

            StringBuilder sb = new StringBuilder(512);
            sb.Append('[');
            int emitted = 0;
            foreach (SnapItem dlg in picked)
            {
                List<string> texts = new List<string>();
                HashSet<string> seen = new HashSet<string>(StringComparer.Ordinal);
                if (!string.IsNullOrEmpty(dlg.Name) && dlg.Name.Length >= 2)
                {
                    string dn = dlg.Name.Length > 120 ? dlg.Name.Substring(0, 120) : dlg.Name;
                    if (seen.Add(dn)) texts.Add(dn);
                }
                foreach (SnapItem tn in textNodes)
                {
                    double tcx = tn.L + tn.W * 0.5, tcy = tn.T + tn.H * 0.5;
                    if (tcx >= dlg.L && tcx <= dlg.L + dlg.W && tcy >= dlg.T && tcy <= dlg.T + dlg.H)
                    {
                        string tx = tn.Name.Length > 120 ? tn.Name.Substring(0, 120) : tn.Name;
                        if (seen.Add(tx))
                        {
                            texts.Add(tx);
                            if (texts.Count >= 12) break;
                        }
                    }
                }
                if (texts.Count == 0) continue;
                if (emitted > 0) sb.Append(',');
                sb.Append("{\"rect\":[").Append((int)dlg.L).Append(',').Append((int)dlg.T)
                  .Append(',').Append((int)dlg.W).Append(',').Append((int)dlg.H)
                  .Append("],\"texts\":[");
                for (int i = 0; i < texts.Count; i++)
                {
                    if (i > 0) sb.Append(',');
                    sb.Append('"').Append(Js.Esc(texts[i])).Append('"');
                }
                sb.Append("]}");
                emitted++;
            }
            sb.Append(']');
            return sb.ToString();
        }

        /// <summary>
        /// plan-r0108-14：在内核态轮询查找异步下拉选项/弹窗条目（供 wait_click 零 LLM 额外往返点击）。
        /// </summary>
        public static bool FindPopupMatch(IntPtr root, string text, bool preferPopup, int anchorX, int anchorY,
                                          int timeBudgetMs, out string matchedName, out string matchedCt, out int cx, out int cy)
        {
            bool ambiguous;
            return FindPopupMatch(root, text, preferPopup, true, anchorX, anchorY, timeBudgetMs, out matchedName, out matchedCt, out cx, out cy, out ambiguous);
        }

        /// <summary>
        /// plan-dkbw-1226：可空锚点（支持负坐标副屏）、硬排除禁用元素，并检测并列高分歧义候选防止盲点。
        /// </summary>
        public static bool FindPopupMatch(IntPtr root, string text, bool preferPopup, bool hasAnchor, int anchorX, int anchorY,
                                          int timeBudgetMs, out string matchedName, out string matchedCt, out int cx, out int cy, out bool ambiguous)
        {
            matchedName = ""; matchedCt = ""; cx = 0; cy = 0; ambiguous = false;
            if (root == IntPtr.Zero || string.IsNullOrEmpty(text)) return false;
            bool timedOut;
            List<SnapItem> items = FastCollect(root, Math.Max(150, timeBudgetMs), out timedOut);
            if (items == null || items.Count == 0) return false;

            string needle = text.Trim();
            int bestScore = int.MinValue;
            int secondScore = int.MinValue;
            SnapItem best = null;
            SnapItem second = null;
            foreach (SnapItem s in items)
            {
                if (s.W <= 2 || s.H <= 2 || string.IsNullOrEmpty(s.Name)) continue;
                // 硬排除不可交互/禁用元素，杜绝点中灰置按钮
                if (!s.Enabled) continue;
                if (s.Ct == "Edit" || IsContainerCt(s.Ct)) continue;
                if (s.Name.IndexOf(needle, StringComparison.OrdinalIgnoreCase) < 0) continue;

                int ix = (int)(s.L + s.W / 2.0);
                int iy = (int)(s.T + s.H / 2.0);
                int score = 0;
                if (s.Ct == "ListItem" || s.Ct == "MenuItem" || s.Ct == "DataItem" || s.Ct == "TreeItem" || s.Ct == "Option")
                    score += 100;
                else if (s.Ct == "Text" || s.Ct == "Button" || s.Ct == "Hyperlink" || s.Ct == "Custom")
                    score += 60;
                else
                    score += 20;

                if (s.Name.Equals(needle, StringComparison.OrdinalIgnoreCase)) score += 40;
                else if (s.Name.StartsWith(needle, StringComparison.OrdinalIgnoreCase)) score += 20;

                if (preferPopup && hasAnchor)
                {
                    if (iy > anchorY)
                    {
                        score += 80;
                        if (iy - anchorY < 450) score += 30;
                    }
                    else
                    {
                        score -= 30;
                    }
                    if (Math.Abs(ix - anchorX) < 320) score += 25;
                }
                if (s.W < 900 && s.H < 120) score += 15;

                if (score > bestScore)
                {
                    secondScore = bestScore;
                    second = best;
                    bestScore = score;
                    best = s;
                }
                else if (score > secondScore)
                {
                    secondScore = score;
                    second = s;
                }
            }
            if (best == null) return false;
            // 不同位置、不同控件且得分完全相同（或非精确匹配下分差极小）时标记歧义，由上层拒绝盲点
            if (second != null && secondScore == bestScore)
            {
                double dist = Math.Abs((second.L + second.W / 2.0) - (best.L + best.W / 2.0))
                            + Math.Abs((second.T + second.H / 2.0) - (best.T + best.H / 2.0));
                if (dist > 16.0)
                {
                    ambiguous = true;
                    matchedName = best.Name;
                    matchedCt = best.Ct;
                    return false;
                }
            }
            matchedName = best.Name;
            matchedCt = best.Ct;
            cx = (int)(best.L + best.W / 2.0);
            cy = (int)(best.T + best.H / 2.0);
            return true;
        }

        /// <summary>找出页面 Document（取面积最大的一个）；没有返回 null。</summary>
        private static SnapItem FindDocument(List<SnapItem> items)
        {
            SnapItem best = null;
            foreach (SnapItem s in items)
            {
                if (s.Ct != "Document" || s.W <= 0 || s.H <= 0) continue;
                if (best == null || s.W * s.H > best.W * best.H) best = s;
            }
            return best;
        }

        private static bool CenterInside(SnapItem s, SnapItem doc)
        {
            double cx = s.L + s.W / 2, cy = s.T + s.H / 2;
            return cx >= doc.L && cx <= doc.L + doc.W && cy >= doc.T && cy <= doc.T + doc.H;
        }

        /// <summary>
        /// 快照入口：Chromium 窗口先预热（最多 warmupMs），再一次性取屏幕内可见节点；
        /// 查询失败或超时时回退到 TreeWalker 逐层遍历（旧实现），保证最差情况不劣于改动前。
        /// </summary>
        public static string Snapshot(IntPtr root, int budget, bool interactiveOnly, int depthLimit,
                                      int timeBudgetMs, int warmupMs)
        {
            return Snapshot(root, budget, interactiveOnly, depthLimit, timeBudgetMs, warmupMs, 0, 0, 0, 0, 1);
        }

        public static string Snapshot(IntPtr root, int budget, bool interactiveOnly, int depthLimit,
                                      int timeBudgetMs, int warmupMs, int clipX, int clipY, int clipW, int clipH)
        {
            return Snapshot(root, budget, interactiveOnly, depthLimit, timeBudgetMs, warmupMs, clipX, clipY, clipW, clipH, 1);
        }

        /// <summary>
        /// 快照入口（plan-r0108-12 / plan-r0108-14）：支持单调递增 idBase 编号、邻近文本标签、输入框值与可见弹窗自动提取。
        /// </summary>
        public static string Snapshot(IntPtr root, int budget, bool interactiveOnly, int depthLimit,
                                      int timeBudgetMs, int warmupMs, int clipX, int clipY, int clipW, int clipH, int idBase)
        {
            if (budget <= 0) budget = 200;
            if (timeBudgetMs <= 0) timeBudgetMs = DefaultTimeBudgetMs;
            if (idBase < 1) idBase = 1;
            bool chromium = IsChromiumLike(root);
            bool needWarm = chromium && warmupMs > 0 && !IsWarm(root);

            if (clipW <= 0 || clipH <= 0)
            {
                Native.VirtualScreen(out clipX, out clipY, out clipW, out clipH);
            }

            System.Diagnostics.Stopwatch sw = System.Diagnostics.Stopwatch.StartNew();
            List<SnapItem> items = null;
            bool timedOut = false;
            bool warmed = false;
            SnapItem doc = null;
            while (true)
            {
                items = FastCollect(root, timeBudgetMs, out timedOut);
                if (items == null) break;
                doc = FindDocument(items);
                if (!needWarm) break;
                int inside = 0;
                if (doc != null)
                    foreach (SnapItem s in items)
                        if (s != doc && CenterInside(s, doc)) { inside++; if (inside > 0) break; }
                if (doc != null && inside > 0) { warmed = true; MarkWarm(root); break; }
                if (sw.ElapsedMilliseconds >= warmupMs)
                {
                    MarkWarm(root);
                    break;
                }
                if (doc == null && sw.ElapsedMilliseconds >= Math.Min(warmupMs, 900))
                {
                    MarkWarm(root);
                    break;
                }
                System.Threading.Thread.Sleep(100);
            }

            if (items == null)
            {
                string walked = SnapshotWalk(root, budget, interactiveOnly, depthLimit,
                                             Math.Max(300, timeBudgetMs / 2), idBase);
                int cut = walked.LastIndexOf('}');
                return (cut > 0 ? walked.Substring(0, cut) : walked)
                     + ",\"chromium\":" + (chromium ? "true" : "false")
                     + ",\"fallback\":\"" + (timedOut ? "timeout" : "error") + "\"}";
            }

            List<SnapItem> keep = new List<SnapItem>();
            foreach (SnapItem s in items)
            {
                if (s.W <= 1 || s.H <= 1) continue;
                if (IsContainerCt(s.Ct)) continue;
                if (s.Name.Length == 0 && !s.Interactive) continue;
                if (interactiveOnly && !s.Interactive) continue;
                // 与 DrawSomMarks 及 Rust 端严格一致的边界过滤，避免离屏元素打乱 eN 编号。
                if (clipW > 4 && clipH > 4)
                {
                    int rx = (int)s.L, ry = (int)s.T, rw = (int)s.W, rh = (int)s.H;
                    if (rx + rw <= clipX || ry + rh <= clipY || rx >= clipX + clipW || ry >= clipY + clipH)
                        continue;
                }
                if (doc != null) s.InDoc = CenterInside(s, doc);
                keep.Add(s);
            }
            int total = keep.Count;
            bool truncated = false;
            if (keep.Count > budget)
            {
                truncated = true;
                // plan-r0108-13：优先保留文档/内容区交互控件，其次窗口内普通交互控件，最后才是标题栏最小化/最大化/关闭等装饰按钮。
                Native.RECT wr = new Native.RECT();
                wr = VisibleFrame(root);
                int titleBarCut = wr.Top + 48;
                List<SnapItem> chosen = new List<SnapItem>(budget);
                for (int tier = 0; tier < 4 && chosen.Count < budget; tier++)
                {
                    foreach (SnapItem s in keep)
                    {
                        if (chosen.Count >= budget) break;
                        bool inTitleBar = !s.InDoc && s.T < titleBarCut && s.H <= 44;
                        int p = s.Interactive
                            ? (s.InDoc ? 0 : (inTitleBar ? 2 : 1))
                            : 3;
                        if (p == tier) chosen.Add(s);
                    }
                }
                chosen.Sort(delegate(SnapItem a, SnapItem b) { return a.Index.CompareTo(b.Index); });
                keep = chosen;
            }

            AttachNeighborLabels(items, keep);
            string dialogsJson = ExtractDialogsJson(root, items);

            StringBuilder sb = new StringBuilder(16384);
            for (int i = 0; i < keep.Count; i++)
            {
                SnapItem s = keep[i];
                if (i > 0) sb.Append(',');
                sb.Append("{\"i\":").Append(idBase + i)
                  .Append(",\"n\":\"").Append(Js.Esc(s.Name))
                  .Append("\",\"id\":\"").Append(Js.Esc(s.Id))
                  .Append("\",\"ct\":\"").Append(Js.Esc(s.Ct))
                  .Append("\",\"cls\":\"").Append(Js.Esc(s.Cls))
                  .Append("\",\"en\":").Append(s.Enabled ? "true" : "false")
                  .Append(",\"ix\":").Append(s.Interactive ? "true" : "false")
                  .Append(",\"d\":").Append(s.InDoc ? "1" : "0");
                if (!string.IsNullOrEmpty(s.Near))
                    sb.Append(",\"near\":\"").Append(Js.Esc(s.Near)).Append('"');
                if (s.IsPwd)
                    sb.Append(",\"pwd\":true");
                else if (!string.IsNullOrEmpty(s.Val))
                    sb.Append(",\"val\":\"").Append(Js.Esc(s.Val)).Append('"');
                sb.Append(",\"x\":").Append((int)(s.L + s.W / 2))
                  .Append(",\"y\":").Append((int)(s.T + s.H / 2))
                  .Append(",\"r\":[").Append((int)s.L).Append(',').Append((int)s.T)
                  .Append(',').Append((int)s.W).Append(',').Append((int)s.H).Append("]}");
            }
            string docJson = doc == null ? "null"
                : "[" + (int)doc.L + "," + (int)doc.T + "," + (int)doc.W + "," + (int)doc.H + "]";
            return "{\"nodes\":" + keep.Count + ",\"items\":[" + sb + "],\"visited\":" + items.Count
                 + ",\"total\":" + total
                 + ",\"truncated\":" + (truncated ? "true" : "false")
                 + ",\"path\":\"findall\",\"chromium\":" + (chromium ? "true" : "false")
                 + ",\"warmed\":" + (warmed ? "true" : "false")
                 + ",\"warmMs\":" + sw.ElapsedMilliseconds
                 + ",\"dialogs\":" + dialogsJson
                 + ",\"doc\":" + docJson + "}";
        }

    }
}
