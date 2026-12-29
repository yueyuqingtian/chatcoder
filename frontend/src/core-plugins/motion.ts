/**
 * 全局交互运动冻结与布局读写批处理控制器（L1-FE-004，对齐 00-ARCHITECTURE.md §3.2）。
 *
 * 使用多源租约计数（窗口几何运动 / 指针拖拽 / 快速滚动）避免并发手势互相提前解除冻结；
 * 保持零运行时外部依赖，便于 Node 端通过 loadPureTS 直接验证与按需注入调度器。
 */
export interface WindowMotionPayload {
  active?: boolean;
}

export interface WindowMotionSource {
  onWindowMotion?: (cb: (payload: WindowMotionPayload) => void) => () => void;
}

export type MotionListener = (active: boolean, sources: readonly string[]) => void;

export interface MotionControllerOptions {
  /** 当整体冻结态切换（0->1 或 1->0）时回调，通常绑定 scheduler.interact。 */
  onInteract?: (active: boolean) => void;
  /** 可选根节点；写入 data-interaction-motion 便于 CSS 降低非关键动效。 */
  rootElement?: { dataset: Record<string, string | undefined> } | null;
  /** 定时器注入，默认使用全局 setTimeout/clearTimeout。 */
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  requestFrame?: (fn: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
}

export interface PointerDragEventLike {
  clientX: number;
  clientY: number;
  pointerId?: number;
  preventDefault?: () => void;
}

export interface PointerDragDelta {
  startX: number;
  startY: number;
  x: number;
  y: number;
  dx: number;
  dy: number;
}

export interface PointerDragCallbacks {
  onStart?: (event: PointerDragEventLike) => void;
  /** 在合并后的单次 rAF 回调内执行，调用方应只写 GPU transform 避免布局重测。 */
  onFrame?: (delta: PointerDragDelta) => void;
  onEnd?: (delta: PointerDragDelta, committed: boolean) => void;
  tag?: string;
}

type EventTargetLike = {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void;
};

function defaultHost(): WindowMotionSource | undefined {
  const win = (globalThis as { window?: { chatcoderAPI?: WindowMotionSource } }).window;
  return win?.chatcoderAPI;
}

export function createMotionController(options: MotionControllerOptions = {}) {
  const listeners = new Set<MotionListener>();
  const cleanups = new Set<() => void>();
  const leases = new Map<symbol, string>();
  const sourceCounts = new Map<string, number>();

  let interactHandler = options.onInteract;
  const rootElement = options.rootElement ?? null;
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? (id => clearTimeout(id));
  const requestFrame = options.requestFrame ?? (fn => requestAnimationFrame(fn));
  const cancelFrame = options.cancelFrame ?? (id => cancelAnimationFrame(id));

  let active = false;
  let disposed = false;
  let scrollTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollLease: (() => void) | undefined;
  let windowLease: (() => void) | undefined;

  function activeSources(): string[] {
    return [...sourceCounts.keys()];
  }

  function syncState() {
    const next = leases.size > 0;
    if (next === active) return;
    active = next;
    if (rootElement) {
      if (active) rootElement.dataset.interactionMotion = "true";
      else delete rootElement.dataset.interactionMotion;
    }
    interactHandler?.(active);
    const snapshot = activeSources();
    for (const listener of [...listeners]) {
      try {
        listener(active, snapshot);
      } catch {
        console.error("运动状态监听失败");
      }
    }
  }

  /** 申请一项命名运动租约，返回幂等释放函数；同一来源可安全并发叠加。 */
  function begin(source = "drag"): () => void {
    if (disposed) return () => {};
    const token = Symbol(source);
    leases.set(token, source);
    sourceCounts.set(source, (sourceCounts.get(source) ?? 0) + 1);
    syncState();

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const recorded = leases.get(token);
      if (recorded === undefined) return;
      leases.delete(token);
      const count = (sourceCounts.get(recorded) ?? 1) - 1;
      if (count <= 0) sourceCounts.delete(recorded);
      else sourceCounts.set(recorded, count);
      syncState();
    };
  }

  function beginDrag(tag?: string): () => void {
    return begin(tag ? `drag:${tag}` : "drag");
  }

  /** 快速滚动期脉冲式冻结，静默 settleMs 后自动释放，重复触发只顺延不叠租约。 */
  function pulseScroll(settleMs = 120) {
    if (disposed) return;
    if (!scrollLease) scrollLease = begin("scroll");
    if (scrollTimer !== undefined) clearTimer(scrollTimer);
    scrollTimer = setTimer(() => {
      scrollTimer = undefined;
      const release = scrollLease;
      scrollLease = undefined;
      release?.();
    }, Math.max(16, settleMs));
  }

  function attachScroll(target: EventTargetLike, settleMs = 120): () => void {
    if (disposed) return () => {};
    const onScroll = () => pulseScroll(settleMs);
    target.addEventListener("scroll", onScroll, { passive: true });
    const detach = () => {
      target.removeEventListener("scroll", onScroll);
      cleanups.delete(detach);
    };
    cleanups.add(detach);
    return detach;
  }

