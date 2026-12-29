/**
 * 全局动态多会话性能分配器与有界 LRU 回收器（L1-FE-007，对齐 00-ARCHITECTURE.md §3.3）。
 *
 * 将并发会话划分为 Tier 0（Active VSync）/ Tier 1（Visible 15–30Hz 合并）/
 * Tier 2（Background 零 DOM、纯数据归并、徽标 <= 2Hz），并在帧率跌破 80% 或出现 >16ms 长任务时
 * 自动分级降档，始终优先保护输入、拖拽与停止按钮响应。
 * 保持零运行时外部依赖，便于 Node 端通过 loadPureTS 直接验证。
 */
export type PerfTier = 0 | 1 | 2;
export type DegradeLevel = 0 | 1 | 2 | 3;
export type WorkerQuota = "high" | "normal" | "minimal";

export interface TierPolicy {
  tier: PerfTier;
  allowDomUpdate: boolean;
  allowHighlight: boolean;
  allowMarkdown: boolean;
  allowAnimations: boolean;
  domIntervalMs: number;
  badgeIntervalMs: number;
  workerQuota: WorkerQuota;
  degradeLevel: DegradeLevel;
}

export interface StreamPacket<TDelta = unknown, TBadge = unknown> {
  delta?: TDelta;
  badge?: TBadge;
}

export interface SessionHooks<TDelta = unknown, TBadge = unknown> {
  active?: boolean;
  visible?: boolean;
  /** 纯数据归并回调：所有层级（含 Tier 2 后台）立即执行，保证状态不丢失。 */
  onData?: (delta: TDelta, tier: PerfTier) => void;
  /** DOM 增量刷新回调：Tier 2 永不触发，切回 Active/Visible 后按缓冲瞬时恢复。 */
  onDomFlush?: (deltas: readonly TDelta[], policy: TierPolicy) => void;
  /** 徽标/摘要推送回调：Tier 2 严格限流 <= 2Hz（>= 500ms）。 */
  onBadgeFlush?: (badge: TBadge, policy: TierPolicy) => void;
  /** 会话卸载或显式驱逐时的缓存回收钩子。 */
  onEvict?: (sessionId: string) => void;
}

export interface FrameSample {
  fps?: number;
  frameMs?: number;
  longTaskMs?: number;
  targetHz?: 60 | 90 | 120 | 144;
}

export interface CacheStats {
  size: number;
  bytes: number;
  evictions: number;
}

export interface ManagedCache {
  trimTo(maxRatio: number): number;
  stats(): CacheStats;
}

export interface LruCacheOptions<V> {
  maxEntries: number;
  maxBytes?: number;
  sizeOf?: (value: V, key: string) => number;
  onEvict?: (key: string, value: V) => void;
}

export interface LruCache<V> extends ManagedCache {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
}

export interface PerfAllocatorOptions {
  now?: () => number;
  targetHz?: 60 | 90 | 120 | 144;
  /** Tier 1 正常合并节拍（自动钳位到 33–66ms，即 15–30Hz）。 */
  visibleIntervalMs?: number;
  /** Tier 2 徽标节拍（硬下限 500ms，即 <= 2Hz）。 */
  backgroundBadgeIntervalMs?: number;
  /** 失焦时是否把 Active 降为 Visible（默认 true）。 */
  demoteActiveOnBlur?: boolean;
  /** 单个会话未消费 delta 缓冲上限，避免后台长流式任务内存无界增长。 */
  maxPendingPerSession?: number;
  /** 连续多少个异常采样触发下一级降档（默认 2）。 */
  escalateAfterSamples?: number;
  /** 连续多少个健康采样允许回升一级（默认 5，滞回防抖）。 */
  recoverAfterSamples?: number;
}

export interface PerfSnapshot {
  targetHz: 60 | 90 | 120 | 144;
  windowFocused: boolean;
  degradeLevel: DegradeLevel;
  badStreak: number;
  goodStreak: number;
  lastFps: number;
  lastLongTaskMs: number;
  sessions: number;
  tierCounts: { 0: number; 1: number; 2: number };
  domFlushes: number;
  badgeFlushes: number;
  droppedPendingDeltas: number;
  cacheEvictions: number;
  disposed: boolean;
}

