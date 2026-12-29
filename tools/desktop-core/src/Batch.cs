// plan-core4-1228：整批只过一次管道。每步独立复核身份，第一处不确定就停，回执只记录确实完成的步骤。
using System;
using System.Collections.Generic;
using System.Diagnostics;

namespace DesktopCore
{
    internal static partial class Program
    {
        private sealed class BatchReport
        {
            internal string Id, Preview = "";
            internal int Completed, Total;
            internal bool Dispatched, Mark;
            internal int X, Y;
            internal readonly List<object> Journal = new List<object>();
            internal readonly Stopwatch Timer = Stopwatch.StartNew();

            internal BatchReport(string line, int total)
            {
                Id = Js.GetStr(line,"actionId","");
                Total = total;
            }

            internal string Finish(string line, string reason, bool allowObserve)
            {
                if (Interrupted) reason = StopReason();
                if (reason.Length == 0 && Completed != Total) reason = "动作未全部完成";
                string obs = "null", observationError = "";
                bool failed = reason.Length > 0;
                if (!Interrupted && allowObserve && (failed || Js.GetBool(line, "thenObserve", true)))
                {
                    InvalidateUiaCache();
                    try { obs = ObserveOp(line, true, Mark, X, Y); }
                    catch (Exception ex) { observationError = "未能取得动作后画面：" + ex.GetType().Name; }
                }
                if (Interrupted) { reason = StopReason(); failed = true; obs = "null"; }
                string meta = Js.Json().Serialize(new {
                    actionId=Id, aborted=failed, dispatched=Dispatched, completed_steps=Completed, at=Mark ? new int[]{X,Y} : null,
                    total_steps=Total, stopped_reason=reason, steps=Journal, elapsedMs=Timer.ElapsedMilliseconds,
                    userTookOver=StreamBuffer.IsUserTookOver(), cancelled=Cancelled, pointPreview=Preview,
                    observeError=observationError, actionState=failed ? (Dispatched ? "dispatched_failed" : "not_dispatched") : "completed"
                });
                return meta.Substring(0,meta.Length-1) + ",\"observe\":" + obs + "}";
            }

            internal void Record(string op, long since, string reason, bool sent)
            {
                Dispatched |= sent;
                if (reason.Length == 0) Completed++;
                Journal.Add(new { op=op, elapsedMs=Timer.ElapsedMilliseconds-since, ok=reason.Length==0, dispatched=sent, reason=reason });
            }
        }

        private static string ValidateStep(string line, int index)
        {
            if (Js.Object(line) == null) return "动作格式无效";
            string kind = Js.GetStr(line, "kind", Js.GetStr(line, "op", ""));
            switch (kind)
            {
                case "wait":
                    int ms = Js.GetInt(line,"ms",300);
                    if (ms < 1 || ms > 5000) return "等待时间超出 1–5000 毫秒";
                    break;
                case "click":
                    if (Js.GetInt(line, "x", int.MinValue)==int.MinValue || Js.GetInt(line, "y", int.MinValue)==int.MinValue)
                        return "点击坐标不完整";
                    string b = Js.GetStr(line,"button","left");
                    if (b!="left" && b!="right" && b!="middle") return "鼠标键无效";
                    if (Js.GetInt(line,"count",1)<1 || Js.GetInt(line,"count",1)>3) return "点击次数无效";
                    break;
                case "type": case "wait_click":
                    if (Js.GetStr(line,"text","").Length == 0) return "动作缺少文本";
                    break;
                case "keys":
                    if (String.IsNullOrWhiteSpace(Js.GetStr(line,"keys",""))) return "未指定按键";
                    break;
                case "scroll":
                    if (HasField(line,"x") != HasField(line,"y") || Js.GetInt(line,"clicks",0)==0)
                        return "滚动参数不完整";
                    break;
                case "drag":
                    foreach (string key in new string[]{"x1","y1","x2","y2"})
                        if (Js.GetInt(line,key,int.MinValue)==int.MinValue) return "拖拽坐标不完整";
                    break;
                case "focus":
                    if (Js.GetLong(line,"handle",0)==0 && String.IsNullOrWhiteSpace(Js.GetStr(line,"title","")))
                        return "激活前需指定窗口";
                    break;
                case "launch":
                    if (Js.GetBool(line,"waitChange",false)) return "请在启动后单独断言窗口或等待变化";
                    if (index!=0 || String.IsNullOrWhiteSpace(Js.GetStr(line,"keyword","")))
                        return "启动程序必须是首步且指定应用名";
                    break;
                default: return "不支持的批量动作";
            }
            if (Js.GetStr(line,"text","").Length>16384 || Js.GetStr(line,"keys","").Length>512)
                return "单步输入过长";
            return "";
        }