  /** 对接 Electron preload 的 window.chatcoderAPI.onWindowMotion，支持缺省安全降级与幂等卸载。 */
  function attachWindowMotion(host: WindowMotionSource | undefined = defaultHost()): () => void {
    if (disposed || typeof host?.onWindowMotion !== "function") return () => {};
    const off = host.onWindowMotion(payload => {
      if (disposed) return;
      if (payload?.active) {
        if (!windowLease) windowLease = begin("window");
      } else if (windowLease) {
        const release = windowLease;
        windowLease = undefined;
        release();
      }
    });
    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      cleanups.delete(detach);
      try {
        off?.();
      } finally {
        if (windowLease) {
          const release = windowLease;
          windowLease = undefined;
          release();
        }
      }
    };
    cleanups.add(detach);
    return detach;
  }

  /** 绑定指针拖拽手柄：move 仅记录坐标并按单次 rAF 合并提交，杜绝连续布局重测。 */
  function attachPointerDrag(
    handle: EventTargetLike,
    callbacks: PointerDragCallbacks,
    eventWindow: EventTargetLike | undefined = (globalThis as { window?: EventTargetLike }).window,
  ): () => void {
    if (disposed || !eventWindow) return () => {};

    let releaseDrag: (() => void) | undefined;
    let raf = 0;
    let startX = 0;
    let startY = 0;
    let curX = 0;
    let curY = 0;
    let activePointerId: number | undefined;

    function delta(): PointerDragDelta {
      return {
        startX,
        startY,
        x: curX,
        y: curY,
        dx: curX - startX,
        dy: curY - startY,
      };
    }

    function commitFrame() {
      raf = 0;
      callbacks.onFrame?.(delta());
    }

    function stopTracking(committed: boolean) {
      if (!releaseDrag) return;
      if (raf) {
        cancelFrame(raf);
        raf = 0;
      }
      eventWindow?.removeEventListener("pointermove", onMove as EventListener);
      eventWindow?.removeEventListener("pointerup", onUp as EventListener);
      eventWindow?.removeEventListener("pointercancel", onCancel as EventListener);
      eventWindow?.removeEventListener("blur", onCancel as EventListener);
      const release = releaseDrag;
      releaseDrag = undefined;
      activePointerId = undefined;
      try {
        callbacks.onEnd?.(delta(), committed);
      } finally {
        release();
      }
    }

    function onMove(ev: Event) {
      const pe = ev as unknown as PointerDragEventLike;
      if (activePointerId !== undefined && pe.pointerId !== undefined && pe.pointerId !== activePointerId) {
        return;
      }
      curX = pe.clientX;
      curY = pe.clientY;
      if (!raf) raf = requestFrame(commitFrame);
    }

    function onUp(ev: Event) {
      const pe = ev as unknown as PointerDragEventLike;
      if (activePointerId !== undefined && pe.pointerId !== undefined && pe.pointerId !== activePointerId) {
        return;
      }
      curX = pe.clientX;
      curY = pe.clientY;
      stopTracking(true);
    }

    function onCancel() {
      stopTracking(false);
    }

    function onDown(ev: Event) {
      if (disposed || releaseDrag) return;
      const pe = ev as unknown as PointerDragEventLike;
      pe.preventDefault?.();
      startX = curX = pe.clientX;
      startY = curY = pe.clientY;
      activePointerId = pe.pointerId;
      releaseDrag = beginDrag(callbacks.tag);
      callbacks.onStart?.(pe);
      eventWindow?.addEventListener("pointermove", onMove as EventListener);
      eventWindow?.addEventListener("pointerup", onUp as EventListener);
      eventWindow?.addEventListener("pointercancel", onCancel as EventListener);
      eventWindow?.addEventListener("blur", onCancel as EventListener);
    }

    handle.addEventListener("pointerdown", onDown as EventListener);
    const detach = () => {
      handle.removeEventListener("pointerdown", onDown as EventListener);
      stopTracking(false);
      cleanups.delete(detach);
    };
    cleanups.add(detach);
    return detach;
  }

  function subscribe(listener: MotionListener): () => void {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function setInteractHandler(handler: ((value: boolean) => void) | undefined) {
    interactHandler = handler;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (scrollTimer !== undefined) {
      clearTimer(scrollTimer);
      scrollTimer = undefined;
    }
    scrollLease = undefined;
    for (const cleanup of [...cleanups]) cleanup();
    cleanups.clear();
    windowLease = undefined;
    leases.clear();
    sourceCounts.clear();
    syncState();
    listeners.clear();
  }

  return {
    begin,
    beginDrag,
    pulseScroll,
    attachScroll,
    attachWindowMotion,
    attachPointerDrag,
    setInteractHandler,
    subscribe,
    isActive: () => active,
    sources: activeSources,
    dispose,
  };
}

export interface ResizeObserverEntryLike {
  readonly target: unknown;
  readonly contentRect?: { width: number; height: number };
  readonly borderBoxSize?: ReadonlyArray<{ inlineSize: number; blockSize: number }>;
}

