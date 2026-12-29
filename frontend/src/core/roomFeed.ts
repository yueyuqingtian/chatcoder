/** 协作推送是整轮快照而不是增量文本。只有后续完整快照可替代本帧中同一轮的旧值。 */
type Snapshot = {
  id: number; running: boolean; rev?: number; plan?:unknown;
  stopping?: boolean; pending?: unknown; pending_list?: readonly unknown[];
};

function newer(current: Snapshot | undefined, next: Snapshot) {
  if (!current) return true;
  if(current===next)return false;
  const oldPlan=current.plan as {v2?:boolean;rev?:number;state?:string}|undefined;
  const plan=next.plan as typeof oldPlan;
  if(oldPlan?.v2&&plan?.v2){
    if((plan.rev??0)!==(oldPlan.rev??0))return (plan.rev??0)>(oldPlan.rev??0);
    if(!current.running&&next.running)return false;
  }
  if (!current.running && next.running) return false;
  // 旧服务的终态可能没有 rev，不能因此漏掉结束。
  if (current.running === next.running && typeof current.rev === "number" && typeof next.rev === "number") {
    return next.rev >= current.rev;
  }
  return true;
}

/** 只复用明确未变的历史片段。值是截掉尾轮的一份浅拷贝，不以旧数组为值形成历史链。 */
const prefixes = new WeakMap<readonly unknown[], readonly unknown[]>();
export function earlierRounds<T>(rows: readonly T[]): readonly T[] {
  const cached = prefixes.get(rows);
  if (cached) return cached as readonly T[];
  const prefix = rows.slice(0, -1);
  prefixes.set(rows, prefix);
  return prefix;
}

/** 输入是已按 ID 排好的历史；热路径只替换末轮，不为每段文字重新散列、排序整份历史。 */
export function mergeRoundFeed<T extends Snapshot>(current: T[], next: T[]): T[] {
  if (!next.length) return current;
  if (next.length === 1) {
    const row = next[0];
    const tail = current.at(-1);
    if (!tail || row.id > tail.id) return [...current, row];
    if (row.id === tail.id) {
      if (!newer(tail, row)) return current;
      const updated = current.slice();
      updated[updated.length - 1] = row;
      const prefix = prefixes.get(current);
      if (prefix) prefixes.set(updated, prefix);
      return updated;
    }
  }
  const byId = new Map(current.map(row => [row.id, row]));
  let changed = false;
  for (const row of next) {
    if (!newer(byId.get(row.id), row)) continue;
    byId.set(row.id, row);
    changed = true;
  }
  return changed ? Array.from(byId.values()).sort((a, b) => a.id - b.id) : current;
}

type Clock = { schedule(callback: () => void): () => void };
const display: Clock = {
  schedule(callback) {
    // 隐藏窗口可能不发动画帧，独立超时确保最后的进度始终有界。
    let active = true;
    const frame = window.requestAnimationFrame(run);
    const timer = window.setTimeout(run, 180);
    function stop() {
      if (!active) return;
      active = false;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    }
    function run() {
      if (!active) return;
      stop();
      callback();
    }
    return stop;
  },
};

export function roundFrames<T extends Snapshot>(publish: (rows: T[]) => void, clock = display) {
  const dirty = new Map<number, T>();
  let cancel: (() => void) | undefined;
  let closed = false;
  function flush() {
    cancel?.();
    cancel = undefined;
    if (!dirty.size || closed) return;
    const rows = Array.from(dirty.values());
    dirty.clear();
    publish(rows);
  }
  return {
    push(row: T) {
      if (closed || !newer(dirty.get(row.id), row)) return;
      dirty.set(row.id, row);
      // 需要用户响应或切换终态的事件不可等待下一帧。
      if (!row.running || row.stopping || row.pending || row.pending_list?.length || dirty.size >= 128) flush();
      else cancel ??= clock.schedule(flush);
    },
    flush,
    close() {
      closed = true;
      cancel?.();
      cancel = undefined;
      dirty.clear();
    },
  };
}

/** 只合并读取。周期轮询可共享在途结果；明确刷新、停止后的核对或重连需要再读一次。 */
export function roomReader(read: (after?: number) => Promise<void>) {
  let inflight: Promise<void> | undefined;
  let recheck = false, closed = false;
  let next: number | undefined;
  function request(after?: number, fresh = false) {
    if (closed) return Promise.resolve();
    if (inflight) {
      if (fresh) {
        if (!recheck) next = after;
        else if (next == null || after == null) next = undefined;
        else next = Math.min(next, after);
        recheck = true;
      }
      return inflight;
    }
    const drain = async () => {
      let from = after;
      try {
        do {
          recheck = false;
          await read(from);
          from = next;
        } while (!closed && recheck);
      } finally {
        inflight = undefined;
      }
    };
    inflight = drain();
    return inflight;
  }
  return { request, close() { closed = true; recheck = false; } };
}