        private static string ResultError(string response, BatchReport report, ref bool sent)
        {
            sent |= Js.GetBool(response, "dispatched", false);
            if (Interrupted) return StopReason();
            if (Js.GetBool(response, "mutated", false)) return "目标区域突变，请按新画面重新确认";
            if (Js.GetBool(response, "aborted", false)) return Js.GetStr(response, "reason", "输入被拦截");
            object action = Js.Field(response,"action");
            if (action == null) return Js.GetStr(response, "error", "未收到完整动作回执，禁止重放");
            string act = Js.Json().Serialize(action);
            if (Js.GetBool(act,"clicked",false))
            {
                report.Mark = true; report.X=Input.LastX; report.Y=Input.LastY;
            }
            report.Preview = Js.GetStr(act,"pointPreview","");
            string message = Js.GetStr(act,"reason", Js.GetStr(act,"error",Js.GetStr(act,"keysError","")));
            if (message.Length != 0) return message;
            if (Js.GetBool(act,"timedOut",false)) return "等待候选超时";
            if (Js.GetBool(act,"preHitMismatch",false)) return "点击前控件复核不符";
            if (Js.GetBool(act,"aborted",false) || Js.GetStr(response,"actionState","")!="dispatched_ok")
                return "动作未完整执行，后续动作已停止";
            return "";
        }