type SessionState = {
  id: string;
  active: boolean;
  visible: boolean;
  pending: unknown[];
  domDirty: boolean;
  badgeDirty: boolean;
  hasBadge: boolean;
  latestBadge: unknown;
  lastDomFlush: number;
  lastBadgeFlush: number;
  lastAccess: number;
  domUpdates: number;
  badgeUpdates: number;
  hooks: SessionHooks<unknown, unknown>;
  token: symbol;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 通用有界 LRU 缓存：用于会话消息块缓存、图片缩略图与语法高亮缓存。
 * 先从 Map 移除再触发 onEvict，防止回调重入导致状态错乱。
 */
export function createLruCache<V>(options: LruCacheOptions<V>): LruCache<V> {
  const maxEntries = Math.max(0, Math.floor(options.maxEntries));
  const maxBytes = options.maxBytes !== undefined ? Math.max(0, options.maxBytes) : Infinity;
  const sizeOf = options.sizeOf ?? (() => 1);
  const onEvict = options.onEvict;

  const entries = new Map<string, { value: V; bytes: number }>();
  let totalBytes = 0;
  let evictions = 0;

  function evictOldest(): boolean {
    const oldest = entries.entries().next();
    if (oldest.done) return false;
    const [key, entry] = oldest.value;
    entries.delete(key);
    totalBytes -= entry.bytes;
    evictions += 1;
    onEvict?.(key, entry.value);
    return true;
  }

  function enforce(entryCap: number, byteCap: number): number {
    let removed = 0;
    while (entries.size > entryCap || totalBytes > byteCap) {
      if (!evictOldest()) break;
      removed += 1;
    }
    return removed;
  }

  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(key, value) {
      if (maxEntries === 0) {
        onEvict?.(key, value);
        evictions += 1;
        return;
      }
      const existing = entries.get(key);
      if (existing) {
        entries.delete(key);
        totalBytes -= existing.bytes;
      }
      const bytes = Math.max(0, sizeOf(value, key));
      entries.set(key, { value, bytes });
      totalBytes += bytes;
      enforce(maxEntries, maxBytes);
    },
    has(key) {
      return entries.has(key);
    },
    delete(key) {
      const entry = entries.get(key);
      if (!entry) return false;
      entries.delete(key);
      totalBytes -= entry.bytes;
      onEvict?.(key, entry.value);
      return true;
    },
    clear() {
      const snapshot = [...entries.entries()];
      entries.clear();
      totalBytes = 0;
      for (const [key, entry] of snapshot) onEvict?.(key, entry.value);
    },
    trimTo(maxRatio) {
      const ratio = clamp(maxRatio, 0, 1);
      const entryCap = Math.floor(maxEntries * ratio);
      const byteCap = Number.isFinite(maxBytes) ? Math.floor(maxBytes * ratio) : Infinity;
      return enforce(entryCap, byteCap);
    },
    stats() {
      return { size: entries.size, bytes: totalBytes, evictions };
    },
  };
}

