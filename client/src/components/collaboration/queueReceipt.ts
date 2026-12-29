import type { Agent, QueuedRound, Round } from "./model";

// React state 在下次提交才可见。同一房间的队列写共用同步门，跨房间互不阻塞。
const pending = new Map<number, string>();
export function reserveRoomWrite(id: number, action: string, issue: (text: string) => void) {
  const previous = pending.get(id);
  if (previous != null) {
    if (previous !== action) issue("正在确认上一项操作，请稍后再试。");
    return null;
  }
  pending.set(id, action);
  return () => { pending.delete(id); };
}

function usableItem(item: QueuedRound) {
  return typeof item?.id === "string" && item.id.length > 0 && typeof item.prompt === "string" &&
    Array.isArray(item.targets) && item.targets.every(target => typeof target === "string") &&
    ["relay", "parallel", "orchestrated"].includes(item.mode);
}

export function queueSnapshot(rows: QueuedRound[] | undefined): rows is QueuedRound[] {
  if (!Array.isArray(rows)) return false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (!usableItem(row) || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  return true;
}

export function sentRound(row: Round | undefined, expected: string) {
  return !!row && Number.isSafeInteger(row.id) && row.id > 0 && Array.isArray(row.jobs) &&
    typeof row.running === "boolean" && typeof row.prompt === "string" && row.prompt.trim() === expected.trim();
}

type Enqueue = { queued: boolean; queue: QueuedRound[]; item?: QueuedRound; round?: Round };
export function acceptedQueue(reply: Enqueue, prompt: string, targets: Agent[]) {
  if (!queueSnapshot(reply?.queue)) return false;
  if (reply.queued === false) return sentRound(reply.round, prompt);
  const matches = (item?: QueuedRound) => !!item && usableItem(item) && item.prompt.trim() === prompt.trim() &&
    item.targets.length === targets.length && targets.every((target, i) => target === item.targets[i]);
  if (reply.queued !== true || !matches(reply.item)) return false;
  const entry = reply.queue.find(item => item.id === reply.item?.id);
  return matches(entry) && entry?.mode === reply.item?.mode;
}

type Flush = { started: boolean; flushing?: boolean; round?: Round; queue: QueuedRound[] };
export function acceptedFlush(reply: Flush, item: QueuedRound) {
  if (!queueSnapshot(reply?.queue)) return false;
  const queued = reply.queue.find(row => row.id === item.id);
  if (reply.started === true) return !queued && sentRound(reply.round, item.prompt);
  return reply.started === false && reply.flushing === true && queued?.flushing === true;
}

export function acceptedRemoval(reply: { removed: boolean; queue: QueuedRound[] }, id: string) {
  return reply?.removed === true && queueSnapshot(reply.queue) && !reply.queue.some(row => row.id === id);
}