export interface ResizeObserverLike {
  observe(target: unknown): void;
  unobserve(target: unknown): void;
  disconnect(): void;
}

export interface LayoutBatcherOptions {
  requestFrame?: (fn: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
  /** 返回 true 时暂存非紧急读写，待解冻后调用 flushPending 回补。 */
  isFrozen?: () => boolean;
  /** 允许在 Node 测试中注入假 ResizeObserver。 */
  ResizeObserverCtor?: new (cb: (entries: ResizeObserverEntryLike[]) => void) => ResizeObserverLike;
}

export interface LayoutBatchStats {
  pendingReads: number;
  pendingWrites: number;
  flushes: number;
  deferredWhileFrozen: number;
  disposed: boolean;
}

/**
 * 读写分离的布局批处理器：
 * 同一帧先执行全部 read，再执行全部 write；write 内新增的读写一律推迟到下一帧，
 * 从结构上杜绝强制同步重排（Layout Thrash）与 ResizeObserver 回环。
 */
export function createLayoutBatcher(options: LayoutBatcherOptions = {}) {
  const requestFrame = options.requestFrame ?? (fn => requestAnimationFrame(fn));
  const cancelFrame = options.cancelFrame ?? (id => cancelAnimationFrame(id));
  const isFrozen = options.isFrozen ?? (() => false);
  const ResizeObserverCtor = options.ResizeObserverCtor ?? (
    (globalThis as { ResizeObserver?: LayoutBatcherOptions["ResizeObserverCtor"] }).ResizeObserver
  );

  const reads = new Map<symbol, () => void>();
  const writes = new Map<symbol, () => void>();
  const observers = new Set<ResizeObserverLike>();

  let raf = 0;
  let flushes = 0;
  let deferredWhileFrozen = 0;
  let flushing = false;
  let disposed = false;

  function schedule() {
    if (disposed || raf || (!reads.size && !writes.size)) return;
    if (isFrozen()) {
      deferredWhileFrozen += 1;
      return;
    }
    raf = requestFrame(() => {
      flush();
    });
  }

  function read(key: symbol, job: () => void): () => void {
    if (disposed) return () => {};
    reads.set(key, job);
    if (!flushing) schedule();
    return () => {
      if (reads.get(key) === job) reads.delete(key);
    };
  }

  function write(key: symbol, job: () => void): () => void {
    if (disposed) return () => {};
    writes.set(key, job);
    if (!flushing) schedule();
    return () => {
      if (writes.get(key) === job) writes.delete(key);
    };
  }

  /** 执行一轮严格先读后写的提交；允许在测试或解冻回补时显式调用。 */
  function flush() {
    raf = 0;
    if (disposed) return;
    if (isFrozen()) {
      deferredWhileFrozen += 1;
      return;
    }
    if (!reads.size && !writes.size) return;

    flushing = true;
    const readJobs = [...reads.values()];
    reads.clear();
    const writeJobs = [...writes.values()];
    writes.clear();
    try {
      for (const job of readJobs) {
        try {
          job();
        } catch {
          console.error("布局读取任务失败");
        }
      }
      for (const job of writeJobs) {
        try {
          job();
        } catch {
          console.error("布局写入任务失败");
        }
      }
    } finally {
      flushing = false;
      flushes += 1;
    }

    // 读写阶段内产生的二次调度统一推迟到下一帧，避免 ResizeObserver 递归死循环。
    if (reads.size || writes.size) schedule();
  }

  function flushPending() {
    if (disposed || isFrozen()) return;
    schedule();
  }

  /** 观察元素尺寸变化：回调只采样快照并入队读阶段，禁止在 ResizeObserver 回调内直接改尺寸。 */
  function observeResize(
    target: unknown,
    onMeasure: (entry: ResizeObserverEntryLike) => void,
    key: symbol = Symbol("resize"),
  ): () => void {
    if (disposed || !ResizeObserverCtor) return () => {};
    let latest: ResizeObserverEntryLike | undefined;
    const observer = new ResizeObserverCtor(entries => {
      if (!entries.length) return;
      latest = entries[entries.length - 1];
      read(key, () => {
        const snapshot = latest;
        latest = undefined;
        if (snapshot) onMeasure(snapshot);
      });
    });
    observers.add(observer);
    observer.observe(target);
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      reads.delete(key);
      observer.unobserve(target);
      observer.disconnect();
      observers.delete(observer);
    };
  }

  function stats(): LayoutBatchStats {
    return {
      pendingReads: reads.size,
      pendingWrites: writes.size,
      flushes,
      deferredWhileFrozen,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (raf) {
      cancelFrame(raf);
      raf = 0;
    }
    reads.clear();
    writes.clear();
    for (const observer of observers) observer.disconnect();
    observers.clear();
  }

  return {
    read,
    write,
    flush,
    flushPending,
    observeResize,
    stats,
    dispose,
  };
}

export const motion = createMotionController();