export function createPerfAllocator(options: PerfAllocatorOptions = {}) {
  const now = options.now ?? (() => performance.now());
  const visibleIntervalBase = clamp(options.visibleIntervalMs ?? 50, 33, 66);
  const badgeIntervalBase = Math.max(500, options.backgroundBadgeIntervalMs ?? 500);
  const demoteActiveOnBlur = options.demoteActiveOnBlur ?? true;
  const maxPendingPerSession = Math.max(1, options.maxPendingPerSession ?? 256);
  const escalateAfterSamples = Math.max(1, options.escalateAfterSamples ?? 2);
  const recoverAfterSamples = Math.max(1, options.recoverAfterSamples ?? 5);

  const sessions = new Map<string, SessionState>();
  const caches = new Map<string, ManagedCache>();
  const policyListeners = new Set<(level: DegradeLevel) => void>();

  let targetHz: 60 | 90 | 120 | 144 = options.targetHz ?? 60;
  let windowFocused = true;
  let degradeLevel: DegradeLevel = 0;
  let badStreak = 0;
  let goodStreak = 0;
  let lastFps: number = targetHz;
  let lastLongTaskMs = 0;
  let domFlushes = 0;
  let badgeFlushes = 0;
  let droppedPendingDeltas = 0;
  let cacheEvictions = 0;
  let disposed = false;

  function targetPeriodMs(): number {
    return 1000 / targetHz;
  }

  function computeTier(session: SessionState): PerfTier {
    if (session.active) return windowFocused || !demoteActiveOnBlur ? 0 : 1;
    if (session.visible) return 1;
    return 2;
  }

  function policyFor(tier: PerfTier): TierPolicy {
    const period = targetPeriodMs();
    if (tier === 0) {
      return {
        tier: 0,
        allowDomUpdate: true,
        allowHighlight: degradeLevel < 3,
        allowMarkdown: true,
        allowAnimations: true,
        // 乘 0.9 消除 VSync 微小抖动（如 8.1ms vs 8.33ms），确保 120Hz 稳健每帧至多一次。
        domIntervalMs: degradeLevel >= 2 ? Math.max(period, 16.67) : period * 0.9,
        badgeIntervalMs: Math.max(badgeIntervalBase, period * 0.9),
        workerQuota: "high",
        degradeLevel,
      };
    }
    if (tier === 1) {
      return {
        tier: 1,
        allowDomUpdate: true,
        allowHighlight: false,
        allowMarkdown: degradeLevel < 2,
        allowAnimations: degradeLevel < 2,
        domIntervalMs: degradeLevel >= 1 ? 66 : visibleIntervalBase,
        badgeIntervalMs: degradeLevel >= 1 ? Math.max(badgeIntervalBase, 1000) : badgeIntervalBase,
        workerQuota: "normal",
        degradeLevel,
      };
    }
    return {
      tier: 2,
      // 后台会话严格零 DOM 更新，只做纯数据归并和低频徽标推送。
      allowDomUpdate: false,
      allowHighlight: false,
      allowMarkdown: false,
      allowAnimations: false,
      domIntervalMs: Infinity,
      badgeIntervalMs: degradeLevel >= 1 ? Math.max(badgeIntervalBase, 1000) : badgeIntervalBase,
      workerQuota: "minimal",
      degradeLevel,
    };
  }

  function trimCaches(ratio: number): number {
    let total = 0;
    for (const cache of caches.values()) {
      total += cache.trimTo(ratio);
    }
    cacheEvictions += total;
    return total;
  }

  function emitDegradeLevel(escalated: boolean) {
    // 仅在背压升档时回收缓存，避免从 3 级恢复到 2 级时重复触发裁剪。
    if (escalated) {
      if (degradeLevel === 2) trimCaches(0.75);
      else if (degradeLevel === 3) trimCaches(0.5);
    }
    for (const listener of [...policyListeners]) {
      try {
        listener(degradeLevel);
      } catch {
        console.error("性能档位监听失败");
      }
    }
  }

  function registerSession<TDelta = unknown, TBadge = unknown>(
    id: string,
    hooks: SessionHooks<TDelta, TBadge> = {},
  ): () => void {
    if (disposed) return () => {};
    const token = Symbol(id);
    const existing = sessions.get(id);
    if (existing) {
      existing.active = hooks.active ?? existing.active;
      existing.visible = hooks.visible ?? (hooks.active ? true : existing.visible);
      existing.hooks = hooks as SessionHooks<unknown, unknown>;
      existing.token = token;
      existing.lastAccess = now();
    } else {
      const state: SessionState = {
        id,
        active: Boolean(hooks.active),
        visible: Boolean(hooks.visible ?? hooks.active),
        pending: [],
        domDirty: false,
        badgeDirty: false,
        hasBadge: false,
        latestBadge: undefined,
        lastDomFlush: -Infinity,
        lastBadgeFlush: -Infinity,
        lastAccess: now(),
        domUpdates: 0,
        badgeUpdates: 0,
        hooks: hooks as SessionHooks<unknown, unknown>,
        token,
      };
      sessions.set(id, state);
    }
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      // 同一会话重注册后，旧的注销闭包不得误删新注册项。
      if (sessions.get(id)?.token === token) evictSession(id);
    };
  }

  function evictSession(id: string): boolean {
    const state = sessions.get(id);
    if (!state) return false;
    sessions.delete(id);
    state.pending.length = 0;
    state.latestBadge = undefined;
    state.hooks.onEvict?.(id);
    return true;
  }

  function setSessionState(id: string, patch: { active?: boolean; visible?: boolean }) {
    const state = sessions.get(id);
    if (!state || disposed) return;
    const prevTier = computeTier(state);
    if (patch.active !== undefined) state.active = patch.active;
    if (patch.visible !== undefined) state.visible = patch.visible;
    state.lastAccess = now();
    const nextTier = computeTier(state);
    // 从后台切回前台时复位节流时间戳，使下一轮 tick（或显式 flush）能瞬时回放最新缓冲。
    if (prevTier === 2 && nextTier < 2 && state.domDirty) {
      state.lastDomFlush = -Infinity;
    }
  }

  function setActiveSession(id: string) {
    if (disposed) return;
    for (const [sid, state] of sessions) {
      if (sid === id) {
        setSessionState(sid, { active: true, visible: true });
      } else if (state.active) {
        setSessionState(sid, { active: false, visible: false });
      }
    }
  }

  function setWindowFocused(focused: boolean) {
    if (disposed) return;
    windowFocused = Boolean(focused);
  }

  function pushPacket<TDelta = unknown, TBadge = unknown>(
    id: string,
    packet: StreamPacket<TDelta, TBadge>,
  ) {
    const state = sessions.get(id);
    if (!state || disposed) return;
    const tier = computeTier(state);
    state.lastAccess = now();

    if ("delta" in packet && packet.delta !== undefined) {
      state.hooks.onData?.(packet.delta, tier);
      if (state.pending.length >= maxPendingPerSession) {
        state.pending.shift();
        droppedPendingDeltas += 1;
      }
      state.pending.push(packet.delta);
      state.domDirty = true;
    }

    if ("badge" in packet && packet.badge !== undefined) {
      state.latestBadge = packet.badge;
      state.hasBadge = true;
      state.badgeDirty = true;
    }
  }

  function flushSessionDom(state: SessionState, policy: TierPolicy, at: number) {
    if (!policy.allowDomUpdate || !state.domDirty) return;
    const deltas = state.pending.splice(0, state.pending.length);
    state.domDirty = false;
    state.lastDomFlush = at;
    state.domUpdates += 1;
    domFlushes += 1;
    state.hooks.onDomFlush?.(deltas, policy);
  }

  function flushSessionBadge(state: SessionState, policy: TierPolicy, at: number) {
    if (!state.badgeDirty || !state.hasBadge) return;
    state.badgeDirty = false;
    state.lastBadgeFlush = at;
    state.badgeUpdates += 1;
    badgeFlushes += 1;
    state.hooks.onBadgeFlush?.(state.latestBadge, policy);
  }

  /** 推进一轮合批投递：Tier 0 紧跟 VSync，Tier 1 15–30Hz，Tier 2 零 DOM 且徽标 <= 2Hz。 */
  function tick(at: number = now()) {
    if (disposed) return;
    for (const state of sessions.values()) {
      const tier = computeTier(state);
      const policy = policyFor(tier);
      if (policy.allowDomUpdate && state.domDirty && at - state.lastDomFlush >= policy.domIntervalMs) {
        flushSessionDom(state, policy, at);
      }
      if (state.badgeDirty && at - state.lastBadgeFlush >= policy.badgeIntervalMs) {
        flushSessionBadge(state, policy, at);
      }
    }
  }

  /** 供帧率采样或 PerformanceObserver(longtask) 驱动的自动背压状态机。 */
  function recordFrame(sample: FrameSample): DegradeLevel {
    if (disposed) return degradeLevel;
    if (sample.targetHz) targetHz = sample.targetHz;
    const effectiveFps = sample.fps !== undefined
      ? sample.fps
      : (sample.frameMs !== undefined && sample.frameMs > 0 ? 1000 / sample.frameMs : targetHz);
    const longTaskMs = sample.longTaskMs ?? sample.frameMs ?? 0;
    lastFps = effectiveFps;
    lastLongTaskMs = longTaskMs;

    const fpsDropped = effectiveFps < targetHz * 0.8;
    // 显式 longTaskMs 严格按 >16ms 判定；frameMs 需留出 60Hz 正常帧周期（16.67ms）余量，避免稳态误降档。
    const explicitLongTask = sample.longTaskMs !== undefined && sample.longTaskMs > 16;
    const frameStall = sample.frameMs !== undefined && sample.frameMs > Math.max(16, targetPeriodMs() * 1.25);
    const longTask = explicitLongTask || frameStall;
    if (fpsDropped || longTask) {
      badStreak += 1;
      goodStreak = 0;
      const targetLevel: DegradeLevel = badStreak >= escalateAfterSamples * 3
        ? 3
        : badStreak >= escalateAfterSamples * 2
          ? 2
          : badStreak >= escalateAfterSamples
            ? 1
            : degradeLevel;
      if (targetLevel > degradeLevel) {
        degradeLevel = targetLevel;
        emitDegradeLevel(true);
      }
    } else if (effectiveFps >= targetHz * 0.9 && !longTask) {
      badStreak = 0;
      goodStreak += 1;
      if (degradeLevel > 0 && goodStreak >= recoverAfterSamples) {
        goodStreak = 0;
        degradeLevel = (degradeLevel - 1) as DegradeLevel;
        emitDegradeLevel(false);
      }
    }
    return degradeLevel;
  }

  function registerCache(name: string, cache: ManagedCache): () => void {
    if (disposed) return () => {};
    caches.set(name, cache);
    return () => {
      if (caches.get(name) === cache) caches.delete(name);
    };
  }

  function observeLongTasks(): () => void {
    const ObserverCtor = (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver;
    if (disposed || typeof ObserverCtor !== "function") return () => {};
    try {
      const observer = new ObserverCtor(list => {
        for (const entry of list.getEntries()) {
          if (entry.duration > 16) recordFrame({ longTaskMs: entry.duration });
        }
      });
      observer.observe({ entryTypes: ["longtask"] });
      return () => observer.disconnect();
    } catch {
      return () => {};
    }
  }

  function tierOf(id: string): PerfTier | undefined {
    const state = sessions.get(id);
    return state ? computeTier(state) : undefined;
  }

  function sessionPolicy(id: string): TierPolicy | undefined {
    const tier = tierOf(id);
    return tier === undefined ? undefined : policyFor(tier);
  }

  function sessionCounters(id: string) {
    const state = sessions.get(id);
    if (!state) return undefined;
    return {
      tier: computeTier(state),
      pending: state.pending.length,
      domUpdates: state.domUpdates,
      badgeUpdates: state.badgeUpdates,
    };
  }

  function subscribePolicy(listener: (level: DegradeLevel) => void): () => void {
    if (disposed) return () => {};
    policyListeners.add(listener);
    return () => {
      policyListeners.delete(listener);
    };
  }

  function snapshot(): PerfSnapshot {
    const tierCounts = { 0: 0, 1: 0, 2: 0 };
    for (const state of sessions.values()) tierCounts[computeTier(state)] += 1;
    return {
      targetHz,
      windowFocused,
      degradeLevel,
      badStreak,
      goodStreak,
      lastFps,
      lastLongTaskMs,
      sessions: sessions.size,
      tierCounts,
      domFlushes,
      badgeFlushes,
      droppedPendingDeltas,
      cacheEvictions,
      disposed,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const id of [...sessions.keys()]) evictSession(id);
    caches.clear();
    policyListeners.clear();
  }

  return {
    registerSession,
    evictSession,
    setSessionState,
    setActiveSession,
    setWindowFocused,
    pushPacket,
    tick,
    recordFrame,
    registerCache,
    trimCaches,
    observeLongTasks,
    tierOf,
    policyFor,
    sessionPolicy,
    sessionCounters,
    subscribePolicy,
    snapshot,
    dispose,
  };
}

export const perfAllocator = createPerfAllocator();
