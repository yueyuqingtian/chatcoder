// plan-core4-1228：连点必须在本机闭环核对目标，复用批量回执与最后一刻输入保护。
// 区域模式只接受局部、单一、稳定变化。无新目标时等待，绝不重放前一次位置。
using System;
using System.Collections.Generic;

namespace DesktopCore
{
    internal static partial class Program
    {
        private const int MapW=160, MapH=100;
        internal static string ControlSignature(string hit, string expect, int x, int y)
        {
            if (!Js.GetBool(hit,"enabled",false) || !Js.GetBool(hit,"ix",false)) return "";
            var rect=Js.GetIntList(hit,"r");
            if (rect.Count!=4 || x<rect[0] || y<rect[1] || x>=rect[0]+rect[2] || y>=rect[1]+rect[3]) return "";
            string name=StripWsLower(Js.GetStr(hit,"n",""));
            if (name.Length==0) name=StripWsLower(Js.GetStr(hit,"label",""));
            if (name.Length==0 || name!=StripWsLower(expect)) return "";
            return Js.Json().Serialize(new {name=name, rect=rect, id=Js.GetStr(hit,"id",""), ct=Js.GetStr(hit,"ct",""),
                cls=Js.GetStr(hit,"cls",""), root=Js.GetLong(hit,"rootH",0)});
        }

        internal static int ChangePoint(byte[] prev, byte[] cur, Native.RECT window, IList<int> region,
                                        out int x, out int y)
        {
            int minX=MapW, minY=MapH, maxX=-1, maxY=-1, count=0;
            x=y=0;
            int w=window.Right-window.Left, h=window.Bottom-window.Top;
            for (int i=0; i<cur.Length; i++)
            {
                if (Math.Abs(cur[i]-prev[i])<22) continue;
                int col=i%MapW, row=i/MapW;
                int px=window.Left+(2*col+1)*w/(2*MapW), py=window.Top+(2*row+1)*h/(2*MapH);
                if (px<region[0] || py<region[1] || px>=region[2] || py>=region[3]) return -1;
                minX=Math.Min(minX,col); maxX=Math.Max(maxX,col);
                minY=Math.Min(minY,row); maxY=Math.Max(maxY,row);
                count++;
            }
            if (count<4) return 0;
            int area=(maxX-minX+1)*(maxY-minY+1);
            if (count*3<area || area>MapW*MapH/5) return -2;
            int centerX=(minX+maxX)/2, centerY=(minY+maxY)/2;
            int center=centerY*MapW+centerX;
            if (Math.Abs(cur[center]-prev[center])<22) return -2;
            // plan-core4-1228：高亮消失同样会形成紧凑变化块，核对当前中心与外围，拒绝空白背景。
            int neighbours=0, contrast=0;
            for (int row=Math.Max(0,minY-1);row<=Math.Min(MapH-1,maxY+1);row++)
            for (int col=Math.Max(0,minX-1);col<=Math.Min(MapW-1,maxX+1);col++)
            {
                if (row>=minY && row<=maxY && col>=minX && col<=maxX) continue;
                neighbours++;
                if (Math.Abs(cur[row*MapW+col]-cur[center])>=18) contrast++;
            }
            if (neighbours==0 || contrast*2<neighbours) return -3;
            x=window.Left+(2*centerX+1)*w/(2*MapW);
            y=window.Top+(2*centerY+1)*h/(2*MapH);
            return 1;
        }

        internal static bool AppearanceMatches(byte[] before, byte[] now)
        {
            int changed=0;
            for (int i=0;i<before.Length;i++)
                if (Math.Abs(before[i]-now[i])>26) changed++;
            return changed*5<=before.Length;
        }

