import { frames } from "../core-plugins/scheduler";

type Complete = (lines: string[] | null) => void;
type Slot = {
  worker: Worker;
  pending: Map<number, Complete>;
};

const POOL_SIZE = 2;
const MAX_PENDING = 64;
const MAX_RESTARTS = 3;
// plan-r0108-13：空闲 60 秒自动回收代码高亮 Worker，释放常驻 V8 Isolate 内存；下次调用自动按需重建。
const IDLE_TERMINATE_MS = 60_000;

const pool: Slot[] = [];
let serial = 0;
let restarts = 0;
let disabled = false;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function clearIdleTimer() {
  if (idleTimer !== undefined) { clearTimeout(idleTimer); idleTimer = undefined; }
}

function scheduleIdleTerminate() {
  clearIdleTimer();
  if (!pool.length || totalPending() > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (totalPending() === 0) stop();
  }, IDLE_TERMINATE_MS);
}

function flushSlot(slot: Slot) {
  const callbacks = [...slot.pending.values()];
  slot.pending.clear();
  try { slot.worker.terminate(); } catch { /* 忽略已退出的线程 */ }
  for (const cb of callbacks) cb(null);
}

function stop() {
  clearIdleTimer();
  for (const slot of pool.splice(0)) flushSlot(slot);
}

function totalPending() {
  let count = 0;
  for (const slot of pool) count += slot.pending.size;
  return count;
}

function spawnSlot(): Slot | null {
  try {
    // 复用现成的无框架高亮 Worker；返回值仍由 liveFence 白名单拆为文字和类名。
    const worker = new Worker(new URL("../../../client/src/components/ui/highlight.worker.ts", import.meta.url), { type: "module" });
    const slot: Slot = { worker, pending: new Map() };
    const handleFault = () => {
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
      flushSlot(slot);
      restarts++;
      if (restarts >= MAX_RESTARTS) disabled = true;
    };
    worker.onmessage = ({ data }) => {
      const callback = slot.pending.get(data?.id);
      if (!callback) return;
      slot.pending.delete(data.id);
      if (totalPending() === 0) scheduleIdleTerminate();
      callback(Array.isArray(data.lines) ? data.lines : null);
    };
    worker.onerror = (e) => {
      e.preventDefault();
      handleFault();
    };
    worker.onmessageerror = handleFault;
    pool.push(slot);
    return slot;
  } catch {
    restarts++;
    if (restarts >= MAX_RESTARTS) disabled = true;
    return null;
  }
}

function acquireSlot(): Slot | null {
  if (pool.length < POOL_SIZE) {
    const idle = pool.find((s) => s.pending.size === 0);
    if (idle) return idle;
    const created = spawnSlot();
    if (created) return created;
  }
  let chosen: Slot | null = null;
  for (const slot of pool) {
    if (!chosen || slot.pending.size < chosen.pending.size) chosen = slot;
  }
  return chosen;
}

export function highlight(source: string, language: string, done: Complete) {
  const skip = () => {};
  if (disabled || !language || source.length > 96_000 || totalPending() >= MAX_PENDING) {
    done(null);
    return skip;
  }
  const slot = acquireSlot();
  if (!slot) {
    done(null);
    return skip;
  }
  clearIdleTimer();
  const id = ++serial;
  slot.pending.set(id, done);
  const off = frames.enqueue(Symbol("highlight"), 2, () => {
    if (!slot.pending.has(id)) return;
    if (!pool.includes(slot)) {
      slot.pending.delete(id);
      done(null);
      return;
    }
    try {
      slot.worker.postMessage({ id, source, language });
    } catch {
      const idx = pool.indexOf(slot);
      if (idx >= 0) pool.splice(idx, 1);
      flushSlot(slot);
      restarts++;
      if (restarts >= MAX_RESTARTS) disabled = true;
    }
  });
  if (!off) {
    slot.pending.delete(id);
    done(null);
    return skip;
  }
  return () => {
    off();
    slot.pending.delete(id);
    if (totalPending() === 0) scheduleIdleTerminate();
  };
}

export function disposeHighlights() {
  stop();
  restarts = 0;
  disabled = false;
}

if (import.meta.hot) import.meta.hot.dispose(stop);
