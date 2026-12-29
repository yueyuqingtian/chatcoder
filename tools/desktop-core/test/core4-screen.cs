// plan-core4-1228：仅在独立测试构建中链接。所有输出写入内存画布，绝不聚焦桌面窗口或发送系统输入。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;

namespace DesktopCore
{
    internal static class Fixture
    {
        private static readonly IntPtr target = new IntPtr(171);
        private static readonly IntPtr other = new IntPtr(222);
        internal static readonly object sync = new object();
        private static IntPtr surface, bitmap, old;
        private static int down, up, keys, release, offsetX, offsetY, width=720, version;
        private static Native.POINT cursor;
        private static string mode="", input="";
        private static bool active=true;
        private static bool show;
        internal static string Control(string line)
        {
            var op=Js.GetStr(line,"op","");
            if(op=="lab"){
                lock(sync){
                    mode=Js.GetStr(line,"mode","normal");
                    down=up=keys=release=version=0;
                    offsetX=Js.GetInt(line,"dx",0);offsetY=Js.GetInt(line,"dy",0);
                    width=Js.GetInt(line,"w",720);
                    input="";active=true;show=mode=="disappear";
                    Draw();
                    if(mode=="region" || mode=="outside" || mode=="disappear") {
                        ThreadPool.QueueUserWorkItem(delegate {Thread.Sleep(370);lock(sync){show=mode!="disappear";Draw();}});
                    }
                }
            }
            if(op=="ocr_test"){
                try{
                    using(var b=new Bitmap(220,80)){
                        using(var g=Graphics.FromImage(b))
                        using(var f=new Font("Arial",28,FontStyle.Bold,GraphicsUnit.Pixel)){
                            g.Clear(Color.White);g.DrawString("Confirm",f,Brushes.Black,54,22);
                        }
                        bool hit=PointCheck.Recognize(b,"Confirm");
                        bool mismatch=PointCheck.Recognize(b,"Discard");
                        return Js.Json().Serialize(new {hit=hit,mismatch=mismatch});
                    }
                }catch(Exception ex){return Js.Json().Serialize(new {problem=ex.ToString()});}
            }
            if(op=="sample_test"){
                byte[] first=new byte[160*120], next=new byte[160*120];
                int[] dirty=new int[4];
                for(int x=19;x<25;x++) for(int y=30;y<36;y++) next[y*160+x]=230;
                int changed=StreamBuffer.FocusDiff(next,first,300,400,dirty);
                var noise=new StreamBuffer.Flicker();
                var result=new List<bool>();
                foreach(uint n in new uint[]{12,15,12,15,16}) result.Add(noise.Noise(dirty,0,0,800,500,100+result.Count*110,n));
                return Js.Json().Serialize(new {changed=changed,dirty=dirty,noise=result});
            }
            return Js.Json().Serialize(new {down=down, up=up, keys=keys, releases=release, typed=input, x=cursor.X, y=cursor.Y});
        }

