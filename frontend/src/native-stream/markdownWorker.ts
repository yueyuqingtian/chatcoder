/** Markdown AST 2-Worker 最小负载池（L1-FE-006）：仅接管超长未缓存文档，保持有界队列与崩溃退避重启。 */
import { frames } from "../core-plugins/scheduler";
import { createLruCache, perfAllocator } from "../core-plugins/perfAllocator";
import type { MdAstNode } from "./markdown.worker";

type Complete = (tree: MdAstNode | null) => void;
type Slot = {
  worker: Worker;
  pending: Map<number, Complete>;
};

const POOL_SIZE = 2;
const MAX_PENDING = 32;
const MAX_RESTARTS = 3;
// plan-r0108-13：空闲 60 秒自动回收 Markdown AST Worker（保留 astCache），避免闲置 Isolate 长期占内存。
const IDLE_TERMINATE_MS = 60_000;
export const WORKER_MARKDOWN_MIN_CHARS = 3_000;

const astCache = createLruCache<MdAstNode>({
  maxEntries: 24,
  maxBytes: 256_000,
  sizeOf: (_tree, key) => key.length,
});
perfAllocator.registerCache("markdown-ast", astCache);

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
  try { slot.worker.terminate(); } catch { /* 忽略已退出线程 */ }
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
    const worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" });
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
      callback(data.tree && typeof data.tree.type === "string" ? data.tree as MdAstNode : null);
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

export function cachedWorkerAst(source: string): MdAstNode | undefined {
  return astCache.get(source);
}

export function parseMarkdownInWorker(source: string, done: Complete): () => void {
  const skip = () => {};
  const hit = astCache.get(source);
  if (hit) {
    done(hit);
    return skip;
  }
  if (disabled || typeof Worker === "undefined" || source.length > 240_000 || totalPending() >= MAX_PENDING) {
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
  slot.pending.set(id, (tree) => {
    if (tree && source.length <= 48_000) astCache.set(source, tree);
    done(tree);
  });
  const off = frames.enqueue(Symbol("md-ast"), 2, () => {
    if (!slot.pending.has(id)) return;
    if (!pool.includes(slot)) {
      slot.pending.delete(id);
      done(null);
      return;
    }
    try {
      slot.worker.postMessage({ id, source });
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

export function disposeMarkdownWorkers() {
  stop();
  astCache.clear();
  restarts = 0;
  disabled = false;
}

if (import.meta.hot) import.meta.hot.dispose(stop);
