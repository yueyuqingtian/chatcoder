import { ref, shallowRef } from "vue";
import type { MessageOut } from "@chatcoder/shared";

export type TraceProof = { row: MessageOut; visit: number; direct: boolean };
export type RebaseMode = "none" | "lag" | "rollback";

/**
 * plan-1223-subagent-pop-1：子代理消息追踪凭证与原子快照替换。
 *
 * 为什么不能在可见性切换、断连或 WS lag 时原地自增 traceVisit：
 * 原地自增会让仍在渲染的 messages.value 全部失配 childTrace.identity()，
 * processBlocks 随即把已配对调用/回执炸裂为 flat 重复行、拆散思考分组并误报「未收到结果」。
 * 这里把「请求代次 requestEpoch」与「展示快照代次 traceVisit」彻底分离：
 * 仅在切换线程或新快照原子落盘的那一刻推进 traceVisit，并同步重投影整份快照。
 */
export function createSubagentTrace() {
  const traceVisit = ref(0);
  const liveRequests = shallowRef(new Map<string, number>());
  const reconciling = ref(false);
  const originals = new WeakMap<MessageOut, TraceProof>();
  let requestEpoch = 0;
  let pendingRebase: RebaseMode = "none";

  function project(row: MessageOut, direct: boolean, visit = traceVisit.value): MessageOut {
    const shown = { ...row, thread_id: null };
    originals.set(shown, { row, visit, direct });
    return shown;
  }

  function proofOf(m: MessageOut): TraceProof | undefined {
    return originals.get(m);
  }

  function bumpEpoch() {
    requestEpoch += 1;
    return requestEpoch;
  }

  /** 仅在切换会话/项目/子代理线程时彻底作废旧快照。 */
  function resetThread() {
    requestEpoch += 1;
    traceVisit.value += 1;
    liveRequests.value = new Map();
    pendingRebase = "none";
    reconciling.value = false;
  }

  /** 可见性或页签切换只丢弃在途请求，不动已核实的当前线程快照。 */
  function cancelInFlight() {
    requestEpoch += 1;
  }

  /** 收到真实 reset_required / turn.rolled_back：标记待原子重基，暂保当前配对避免界面炸裂。 */
  function requestRebase(mode: "lag" | "rollback") {
    requestEpoch += 1;
    pendingRebase = mode === "rollback" || pendingRebase === "rollback" ? "rollback" : "lag";
    reconciling.value = true;
    if (mode === "rollback") liveRequests.value = new Map();
  }

  /** 本地断连只暂停在途请求并清理瞬态等待标志，等重连后无感对账。 */
  function markDisconnected() {
    requestEpoch += 1;
    if (pendingRebase === "none") pendingRebase = "lag";
    reconciling.value = true;
    liveRequests.value = new Map();
  }

  function captureRequest() {
    return {
      epoch: requestEpoch,
      visit: traceVisit.value,
      rebase: pendingRebase,
    };
  }

  function isRequestCurrent(ticket: { epoch: number }) {
    return ticket.epoch === requestEpoch;
  }

  /** 普通增量合并（不推进 traceVisit）。 */
  function mergeInto(existing: readonly MessageOut[], incoming: readonly MessageOut[], directSet: ReadonlySet<MessageOut>, older: boolean): MessageOut[] {
    const visit = traceVisit.value;
    const fresh = incoming.map((m) => project(m, directSet.has(m), visit));
    const combined = older ? [...fresh, ...existing] : [...existing, ...fresh];
    const byId = new Map<number, MessageOut>();
    for (const m of combined) {
      const old = byId.get(m.id);
      const oldProof = old && originals.get(old);
      if (oldProof?.visit === visit && oldProof.direct && !originals.get(m)?.direct) continue;
      byId.set(m.id, m);
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }

  /**
   * 原子替换整份快照：一次性给全部保留行赋予 nextVisit，
   * 与 traceVisit.value 同一步提交，杜绝新旧 visit 混排导致配对断裂。
   */
  function commitRebase(
    mode: "lag" | "rollback",
    fetched: readonly MessageOut[],
    directSet: ReadonlySet<MessageOut>,
    currentDisplayed: readonly MessageOut[],
  ): { rows: MessageOut[]; hadNewerLive: boolean } {
    const nextVisit = traceVisit.value + 1;
    const byId = new Map<number, MessageOut>();
    let maxFetchedId = 0;
    for (const m of fetched) {
      if (m.id > maxFetchedId) maxFetchedId = m.id;
      const shown = project(m, directSet.has(m), nextVisit);
      const old = byId.get(m.id);
      if (old && originals.get(old)?.direct && !directSet.has(m)) continue;
      byId.set(m.id, shown);
    }
    let hadNewerLive = false;
    // lag 对账期间新抵达的实时消息暂留并重新打标，同时提醒外层补一次增量确认。
    if (mode === "lag" && maxFetchedId > 0) {
      for (const m of currentDisplayed) {
        if (m.id > maxFetchedId && !byId.has(m.id)) {
          const proof = originals.get(m);
          if (proof?.row) {
            byId.set(m.id, project(proof.row, false, nextVisit));
            hadNewerLive = true;
          }
        }
      }
    }
    const rows = [...byId.values()].sort((a, b) => a.id - b.id);
    traceVisit.value = nextVisit;
    pendingRebase = "none";
    reconciling.value = false;
    if (mode === "rollback") liveRequests.value = new Map();
    return { rows, hadNewerLive };
  }

  return {
    traceVisit,
    liveRequests,
    reconciling,
    project,
    proofOf,
    bumpEpoch,
    resetThread,
    cancelInFlight,
    requestRebase,
    markDisconnected,
    captureRequest,
    isRequestCurrent,
    mergeInto,
    commitRebase,
    get pendingRebase() { return pendingRebase; },
  };
}

/**
 * plan-1223-subagent-pop-1：lag / rollback 原子重基分页回填。
 * lag 时向前回填至原窗口最旧消息（最多 6 页），避免老分页永久停留在旧代次。
 */
export async function fetchSubagentRebasePages(params: {
  mode: "lag" | "rollback";
  targetOldest: number | null;
  maxPages?: number;
  fetchPage: (beforeId?: number) => Promise<{ items: MessageOut[]; context?: MessageOut[] | null; before_id?: number | null; has_before?: boolean | null }>;
  isCurrent: () => boolean;
  filterRow: (row: MessageOut) => boolean;
  onDirectItem?: (row: MessageOut) => void;
}) {
  const maxPages = params.mode === "lag" && params.targetOldest ? (params.maxPages ?? 6) : 1;
  const allIncoming: MessageOut[] = [];
  const directSet = new Set<MessageOut>();
  let cursor: number | undefined;
  let lastRes: { before_id?: number | null; has_before?: boolean | null } | null = null;
  for (let step = 0; step < maxPages; step++) {
    const res = await params.fetchPage(cursor);
    if (!params.isCurrent()) return null;
    for (const row of [...(res.context ?? []), ...res.items]) {
      if (params.filterRow(row)) allIncoming.push(row);
    }
    for (const row of res.items) {
      if (params.filterRow(row)) {
        directSet.add(row);
        params.onDirectItem?.(row);
      }
    }
    lastRes = res;
    const nextCursor = res.before_id ?? null;
    if (
      params.mode !== "lag" ||
      !params.targetOldest ||
      !res.has_before ||
      !nextCursor ||
      nextCursor <= params.targetOldest ||
      (cursor != null && nextCursor >= cursor)
    ) {
      break;
    }
    cursor = nextCursor;
  }
  return lastRes ? { allIncoming, directSet, lastRes } : null;
}

export const SUBAGENT_STATE_LABELS = {
  running: "运行中",
  done: "已完成",
  stopped: "已停止",
  failed: "失败",
  pending: "等待中",
} as const;

export const SUBAGENT_MODE_STYLES: Record<string, string> = {
  fresh: "新执行",
  checkpoint: "从检查点继续",
  rework: "返工",
  repair: "修复",
};

export function parseSubagentTime(s: string | null | undefined) {
  if (!s) return null;
  const value = Date.parse(/Z$|[+-]\d\d:?\d\d$/i.test(s) ? s : `${s}Z`);
  return Number.isFinite(value) ? value : null;
}

export function formatSubagentDate(s: string | null | undefined) {
  const v = parseSubagentTime(s);
  return v ? new Date(v).toLocaleString() : "";
}

export function resolveSubagentState<T extends { status: string; turn_status?: string | null; workflow?: { status?: string | null } | null }>(
  r: T,
  toState: (s: string) => keyof typeof SUBAGENT_STATE_LABELS,
) {
  const status = toState(r.status);
  if (
    status === "running" &&
    r.workflow?.status !== "running" &&
    ["completed", "failed", "cancelled", "rolled_back", "stopped", "aborted"].includes(r.turn_status ?? "")
  ) {
    return "stopped" as const;
  }
  return status;
}

export function buildSubagentSummary<T extends { name: string; created_at?: string | null; updated_at?: string | null; message_count?: number | null; files_count?: number | null; token_usage?: number | null; workflow?: unknown }>(
  a: T,
  state: keyof typeof SUBAGENT_STATE_LABELS,
  loadedCount: number,
  visible: boolean,
) {
  return {
    title: a.name,
    status: SUBAGENT_STATE_LABELS[state],
    state,
    started: parseSubagentTime(a.created_at),
    ended: state === "running" ? null : parseSubagentTime(a.updated_at),
    messages: Math.max(a.message_count ?? 0, loadedCount),
    files: a.files_count ?? 0,
    tokens: a.token_usage ?? 0,
    node: (a.workflow ?? null) as never,
    visible,
  };
}

/**
 * plan-1223-subagent-pop-1：防御性按 agent_id 去重，避免历史 tasks 多行扇出
 * 让 SubagentPanel 的唯一性校验误关 childTrace。
 */
export function dedupeSubagentRows<T extends { agent_id: number; status?: string | null; task_id?: number | null }>(
  items: readonly T[],
): T[] {
  const byId = new Map<number, T>();
  for (const row of items) {
    const prev = byId.get(row.agent_id);
    if (!prev) {
      byId.set(row.agent_id, row);
      continue;
    }
    const prevRunning = prev.status === "running";
    const curRunning = row.status === "running";
    if (curRunning && !prevRunning) {
      byId.set(row.agent_id, row);
    } else if (curRunning === prevRunning && (row.task_id ?? 0) >= (prev.task_id ?? 0)) {
      byId.set(row.agent_id, row);
    }
  }
  return [...byId.values()];
}
