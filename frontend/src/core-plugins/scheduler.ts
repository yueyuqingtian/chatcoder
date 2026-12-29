/**
 * 全局自适应渲染调度器（L1-FE-004，对齐 00-ARCHITECTURE.md §3.2）。
 *
 * 保留 frameBudget / frames 既有导出与契约，避免破坏现有调用方与测试；
 * 仅合并显示通知，P0（按键、点击、发送/停止、拖拽 transform）即时直通不入队。
 */
export type Work = () => void;
export type FrameSchedule = (work: FrameRequestCallback) => number;
export type FrameCancel = (id: number) => void;
export type TaskPriority = 0 | 1 | 2 | 3;
export type QueuedPriority = 1 | 2 | 3;
export type TargetRefreshHz = 60 | 90 | 120 | 144;

export interface IdleDeadlineLike {
  readonly didTimeout: boolean;
  timeRemaining(): number;
}

export interface FrameBudgetOptions {
  /** 初始帧周期估算（默认 60Hz = 16.67ms），随后由 EMA 自动收敛到真实刷新率。 */
  initialPeriodMs?: number;
  /** EMA 平滑系数，避免单帧偶发抖动导致预算剧烈跳变。 */
  emaAlpha?: number;
  /** 留给 Blink Style/Layout/Paint/Composite 的保底时间（默认 4.833ms，120Hz 下 JS 预算精确收敛到 <= 3.5ms）。 */
  paintReserveMs?: number;
  /** 单帧 JS 预算下限（防止过低导致永远无法推进队列）。 */
  minBudgetMs?: number;
  /** 单帧 JS 预算上限（60Hz 下保持 6ms，避免挤占合成线程）。 */
  maxBudgetMs?: number;
  /** 队容上限（默认 96，兼容既有契约；满载时 P0/P1 直通执行，P2/P3 丢弃）。 */
  maxQueueSize?: number;
  /** 非 P1 任务允许的最长等待时间（ms），超过后触发饥饿保护强制放行。 */
  starveMs?: number;
  /** 单帧内饥饿保护最多放行的非 P1 任务数，防止标签页恢复瞬间长卡顿。 */
  maxStarvedPerFrame?: number;
  /** 连续超预算多少帧后进入自动降级。 */
  degradeAfterFrames?: number;
  /** 连续达标多少帧后退出自动降级（滞回防抖）。 */
  recoverAfterFrames?: number;
  /** 交互冻结解除后延迟几帧再逐步回补 P2/P3（默认 1 帧，消除松手瞬时抖动）。 */
  unfreezeSettleFrames?: number;
  /** 可选空闲调度器；仅在显式启用时用于 P3，默认仍留在 rAF 尾部以保证确定性时序与饥饿保护。 */
  useIdleCallback?: boolean;
  scheduleIdle?: (cb: (deadline: IdleDeadlineLike) => void) => number;
  cancelIdle?: (id: number) => void;
}

export interface SchedulerStats {
  pending: number;
  pendingByPriority: { 1: number; 2: number; 3: number };
  period: number;
  refreshHz: number;
  targetHz: TargetRefreshHz;
  budget: number;
  lastCost: number;
  paused: boolean;
  degraded: boolean;
  overBudgetStreak: number;
  underBudgetStreak: number;
  executed: number;
  p0Count: number;
  starvedFlushes: number;
  droppedOnCap: number;
  disposed: boolean;
}

type Job = {
  id: symbol;
  run: Work;
  priority: QueuedPriority;
  created: number;
  seq: number;
};

const STANDARD_HZ: readonly TargetRefreshHz[] = [60, 90, 120, 144];
const DEFAULT_SCHEDULE: FrameSchedule = fn => requestAnimationFrame(fn);
const DEFAULT_CANCEL: FrameCancel = id => cancelAnimationFrame(id);
const DEFAULT_NOW = () => performance.now();