        private static string WatchOp(string line)
        {
            string mode=Js.GetStr(line,"mode","control");
            bool area=mode=="region";
            int max=Js.GetInt(line,"maxClicks",3), timeout=Js.GetInt(line,"timeoutMs",5000);
            int interval=Js.GetInt(line,"intervalMs",250);
            var report=new BatchReport(line,max);
            var region=Js.GetIntList(line,"region");
            string expect=Js.GetStr(line,"expectName","");
            if ((!area && mode!="control") || max<1 || max>20 || timeout<250 || timeout>15000 || interval<200 || interval>2000)
                return report.Finish(line,"跟踪模式、次数或时限无效",false);
            if (area && (region.Count!=4 || (long)region[2]-region[0]<8 || (long)region[3]-region[1]<8))
                return report.Finish(line,"请提供窗口内的有效跟踪区域",false);
            if (!area && String.IsNullOrWhiteSpace(expect)) return report.Finish(line,"连点必须提供可核验的控件名称",false);
            if (Js.GetLong(line,"handle",0)<=0 || Js.GetLong(line,"expectedPid",0)<=0
                || Js.GetLong(line,"expectedStartTicks",0)<=0 || Js.GetIntList(line,"targetRect").Count!=4)
                return report.Finish(line,"跟踪前请重新观察目标窗口",false);
            string error=CheckGuard();
            if (error.Length>0) return report.Finish(line,error,false);
            var fence=new FrameFence();
            var request=Js.Object(line);
            request["focusFirst"]=false;
            request["strictWindow"]=true;
            if (area) {request["x"]=region[0]; request["y"]=region[1];}
            string bound=Js.Json().Serialize(request);
            error=fence.Bind(ref bound,area ? "region" : "click");
            if (error.Length>0) return report.Finish(line,error,true);
            Native.RECT r=fence.Rect;
            var baseline=Js.GetIntList(line,"targetRect");
            if (area && (r.Left!=baseline[0] || r.Top!=baseline[1] ||
                r.Right-r.Left!=baseline[2] || r.Bottom-r.Top!=baseline[3]))
                return report.Finish(line,"区域跟踪不接受已移动的窗口，请重新观察",false);
            if (area && (region[0]<r.Left || region[1]<r.Top || region[2]>r.Right || region[3]>r.Bottom))
                return report.Finish(line,"跟踪区域超出原窗口",false);
            IntPtr dc=Native.GetDC(IntPtr.Zero);
            if (dc==IntPtr.Zero) return report.Finish(line,"无法核实跟踪图像",false);
            try
            {
                using (var grid=new StreamBuffer.Dib(dc,MapW,MapH))
                using (var patch=new StreamBuffer.Dib(dc,32,16))
                {
                    FrameFence.Active=fence;
                    error=WatchLoop(dc,grid,patch,report,fence,area,region,expect,interval,timeout);
                }
            }
            catch (Exception ex) { error="跟踪已中止：" + ex.GetType().Name; }
            finally
            {
                FrameFence.Active=null;
                Native.ReleaseDC(IntPtr.Zero,dc);
            }
            report.Dispatched |= fence.Sent;
            return report.Finish(line,error,true);
        }

