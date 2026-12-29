// plan-core4-1228：单管道忙时仍须立即响应用户。物理接管与轮中指令分开复位，按键抬起始终可执行。
using System;
using System.Diagnostics;
using System.Threading;

namespace DesktopCore
{
    internal static partial class Program
    {
        internal static readonly EventWaitHandle CancelEvent = CreateCancel();
        internal static readonly ManualResetEvent PhysicalStop = new ManualResetEvent(false);
        private static readonly WaitHandle[] Interrupts = { CancelEvent, PhysicalStop };
        private static readonly WaitHandle[] Frames = { CancelEvent, PhysicalStop, StreamBuffer.FrameSignal };

        private static EventWaitHandle CreateCancel()
        {
            bool created;
            EventWaitHandle handle = new EventWaitHandle(false, EventResetMode.ManualReset,
                @"Local\cc_desktop_cancel_" + Process.GetCurrentProcess().Id, out created);
            if (!created) throw new InvalidOperationException("急停事件名已被占用，拒绝启动");
            return handle;
        }
        internal static bool Cancelled { get { return _shutdown || CancelEvent.WaitOne(0); } }
        internal static bool Interrupted { get { return Cancelled || StreamBuffer.IsUserTookOver(); } }
        internal static bool Pause(int ms)
        {
            return Interrupted || WaitHandle.WaitAny(Interrupts, Math.Max(0, ms)) != WaitHandle.WaitTimeout;
        }
        internal static void AwaitFrame(int timeoutMs)
        {
            if (!Interrupted) WaitHandle.WaitAny(Frames, Math.Max(0, timeoutMs));
        }
        internal static string StopReason()
        {
            if (StreamBuffer.IsUserTookOver()) return "检测到物理鼠标接管或 Esc，已交还控制权";
            if (Cancelled) return "收到中止或新指令，已暂停操控";
            return "";
        }
        private static string CheckGuard()
        {
            string reason = StopReason();
            if (reason.Length == 0)
            {
                StreamBuffer.EnsureActive(20000);
                if (!StreamBuffer.ReadyForInput()) reason = "无法启用鼠标或 Esc 接管保护，未派发输入";
                else reason = StopReason();
            }
            return reason;
        }
        private static string Refused(string reason)
        {
            return "{\"aborted\":true,\"dispatched\":false,\"actionState\":\"not_dispatched\",\"reason\":\""
                + Js.Esc(reason) + "\",\"userTookOver\":" + (StreamBuffer.IsUserTookOver() ? "true" : "false")
                + ",\"cancelled\":" + (Cancelled ? "true" : "false") + "}";
        }
    }

    internal static partial class StreamBuffer
    {
        private static readonly ManualResetEvent HooksReady = new ManualResetEvent(false);
        internal static WaitHandle FrameSignal { get { return FrameEvent; } }

        public static bool ReadyForInput()
        {
            return HooksReady.WaitOne(350) && HooksAlive;
        }
        public static bool HooksAlive
        {
            get { return _running && _hookHandle != IntPtr.Zero && _kbdHookHandle != IntPtr.Zero; }
        }
        private static void TakeOver(string reason)
        {
            if (_userTookOver) return;
            _userTookOverMs = NowMs();
            _takeoverReason = reason;
            _userTookOver = true;
            Program.PhysicalStop.Set();
            FrameEvent.Set();
        }
    }
}