        internal static void Draw()
        {
            if(surface==IntPtr.Zero) {
                surface=Native.CreateCompatibleDC(IntPtr.Zero);
                using(var frame=new Bitmap(800,500)) bitmap=frame.GetHbitmap();
                old=Native.SelectObject(surface,bitmap);
                if(surface==IntPtr.Zero || old==IntPtr.Zero) throw new InvalidOperationException("测试画布不可用");
            }
            using(var g=Graphics.FromHdc(surface))
            using(var heading=new Font("Microsoft YaHei UI",16,FontStyle.Bold,GraphicsUnit.Pixel))
            using(var body=new Font("Microsoft YaHei UI",13,GraphicsUnit.Pixel)){
                g.Clear(Color.FromArgb(237,241,247));
                g.TranslateTransform(40+offsetX,30+offsetY);
                g.FillRectangle(Brushes.White,0,0,width,435);
                g.DrawString("隔离表单   /   变更审阅",heading,Brushes.Black,36,30);
                g.DrawString("请输入本轮测试内容",body,Brushes.DimGray,36,79);
                g.DrawRectangle(Pens.LightGray,36,106,550,38);
                g.DrawString(input,body,Brushes.Black,44,115);
                g.FillRectangle(Brushes.Navy,60,192,112,36);
                g.DrawString("下一页",body,Brushes.White,95,201);
                g.DrawRectangle(Pens.DimGray,204,202,16,16);
                if(version%2==1) g.FillRectangle(Brushes.Green,208,206,9,9);
                g.DrawString("本页已核实",body,Brushes.Black,227,200);
                if(mode!="tiny")g.FillRectangle(version%2==1?Brushes.LightSteelBlue:Brushes.WhiteSmoke,36,267,295,48);
                g.DrawString("已处理 " + (mode=="tiny"?0:version) + " 份表单",body,Brushes.Black,55,280);
                if(show)g.FillRectangle(Brushes.DarkOrange, mode=="outside"?410:70,331,70,35);
                g.Flush(System.Drawing.Drawing2D.FlushIntention.Sync);
            }
        }
        internal static IntPtr GetDC(IntPtr ignored){lock(sync){if(surface==IntPtr.Zero)Draw();return surface;}}
        internal static int ReleaseDC(IntPtr h,IntPtr dc){return 1;}
        internal static int GetSystemMetrics(int k){
            if(k==Native.SM_CXSCREEN || k==Native.SM_CXVIRTUALSCREEN)return 800;
            if(k==Native.SM_CYSCREEN || k==Native.SM_CYVIRTUALSCREEN)return 500;
            return 0;
        }
        internal static bool GetCursorPos(out Native.POINT p){p=cursor;return true;}
        internal static bool SetCursorPos(int x,int y){cursor.X=mode=="immobile"?x+8:x;cursor.Y=y;return true;}
        internal static bool IsWindowVisible(IntPtr h){return h==target || h==other;}
        internal static bool IsIconic(IntPtr h){return false;}
        internal static bool IsCloaked(IntPtr h){return false;}
        internal static bool IsWindowEnabled(IntPtr h){return true;}
        internal static uint GetWindowThreadProcessId(IntPtr h,out uint pid){pid= h==target?11u:12u;return 1;}
        internal static long ProcessStartTicks(uint pid){return pid==11?638201203040506070L:31L;}
        internal static IntPtr GetForegroundWindow(){return active?target:other;}
        internal static bool IsOwnedPopupOrMenu(IntPtr c,IntPtr a){return c==a;}
        internal static IntPtr GetAncestor(IntPtr h,uint flags){return h;}
        internal static IntPtr WindowFromPoint(Native.POINT p){
            if(mode=="overlay" || p.X<40 || p.X>=40+width || p.Y<30 || p.Y>=465) return other;
            return target;
        }
        internal static int GetWindowTextW(IntPtr h,System.Text.StringBuilder sb,int n){sb.Append("隔离表单");return sb.Length;}
        internal static Native.RECT VisibleFrame(IntPtr h){return new Native.RECT{
            Left=40+offsetX,Top=30+offsetY,Right=40+offsetX+width,Bottom=465+offsetY};}
        internal static IntPtr Resolve(long h,string title,string proc){return h==0?target:new IntPtr(h);}
        internal static bool Focus(IntPtr h){return h==target && active;}
        internal static void WarmAsync(IntPtr h){}
        internal static string ProcName(uint pid){return "lab";}
        internal static bool OpenClipboard(IntPtr h){return false;}
        internal static bool IsOwnChatCoderWindow(IntPtr h){return false;}
        internal static List<WinInfo> ListWindows(bool visibleOnly,int n){
            return new List<WinInfo>{new WinInfo{Handle=171,Pid=11,Title="隔离表单",ProcessName="lab",Foreground=true,
                Left=40+offsetX,Top=30+offsetY,Width=width,Height=435}};
        }
        internal static string Snapshot(IntPtr h,int budget,bool i,int d,int ms,int wm,int x=0,int y=0,int w=800,int ht=500,int first=1){
            return Js.Json().Serialize(new {items=new []{
                new {i=first,ct="Button",n="下一页",r=new int[]{100+offsetX,222+offsetY,112,36}},
                new {i=first+1,ct="Edit",n="内容",r=new int[]{76,136,550,38}}
            }});
        }
        internal static string HitBrief(int x,int y,int timeout){
            bool edit=y<200;
            string name=edit?"内容":"下一页";
            if(mode=="changed" && down>=1 || mode=="mismatch")name="另一页";
            if(mode=="anonymous")name="";
            return Js.Json().Serialize(new {n=name, id="b",ct=edit?"Edit":"Button",
                cls="button",ix=true,enabled=mode!="disabled",rootH=171,
                r=edit?new int[]{76,136,550,38}:new int[]{100+offsetX,222+offsetY,112,36}});
        }
        internal static Input.FocusedInfo ReadFocusedInfo(){
            return new Input.FocusedInfo{Ct=mode=="unknown"?"Pane":"Edit",Name="内容",HasValue=true,
                RuntimeId=mode=="swapped" && keys>0?"new":"orig",CanClear=mode!="unknown",
                Value=mode=="empty"?"":mode=="prefix" && input.Length>1?input.Substring(0,1):input};
        }
        internal static bool FindPopupMatch(IntPtr h,string s,bool a,bool anchor,int x,int y,int ms,
            out string name,out string ct,out int cx,out int cy,out bool ambiguous) {
            name="下一页";ct="Button";cx=156;cy=240;ambiguous=mode=="ambiguous";return s==name && mode!="missing" && !ambiguous;
        }
        internal static uint SendInput(uint count, Native.INPUT[] arr,int size){
            lock(sync){
                foreach(var e in arr){
                    if(e.type==Native.INPUT_MOUSE){
                        uint f=e.u.mi.dwFlags;
                        if((f&Native.MOUSEEVENTF_MOVE)!=0)SetCursorPos(e.u.mi.dx*800/65536,e.u.mi.dy*500/65536);
                        if((f&Native.MOUSEEVENTF_LEFTDOWN)!=0){
                            down++;
                            if(mode=="cancel")Program.CancelEvent.Set();
                            if(mode=="mouse" || mode=="esc" || mode=="injected")StreamBuffer.SimulateTakeover(mode);
                        }
                        if((f&Native.MOUSEEVENTF_LEFTUP)!=0){
                            up++;
                            if(mode=="drift")cursor.X+=7;
                            if(mode=="lost")active=false;
                            if(mode!="static"){version++;Draw();}
                        }
                    } else if ((e.u.ki.dwFlags&Native.KEYEVENTF_KEYUP)!=0)release++;
                    else {
                        keys++;
                        if((e.u.ki.dwFlags&Native.KEYEVENTF_UNICODE)!=0){input+=(char)e.u.ki.wScan;Draw();}
                        if(mode=="stop_key")Program.CancelEvent.Set();
                    }
                }
            }
            return count;
        }
    }

    internal static partial class StreamBuffer
    {
        internal static void FakeHook(){
            _hookHandle=_kbdHookHandle=new IntPtr(1);HooksReady.Set();
        }
        internal static void SimulateTakeover(string mode){
            IntPtr ptr=Marshal.AllocHGlobal(128);
            try{
                if(mode=="esc"){
                    Marshal.StructureToPtr(new KBDLLHOOKSTRUCT{vkCode=VK_ESCAPE},ptr,false);
                    KeyboardHookCallback(0,new IntPtr(WM_KEYDOWN),ptr);
                }else{
                    var m=new MSLLHOOKSTRUCT();
                    if(mode=="injected")m.flags=LLMHF_INJECTED;
                    foreach(int x in new int[]{60,108}){
                        m.pt.X=x;Marshal.StructureToPtr(m,ptr,false);
                        MouseHookCallback(0,new IntPtr(WM_MOUSEMOVE),ptr);
                    }
                }
            }finally{Marshal.FreeHGlobal(ptr);}
        }
    }
}