        private static string RunStep(string step, string kind, BatchReport report, ref FrameFence anchor, ref bool sent)
        {
            bool focus = kind=="focus";
            if (kind == "launch")
            {
                if (Interrupted) return StopReason();
                string started = Apps.Start("", Js.GetStr(step,"keyword",""), 5000);
                long h = Js.GetLong(started,"handle",0);
                sent = Js.GetLong(started,"pid",0)>0;
                if (h==0) return Js.GetStr(started,"error","启动后未确认目标窗口，停止后续输入");
                step = Js.Json().Serialize(new {handle=h, expectedPid=Js.GetLong(started,"pid",0)});
            }
            var req = Js.Object(step);
            bool popup = kind=="wait_click";
            if (popup && report.Mark)
            {
                req["anchorX"]=report.X;
                req["anchorY"]=report.Y;
            }
            if (anchor != null && !focus)
            {
                anchor.StrictWindow = !popup;
                string changed = anchor.Check(true);
                if (changed.Length>0) return changed;
                if (Js.GetLong(step,"handle",anchor.Window.ToInt64())!=anchor.Window.ToInt64())
                    return "后续动作目标改变，请显式激活目标窗口";
                if (Js.GetLong(step,"expectedPid",anchor.Pid)!=anchor.Pid ||
                    Js.GetLong(step,"expectedStartTicks",anchor.Started)!=anchor.Started)
                    return "后续动作的进程身份不一致";
                req["handle"] = anchor.Window.ToInt64();
                req["expectedPid"] = anchor.Pid;
                req["expectedStartTicks"] = anchor.Started;
            }
            req["strictWindow"]=!popup;
            req["focusFirst"]=focus;
            req["thenObserve"]=false;
            req["streamSettle"]=false;
            req["settle"]=false;
            req["kind"]=kind;
            step=Js.Json().Serialize(req);
            var current = new FrameFence();
            string error=current.Bind(ref step, kind);
            if (error.Length>0) return error;
            anchor = current;
            bool waitChange=Js.GetBool(step,"waitChange",false);
            if (waitChange && !StreamBuffer.EnsureBaseline())
                return Interrupted ? StopReason() : "无法获取动作前的基线，未派发输入";
            if (waitChange && focus) StreamBuffer.NotifyAction();
            if (kind=="wait")
            {
                if (waitChange) StreamBuffer.NotifyAction();
                if (Pause(Js.GetInt(step,"ms",300))) return StopReason();
            }
            else if (kind!="launch")
            {
                FrameFence.Active=current;
                try
                {
                    string response=BoundAct(step,current);
                    error=ResultError(response,report,ref sent);
                }
                finally { sent |= current.Sent; FrameFence.Active=null; }
                if (error.Length>0) return error;
            }
            if (Interrupted) return StopReason();
            if (waitChange || (kind!="wait" && kind!="launch" && !focus))
            {
                int timeout=waitChange ? Math.Max(100, Math.Min(5000, Js.GetInt(step,"changeTimeoutMs",1400))) : 180;
                string settle=StreamBuffer.WaitSettle(0,timeout,32,waitChange ? timeout : 60);
                if (Interrupted) return StopReason();
                if (waitChange && (!Js.GetBool(settle,"sawChange",false) || !Js.GetBool(settle,"stable",false)))
                    return "超时前未观察到稳定的界面变化";
                if (Js.GetBool(settle,"noNewFrame",true)) return "未取得动作后的新帧，请重新观察";
                if (!Js.GetBool(settle,"stable",false)) return "动作后界面仍在变化，请重新观察";
            }
            string wait = Js.GetStr(step,"waitText","").Trim();
            if (wait.Length>0)
            {
                var next = new Dictionary<string,object>{
                    {"kind","wait_click"}, {"text",wait}, {"timeoutMs",Js.GetInt(step,"waitTimeoutMs",1800)},
                    {"preferPopup",Js.GetBool(step,"preferPopup",true)}, {"fallbackKeys",Js.GetStr(step,"fallbackKeys","")}
                };
                if (report.Mark) { next["anchorX"]=report.X; next["anchorY"]=report.Y; }
                error=RunStep(Js.Json().Serialize(next),"wait_click",report,ref anchor,ref sent);
                if (error.Length>0) return error;
            }
            if (Js.GetBool(step,"assertWindow",true))
            {
                anchor.StrictWindow=true;
                return anchor.Check(true);
            }
            return StopReason();
        }

        private static string BatchOp(string line)
        {
            object[] raw=Js.Field(line,"steps") as object[];
            var report=new BatchReport(line, raw==null ? 0 : raw.Length);
            if (report.Total<1 || report.Total>12) return report.Finish(line,"批量操作需要 1–12 步",false);
            string[] steps=new string[report.Total];
            for (int i=0; i<report.Total; i++)
            {
                steps[i]=Js.Json().Serialize(raw[i]);
                string invalid=ValidateStep(steps[i],i);
                if (invalid.Length>0) return report.Finish(line,"第 "+(i+1)+" 步："+invalid,false);
            }
            FrameFence anchor=null;
            foreach (string step in steps)
            {
                string kind=Js.GetStr(step,"kind",Js.GetStr(step,"op",""));
                long since=report.Timer.ElapsedMilliseconds;
                string reason=CheckGuard();
                if (since>=30000) reason="批量操作达到 30 秒上限";
                bool sent=false;
                try
                {
                    if (reason.Length==0) reason=RunStep(step,kind,report,ref anchor,ref sent);
                }
                catch (Exception ex)
                {
                    reason="执行异常，已停止后续动作，请核实现场：" + ex.GetType().Name;
                }
                report.Record(kind,since,reason,sent);
                if (reason.Length!=0) return report.Finish(line,reason,anchor!=null || sent);
            }
            return report.Finish(line,"",true);
        }
    }
}