function snapTargetHz(periodMs: number): TargetRefreshHz {
  const hz = 1000 / Math.max(1, periodMs);
  let best: TargetRefreshHz = 60;
  let bestDist = Infinity;
  for (const candidate of STANDARD_HZ) {
    const dist = Math.abs(hz - candidate);
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

function clampAlpha(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0.15;
  return Math.min(0.5, Math.max(0.05, value));
}

export function frameBudget(
  schedule: FrameSchedule = DEFAULT_SCHEDULE,
  cancel: FrameCancel = DEFAULT_CANCEL,
  now: () => number = DEFAULT_NOW,
  options: FrameBudgetOptions = {},
) {
  const emaAlpha = clampAlpha(options.emaAlpha);
  const paintReserveMs = options.paintReserveMs ?? 4.833;
  const minBudgetMs = Math.max(0.5, options.minBudgetMs ?? 1);
  const maxBudgetMs = Math.max(minBudgetMs, options.maxBudgetMs ?? 6);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 96);
  const starveMs = Math.max(1, options.starveMs ?? 1000);
  const maxStarvedPerFrame = Math.max(1, options.maxStarvedPerFrame ?? 4);
  const degradeAfterFrames = Math.max(1, options.degradeAfterFrames ?? 3);
  const recoverAfterFrames = Math.max(1, options.recoverAfterFrames ?? 5);
  const unfreezeSettleFrames = Math.max(0, options.unfreezeSettleFrames ?? 1);
  const useIdleCallback = Boolean(options.useIdleCallback);
  const scheduleIdle = options.scheduleIdle ?? (
    typeof requestIdleCallback === "function"
      ? (cb: (deadline: IdleDeadlineLike) => void) => requestIdleCallback(cb)
      : undefined
  );
  const cancelIdle = options.cancelIdle ?? (
    typeof cancelIdleCallback === "function"
      ? (id: number) => cancelIdleCallback(id)
      : undefined
  );

  const queue = new Map<symbol, Job>();
  let frame: number | undefined;
  let idleHandle: number | undefined;
  let previous = 0;
  let period = Math.max(4, options.initialPeriodMs ?? 1000 / 60);
  let lastCost = 0;
  let paused = false;
  let degraded = false;
  let disposed = false;
  let settleFrames = 0;
  let overBudgetStreak = 0;
  let underBudgetStreak = 0;
  let seqCounter = 0;
  let executed = 0;
  let p0Count = 0;
  let starvedFlushes = 0;
  let droppedOnCap = 0;

  function computeBudget(): number {
    // 同时受比例（0.45 * T）与渲染保留时间（T - paintReserve）约束；
    // 当识别进入 120Hz/144Hz 区间时硬性封顶 3.5ms，防止 EMA 残留微小误差突破红线。
    const raw = Math.min(period * 0.45, period - paintReserveMs);
    const ceiling = period <= 8.6 ? Math.min(maxBudgetMs, 3.5) : maxBudgetMs;
    const damped = raw - lastCost * 0.15;
    const scaled = degraded ? damped * 0.65 : damped;
    return Math.min(ceiling, Math.max(minBudgetMs, scaled));
  }

  function clearIdle() {
    if (idleHandle !== undefined) {
      cancelIdle?.(idleHandle);
      idleHandle = undefined;
    }
  }

  function hasPriority(priority: QueuedPriority): boolean {
    for (const job of queue.values()) {
      if (job.priority === priority) return true;
    }
    return false;
  }

  function request() {
    if (disposed || !queue.size) return;
    if (frame === undefined) frame = schedule(flush);
    if (useIdleCallback && scheduleIdle && idleHandle === undefined && !paused && !degraded && hasPriority(3)) {
      idleHandle = scheduleIdle(flushIdle);
    }
  }

  function countPendingByPriority(): { 1: number; 2: number; 3: number } {
    const counts = { 1: 0, 2: 0, 3: 0 };
    for (const job of queue.values()) {
      counts[job.priority] += 1;
    }
    return counts;
  }

  function executeSafe(job: Job) {
    executed += 1;
    try {
      job.run();
    } catch {
      console.error("视图调度任务失败");
    }
  }

  function flushIdle(deadline: IdleDeadlineLike) {
    idleHandle = undefined;
    if (disposed || paused || degraded) return;
    const batch = [...queue.values()]
      .filter(job => job.priority === 3)
      .sort((a, b) => a.created - b.created || a.seq - b.seq);
    for (const job of batch) {
      if (queue.get(job.id) !== job) continue;
      if (deadline.timeRemaining() <= 1 && !deadline.didTimeout) break;
      queue.delete(job.id);
      executeSafe(job);
    }
    if (!queue.size && frame !== undefined) {
      cancel(frame);
      frame = undefined;
    }
  }

  function flush(at: number) {
    frame = undefined;
    if (disposed) return;

    const gap = at - previous;
    // 只接纳合理 VSync 间隔（覆盖 40Hz–250Hz），过滤标签页休眠唤醒造成的超大跳变。
    if (previous && gap >= 4 && gap <= 25) {
      period = (1 - emaAlpha) * period + emaAlpha * gap;
    }
    previous = at;

    const start = now();
    const budget = computeBudget();
    const settling = !paused && settleFrames > 0;
    if (settling) settleFrames -= 1;

    const batch = [...queue.values()].sort(
      (a, b) => a.priority - b.priority || a.created - b.created || a.seq - b.seq,
    );

    let starvedRan = 0;
    for (const job of batch) {
      // 同一 symbol 可能在先前任务执行期间被覆盖或取消，必须比对对象引用。
      if (queue.get(job.id) !== job) continue;

      const age = start - job.created;
      const starved = job.priority !== 1 && age >= starveMs;
      const elapsed = now() - start;

      if (job.priority !== 1) {
        if (starved) {
          if (starvedRan >= maxStarvedPerFrame && elapsed >= budget) continue;
        } else if (paused || settling || degraded || elapsed >= budget) {
          continue;
        }
      }

      queue.delete(job.id);
      if (starved) {
        starvedRan += 1;
        starvedFlushes += 1;
      }
      executeSafe(job);

      // 非 P1 任务执行完毕后若已触及预算，立即把主线程让回布局与合成阶段。
      if (job.priority !== 1 && !starved && now() - start >= budget) break;
    }

    lastCost = now() - start;
    if (lastCost > budget) {
      overBudgetStreak += 1;
      underBudgetStreak = 0;
      if (overBudgetStreak >= degradeAfterFrames) degraded = true;
    } else {
      overBudgetStreak = 0;
      underBudgetStreak += 1;
      if (degraded && underBudgetStreak >= recoverAfterFrames) degraded = false;
    }

    if (degraded) clearIdle();
    request();
  }

  /** P0 即时直通入口：不进入调度队列，直接同步执行并计入指标。 */
  function immediate(run: Work): boolean {
    if (disposed) return false;
    const start = now();
    p0Count += 1;
    executed += 1;
    try {
      run();
    } finally {
      lastCost = Math.max(0, now() - start);
    }
    return true;
  }

  function enqueue(id: symbol, priority: TaskPriority, run: Work): (() => void) | null {
    if (disposed) return null;

    // P0 直通执行，同时清除同 id 下残留的旧低优先级任务，避免旧结果反盖新状态。
    if (priority === 0) {
      queue.delete(id);
      if (!queue.size && frame !== undefined) {
        cancel(frame);
        frame = undefined;
      }
      immediate(run);
      return () => {};
    }

    const before = queue.get(id);
    if (!before && queue.size >= maxQueueSize) {
      if (priority === 1) {
        run();
      } else {
        droppedOnCap += 1;
      }
      return null;
    }

    const job: Job = {
      id,
      priority,
      run,
      created: before?.created ?? now(),
      seq: ++seqCounter,
    };
    queue.set(id, job);
    request();

    return () => {
      if (queue.get(id) === job) queue.delete(id);
      if (!queue.size && frame !== undefined) {
        cancel(frame);
        frame = undefined;
      }
      if (!queue.size) clearIdle();
    };
  }

  function interact(value: boolean) {
    if (disposed) return;
    const next = Boolean(value);
    if (next === paused) return;
    paused = next;
    if (paused) {
      clearIdle();
      return;
    }
    // 结束冻结时预留 1 帧稳定布局（可配置），再按预算渐进回补 P2/P3。
    settleFrames = unfreezeSettleFrames;
    request();
  }

  function pressure(): boolean {
    return paused || degraded || queue.size > 12 || lastCost > period * 0.4;
  }

  function stats(): SchedulerStats {
    return {
      pending: queue.size,
      pendingByPriority: countPendingByPriority(),
      period,
      refreshHz: Math.round(1000 / Math.max(1, period)),
      targetHz: snapTargetHz(period),
      budget: computeBudget(),
      lastCost,
      paused,
      degraded,
      overBudgetStreak,
      underBudgetStreak,
      executed,
      p0Count,
      starvedFlushes,
      droppedOnCap,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame !== undefined) {
      cancel(frame);
      frame = undefined;
    }
    clearIdle();
    queue.clear();
    paused = false;
    degraded = false;
    settleFrames = 0;
  }

  return {
    enqueue,
    immediate,
    interact,
    pressure,
    stats,
    dispose,
  };
}

export const frames = frameBudget();
