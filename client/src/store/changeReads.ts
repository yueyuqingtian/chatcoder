/** 变更卡片补读、切换预热与实时事件的共同通道。不缓存响应、不触碰写请求。 */
export type ReadMode = "live" | "visible" | "warm";
interface TurnHint {
  id: number; session_id: number; inherited?: boolean; has_write_records?: boolean | null; status: string;
}
const hints = new WeakMap<readonly TurnHint[], Map<number, TurnHint>>();

/** 只允许在整组都已结束且被服务端确认为无写盘记录时省略历史读。 */
export function knownClean(turns: readonly TurnHint[], sid: number | null, ids: readonly number[]) {
  if (sid == null || !ids.length) return false;
  let byId = hints.get(turns);
  if (!byId || byId.size !== turns.length) {
    byId = new Map(turns.map(t => [t.id, t]));
    hints.set(turns, byId);
  }
  return ids.every(id => {
    const t = byId.get(id);
    return !!t && t.session_id === sid && !t.inherited && t.has_write_records === false &&
      ["completed", "failed", "cancelled", "rolled_back"].includes(t.status);
  });
}

interface Job {
  owner: number | null;
  key: string;
  sig: string;
  mode: ReadMode;
  run: (signal: AbortSignal) => Promise<void>;
  done: Promise<void>;
  finish(): void;
  controller: AbortController;
}
const rank = { live: 0, visible: 1, warm: 2 };
const keyFor = (owner: number | null, turnId: number) => owner + ":" + turnId;

export class ChangeReads {
  private active = new Map<string, Job>();
  private queue = new Map<string, Job>();
  private scheduled = false;
  constructor(private readonly limit = 4) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("无效的并发数");
  }
  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.drain(); });
  }

  private drain() {
    while (this.active.size < this.limit && this.queue.size) {
      let picked: Job | undefined;
      for (const job of this.queue.values()) {
        if (this.active.has(job.key)) continue;
        if (!picked || rank[job.mode] < rank[picked.mode]) picked = job;
        if (job.mode === "live") break;
      }
      if (!picked) break;
      const task = picked;
      this.queue.delete(task.key);
      this.active.set(task.key, task);
      // 同一轮最多一条在途 + 一条尾随刷新。失败只影响该卡，不能卡住下一轮。
      void Promise.resolve().then(() => {
        if (!task.controller.signal.aborted) return task.run(task.controller.signal);
      }).catch(() => {}).finally(() => {
        this.active.delete(task.key);
        task.finish();
        this.schedule();
      });
    }
  }

  request(owner: number | null, turnId: number, sig: string, mode: ReadMode, run: Job["run"]) {
    const key = keyFor(owner, turnId);
    const pending = this.queue.get(key);
    const existing = pending ?? this.active.get(key);
    if (existing && !existing.controller.signal.aborted) {
      if (mode === "warm" || (mode === "visible" && existing.sig === sig)) {
        if (mode === "visible" && existing.mode === "warm") existing.mode = "visible";
        return existing.done;
      }
      if (pending) {
        // 实时更新不可被低优先级的普通补读吞掉；合并轮次必须保留额外轮的签名。
        if (mode === "live" || sig.includes(",")) {
          pending.mode = rank[mode] < rank[pending.mode] ? mode : pending.mode;
          pending.sig = sig; pending.run = run;
          return pending.done;
        }
        return pending.done;
      }
    }
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    this.queue.set(key, { owner, key, sig, mode, run, done, finish, controller: new AbortController() });
    this.schedule();
    return done;
  }
  /** 仅取消历史 GET；后台写盘事件仍按所属会话写回快照。 */
  leave(owner: number) {
    for (const job of this.queue.values()) {
      if (job.owner !== owner || job.mode === "live") continue;
      this.queue.delete(job.key); job.finish();
    }
    for (const job of this.active.values())
      if (job.owner === owner && job.mode !== "live") job.controller.abort();
  }
  /** 审核等写入先撤销同轮旧读，防止旧响应冲掉用户刚作出的决定。 */
  invalidate(owner: number | null, turnId: number) {
    const key = keyFor(owner, turnId);
    this.queue.get(key)?.finish();
    this.queue.delete(key);
    this.active.get(key)?.controller.abort();
  }
}

export const changeReads = new ChangeReads();
