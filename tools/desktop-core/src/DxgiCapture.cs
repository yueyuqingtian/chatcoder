// plan-core4-1228：只取合成器脏区和移动元数据，不读回整张 GPU 纹理。每个输出使用同一适配器创建设备。
// 槽位按 Windows SDK dxgi.h / dxgi1_2.h 的 C vtable 核对；所有句柄限定在同一个采集线程。
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace DesktopCore
{
    internal sealed class DxgiCapture : IDisposable
    {
        private const int NotFound = unchecked((int)0x887A0002);
        private const int WaitTimeout = unchecked((int)0x887A0027);
        private const uint Capacity = 1024 * 1024;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct OutputDesc
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
            public Native.RECT Bounds;
            public int Attached, Rotation;
            public IntPtr Monitor;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FrameInfo
        {
            public long Present, Mouse;
            public uint Frames;
            public int Coalesced, Protected;
            public int PointerX, PointerY, Visible;
            public uint MetadataSize, ShapeSize;
        }

        [DllImport("dxgi.dll", ExactSpelling = true)]
        private static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
        [DllImport("d3d11.dll", ExactSpelling = true)]
        private static extern int D3D11CreateDevice(IntPtr adapter, int driver, IntPtr software, uint flags,
            IntPtr levels, uint count, uint sdk, out IntPtr device, out int level, out IntPtr context);

        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Enumerate(IntPtr self, uint index, out IntPtr item);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Describe(IntPtr self, out OutputDesc desc);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Duplicate(IntPtr self, IntPtr device, out IntPtr dup);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int Acquire(IntPtr self, uint timeout, out FrameInfo info, out IntPtr resource);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int ReadRects(IntPtr self, uint bytes, IntPtr dest, out uint used);
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int ReleaseFrame(IntPtr self);

        private static T Method<T>(IntPtr obj, int slot) where T : class
        {
            if (obj == IntPtr.Zero) throw new InvalidOperationException("DXGI 设备无效");
            IntPtr ptr = Marshal.ReadIntPtr(Marshal.ReadIntPtr(obj), slot * IntPtr.Size);
            return (T)(object)Marshal.GetDelegateForFunctionPointer(ptr, typeof(T));
        }

        private sealed class Output
        {
            public IntPtr Handle;
            public Native.RECT Rect;
            public Acquire Next;
            public ReadRects Dirty, Moves;
            public ReleaseFrame Release;
        }

        private readonly List<Output> displays = new List<Output>();
        private IntPtr buffer;
        public int Count { get { return displays.Count; } }
        public long Frames, DirtyCount, MoveCount;

        public static DxgiCapture Open(out string fallback)
        {
            fallback = "";
            DxgiCapture capture = new DxgiCapture();
            try
            {
                capture.OpenOutputs();
                if (capture.Count == 0) throw new InvalidOperationException("无可复制输出");
                capture.buffer = Marshal.AllocHGlobal((int)Capacity);
                return capture;
            }
            catch (Exception ex)
            {
                fallback = ex is COMException ? "DXGI 0x" + ex.HResult.ToString("X") : ex.GetType().Name;
                capture.Dispose();
                return null;
            }
        }

        private static void Check(int hr)
        {
            if (hr < 0) throw new COMException("DXGI 不可用", hr);
        }

        private void OpenOutputs()
        {
            Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
            IntPtr factory;
            Check(CreateDXGIFactory1(ref iid, out factory));
            try
            {
                Enumerate adapters = Method<Enumerate>(factory, 12);
                for (uint a = 0; a < 32; a++)
                {
                    IntPtr adapter;
                    int hr = adapters(factory, a, out adapter);
                    if (hr == NotFound) break;
                    Check(hr);
                    IntPtr device = IntPtr.Zero, context = IntPtr.Zero;
                    try
                    {
                        Enumerate outputs = Method<Enumerate>(adapter, 7);
                        for (uint i = 0; i < 32; i++)
                        {
                            IntPtr display;
                            hr = outputs(adapter, i, out display);
                            if (hr == NotFound) break;
                            Check(hr);
                            try
                            {
                                OutputDesc desc;
                                Check(Method<Describe>(display, 7)(display, out desc));
                                if (desc.Attached == 0) continue;
                                // 旋转输出的脏区处在未旋转的纹理空间，退回物理像素路径以免击中另一片区域。
                                if (desc.Rotation > 1) throw new NotSupportedException("旋转输出");
                                if (device == IntPtr.Zero)
                                {
                                    int level;
                                    Check(D3D11CreateDevice(adapter, 0, IntPtr.Zero, 32, IntPtr.Zero, 0, 7,
                                        out device, out level, out context));
                                }
                                Attach(display, device, desc.Bounds);
                            }
                            finally { Marshal.Release(display); }
                        }
                    }
                    finally
                    {
                        if (context != IntPtr.Zero) Marshal.Release(context);
                        if (device != IntPtr.Zero) Marshal.Release(device);
                        Marshal.Release(adapter);
                    }
                }
            }
            finally { Marshal.Release(factory); }
        }

        private void Attach(IntPtr display, IntPtr device, Native.RECT bounds)
        {
            Guid iid = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
            IntPtr output;
            Check(Marshal.QueryInterface(display, ref iid, out output));
            try
            {
                IntPtr handle;
                Check(Method<Duplicate>(output, 22)(output, device, out handle));
                Output entry = new Output { Handle = handle, Rect = bounds };
                displays.Add(entry);
                entry.Next = Method<Acquire>(handle, 8);
                entry.Dirty = Method<ReadRects>(handle, 9);
                entry.Moves = Method<ReadRects>(handle, 10);
                entry.Release = Method<ReleaseFrame>(handle, 14);
            }
            finally { Marshal.Release(output); }
        }

        private static void Include(int[] r, Native.RECT bounds, int x, int y, int w, int h)
        {
            if (w <= 0 || h <= 0) return;
            int l = Math.Max(bounds.Left, bounds.Left + x), t = Math.Max(bounds.Top, bounds.Top + y);
            int right = Math.Min(bounds.Right, bounds.Left + x + w);
            int bottom = Math.Min(bounds.Bottom, bounds.Top + y + h);
            if (l >= right || t >= bottom) return;
            if (r[2] > 0)
            {
                right = Math.Max(right, r[0] + r[2]);
                bottom = Math.Max(bottom, r[1] + r[3]);
                l = Math.Min(l, r[0]); t = Math.Min(t, r[1]);
            }
            r[0] = l; r[1] = t; r[2] = right - l; r[3] = bottom - t;
        }

        private void Read(Output output, bool moves, int[] dirty)
        {
            uint bytes;
            ReadRects read = moves ? output.Moves : output.Dirty;
            Check(read(output.Handle, Capacity, buffer, out bytes));
            int stride = moves ? 24 : 16;
            if (bytes > Capacity || bytes % stride != 0) throw new InvalidOperationException("无效脏区长度");
            for (int off = 0; off < bytes; off += stride)
            {
                int at = moves ? off + 8 : off;
                int l = Marshal.ReadInt32(buffer, at), t = Marshal.ReadInt32(buffer, at + 4);
                int w = Marshal.ReadInt32(buffer, at + 8) - l, h = Marshal.ReadInt32(buffer, at + 12) - t;
                Include(dirty, output.Rect, l, t, w, h);
                if (moves)
                {
                    Include(dirty, output.Rect, Marshal.ReadInt32(buffer, off), Marshal.ReadInt32(buffer, off + 4), w, h);
                    MoveCount++;
                }
                else DirtyCount++;
            }
        }

        public bool Poll(int[] dirty, out string fallback)
        {
            fallback = "";
            Array.Clear(dirty, 0, 4);
            try
            {
                foreach (Output output in displays)
                {
                    FrameInfo frame;
                    IntPtr image;
                    int hr = output.Next(output.Handle, 0, out frame, out image);
                    if (hr == WaitTimeout) continue;
                    Check(hr);
                    try
                    {
                        Frames++;
                        if (frame.MetadataSize > Capacity)
                        {
                            Native.RECT b = output.Rect;
                            Include(dirty, b, 0, 0, b.Right - b.Left, b.Bottom - b.Top);
                        }
                        else if (frame.MetadataSize > 0)
                        {
                            Read(output, true, dirty);
                            Read(output, false, dirty);
                        }
                    }
                    finally
                    {
                        if (image != IntPtr.Zero) Marshal.Release(image);
                        Check(output.Release(output.Handle));
                    }
                }
                return true;
            }
            catch (Exception ex)
            {
                fallback = ex is COMException ? "DXGI 0x" + ex.HResult.ToString("X") : ex.GetType().Name;
                return false;
            }
        }

        public void Dispose()
        {
            foreach (Output output in displays)
                if (output.Handle != IntPtr.Zero) Marshal.Release(output.Handle);
            displays.Clear();
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
            buffer = IntPtr.Zero;
        }
    }
}