        private static string WatchLoop(IntPtr dc, StreamBuffer.Dib grid, StreamBuffer.Dib patch, BatchReport report,
            FrameFence f, bool area, IList<int> region, string expect, int interval, int timeout)
        {
            var r=f.Rect;
            int w=r.Right-r.Left, h=r.Bottom-r.Top;
            int x=f.X, y=f.Y, idle=0;
            byte[] before=new byte[MapW*MapH], after=new byte[MapW*MapH];
            byte[] refPatch=new byte[32*16], curPatch=new byte[32*16];
            string reference="";
            if (!grid.Read(dc,r.Left,r.Top,w,h,before)) return "未取得跟踪基线";
            if (!area)
            {
                if (!Input.MoveTo(x,y) || Pause(35)) return "目标定位已中止";
                reference=ControlSignature(Sensing.HitBrief(x,y,170),expect,x,y);
                if (reference.Length==0 || !patch.Read(dc,x-32,y-16,64,32,refPatch)) return "无法核实指定控件";
            }
            while (report.Completed<report.Total)
            {
                long start=report.Timer.ElapsedMilliseconds;
                if (start>=timeout) return "等待目标变化超时";
                string reason=f.Check(true);
                if (reason.Length!=0) return reason;
                if (area)
                {
                    if (!grid.Read(dc,r.Left,r.Top,w,h,after)) return "无法取得新的区域画面";
                    int status=ChangePoint(before,after,r,region,out x,out y);
                    if (status==-3) return "区域目标已消失或无法与背景区分";
                    if (status<0) return status==-1 ? "跟踪区域外出现变化" : "区域变化不是唯一目标";
                    if (status==0) { AwaitFrame(42); continue; }
                    if (Pause(32)) return StopReason();
                    int otherX,otherY;
                    if (!grid.Read(dc,r.Left,r.Top,w,h,after)
                        || ChangePoint(before,after,r,region,out otherX,out otherY)!=1 || otherX!=x || otherY!=y)
                        return "目标在确认期间移动或消失";
                    if (!FrameFence.At(f.Window,x,y,true) || !Input.MoveTo(x,y) || Pause(15)) return "区域目标已被遮挡";
                    string hit=Sensing.HitBrief(x,y,140);
                    if (!Js.GetBool(hit,"enabled",false)) return "未确认区域目标可用";
                    if (expect.Length>0 && ControlSignature(hit,expect,x,y).Length==0) return "区域目标与指定控件不符";
                    if (!grid.Read(dc,r.Left,r.Top,w,h,after)
                        || ChangePoint(before,after,r,region,out otherX,out otherY)!=1 || otherX!=x || otherY!=y)
                        return "按下前区域发生变化";
                    byte[] tmp=before; before=after; after=tmp;
                }
                else
                {
                    if (ControlSignature(Sensing.HitBrief(x,y,170),expect,x,y)!=reference
                        || !patch.Read(dc,x-32,y-16,64,32,curPatch) || !AppearanceMatches(refPatch,curPatch))
                        return "控件位置、名称、外观或可用状态已改变";
                }
                if (report.Timer.ElapsedMilliseconds>=timeout) return "已到跟踪时限";
                if (f.Check(true).Length!=0 || !FrameFence.At(f.Window,x,y,true) || !Input.EnsureAt(x,y))
                    return "落点或焦点已变化";
                StreamBuffer.FocusPoint(x,y);
                StreamBuffer.NotifyAction();
                if (!Input.Press("left",1)) return Interrupted ? StopReason() : "按下失败，已停止跟踪";
                report.Mark=true; report.X=x; report.Y=y;
                report.Record("click",start,"",true);
                string settled=StreamBuffer.WaitSettle(0,Math.Min(interval,200),32,110);
                if (Interrupted) return StopReason();
                if (!Js.GetBool(settled,"sawNewFrame",false)) return "未取得点击后的新帧";
                if (!Js.GetBool(settled,"stable",false)) return "点击后画面仍在变化";
                if (f.Check(true).Length!=0) return "窗口已变化";
                if (!area)
                {
                    if (!grid.Read(dc,r.Left,r.Top,w,h,after)) return "未取得点击后的窗口画面";
                    int changed=0;
                    for (int i=0;i<after.Length;i++) if (Math.Abs(after[i]-before[i])>=18) changed++;
                    idle=changed<2 ? idle+1 : 0;
                    if (idle>=3) return "同一窗口连续三次无有效反应";
                    byte[] tmp=before; before=after; after=tmp;
                }
                if (report.Completed<report.Total)
                {
                    long remain=Math.Min(start+interval,timeout)-report.Timer.ElapsedMilliseconds;
                    if (remain>0 && Pause((int)remain)) return StopReason();
                }
            }
            return "";
        }
    }
}
