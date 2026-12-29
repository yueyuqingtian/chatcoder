/** WebSocket 重连 reset 对账的纯逻辑：限定作用域代次、合并滞后快照与在途实时消息，并收敛运行态与缓冲。 */
import type { MessageOut, TurnOut } from "@chatcoder/shared";
import type { FailedReply } from "./failedReply";
import type { StoppedReply } from "./stoppedReply";
import type { NativeStreamState } from "../native-stream/types";

export interface ResetScopeStamp {
  projectId: number | null;
  sessionId: number | null;
  generation: number;
  wsEpoch: number;
  ticket: number;
}

export function sameResetScope(current: ResetScopeStamp, expected: ResetScopeStamp): boolean {
  return current.projectId === expected.projectId &&
    current.sessionId === expected.sessionId &&
    current.generation === expected.generation &&
    current.wsEpoch === expected.wsEpoch &&
    current.ticket === expected.ticket;
}

const ACTIVE_TURN_STATUSES = new Set([
  "pending", "queued", "running", "in_progress", "waiting_approval", "paused",
]);

export function isRunningTurn(turn: TurnOut): boolean {
  return ACTIVE_TURN_STATUSES.has(turn.status);
}

function isMainSessionMessage(message: MessageOut, sessionId: number): boolean {
  return message.session_id === sessionId && message.thread_id == null;
}

/** 仅依据已落库正文保留实时增量，避免断线前滞后分片被旧快照抹除或重放叠加。 */
export function reconcileStreamingBuffer(saved: string, currentLive: string): string {
  if (!currentLive) return "";
  if (!saved) return currentLive;
  if (saved.startsWith(currentLive)) return "";
  if (currentLive.startsWith(saved)) return currentLive.slice(saved.length);
  return currentLive;
}

function latestSavedTurnText(
  messages: readonly MessageOut[],
  sessionId: number,
  turnId: number,
  thinking: boolean,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isMainSessionMessage(m, sessionId) || m.turn_id !== turnId || m.sender_type !== "agent") continue;
    const isThinking = m.msg_type === "thinking" || m.content?.thinking === true;
    if (isThinking !== thinking) continue;
    if (!thinking && m.msg_type !== "text") continue;
    if (typeof m.content?.text === "string") return m.content.text;
  }
  return "";
}

function finishedToolKeys(messages: readonly MessageOut[], sessionId: number, turnId: number): Set<string> {
  const keys = new Set<string>();
  for (const m of messages) {
    if (!isMainSessionMessage(m, sessionId) || m.turn_id !== turnId || m.msg_type !== "tool_result") continue;
    const key = m.content?.call_key;
    if (typeof key === "string" && key) keys.add(key);
  }
  return keys;
}

function extractTurnErrorText(
  messages: readonly MessageOut[],
  sessionId: number,
  turnId: number,
  fallback: string,
): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isMainSessionMessage(m, sessionId) || m.turn_id !== turnId || m.msg_type !== "error") continue;
    const text = m.content?.text ?? m.content?.error ?? m.content?.message;
    if (typeof text === "string" && text.trim()) return text.slice(0, 320);
  }
  return fallback;
}

/** reply 的数字边界必须对应最新主线程页中的真实首尾；空会话才使用 0 作为下界。 */
export function resetLatestTail(
  page:{items:readonly MessageOut[];before_id:number|null;after_id:number|null;has_before:boolean;has_after:boolean},
  sid:number,
):number|null{
  if(page.has_after!==false||typeof page.has_before!=="boolean")return null;
  if(!page.items.length)return page.before_id===null&&page.after_id===null&&!page.has_before?0:null;
  if(page.items[0]?.id!==page.before_id)return null;
  let last=0;
  for(const row of page.items){
    if(!row||!isMainSessionMessage(row,sid)||!Number.isSafeInteger(row.id)||row.id<=last)return null;
    last=row.id;
  }
  return page.after_id===last?last:null;
}

/** 桥接的前进游标须由有序、同会话主线程的正文实证。 */
export function resetGapStep(
  rows: readonly MessageOut[], after:number|null, hasAfter:boolean, sid:number, cursor:number, target:number,
): "more"|"complete"|"invalid" {
  let last=cursor,reached=false;
  for(const row of rows){
    if(!row||!isMainSessionMessage(row,sid)||!Number.isSafeInteger(row.id)||row.id<=last)return "invalid";
    last=row.id;
    if(last===target)reached=true;
  }
  if(last===cursor||after!==last)return "invalid";
  if(reached)return "complete";
  return last<target&&hasAfter===true?"more":"invalid";
}

/** 合并重启前基线、REST 补读快照以及请求在途期间收到的 WS 实时消息，按稳定 ID 去重并维持升序。 */
export function mergeResetMessages(params: {
  sessionId: number;
  base: readonly MessageOut[];
  fetched: readonly MessageOut[];
  current: readonly MessageOut[];
  rolledBackTurnIds?: ReadonlySet<number>;
}): MessageOut[] {
  const { sessionId, base, fetched, current, rolledBackTurnIds } = params;
  const baseById = new Map(base.map(m => [m.id,m]));
  const byId = new Map<number, MessageOut>();

  for (const m of base) {
    if (!isMainSessionMessage(m, sessionId)) continue;
    if (m.turn_id != null && rolledBackTurnIds?.has(m.turn_id)) continue;
    byId.set(m.id, m);
  }
  for (const m of fetched) {
    if (!isMainSessionMessage(m, sessionId)) continue;
    if (m.turn_id != null && rolledBackTurnIds?.has(m.turn_id)) continue;
    byId.set(m.id, m);
  }
  // 请求在途收到的实时消息或更早分页加载结果不得被较旧的 REST 快照覆盖或丢失。
  for (const m of current) {
    if (!isMainSessionMessage(m, sessionId)) continue;
    if (m.turn_id != null && rolledBackTurnIds?.has(m.turn_id)) continue;
    const existing=baseById.get(m.id);
    if (!byId.has(m.id)||(existing&&existing!==m)) byId.set(m.id,m);
  }

  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** 合并轮次：保留在途 WS 新增轮次，避免较旧快照抹除实时启动的新轮次。 */
export function mergeResetTurns(params: {
  sessionId: number;
  baseTurns: readonly TurnOut[];
  currentTurns: readonly TurnOut[];
  incomingTurns: readonly TurnOut[];
  mergeHistoryTurns: (current: readonly TurnOut[], incoming: readonly TurnOut[]) => TurnOut[];
}): TurnOut[] {
  const { sessionId, baseTurns, currentTurns, incomingTurns, mergeHistoryTurns } = params;
  const ownIncoming = incomingTurns.filter(t => t.session_id === sessionId);
  const snapshot = mergeHistoryTurns(currentTurns, ownIncoming);
  const byId = new Map(snapshot.map(t => [t.id, t]));
  const baseSet = new Set(baseTurns);

  for (const t of currentTurns) {
    if (t.session_id !== sessionId) continue;
    // 在途 WS 新建或变更但尚未出现在本次 REST 返回中的轮次，必须保留。
    if (!baseSet.has(t) && !byId.has(t.id)) {
      byId.set(t.id, t);
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** 依据对账后的消息与轮次，收敛运行态、工具与流式文本缓冲、预览和错误状态。 */
export function buildReconciledRuntimePatch(params: {
  sessionId: number;
  en: boolean;
  wasRunning: boolean;
  baseRunId: number | null;
  liveRunId: number | null;
  baseLastTurnId: number;
  state: Pick<NativeStreamState, "live" | "thinking" | "status" | "toolEvents" | "toolOutput" | "error" | "errorTurnId" | "errorOwner" | "preview">;
  messages: readonly MessageOut[];
  turns: readonly TurnOut[];
  computeFailedReply: (rows: readonly MessageOut[], session: number, turn: number, expected?: number | null) => FailedReply;
  captureStoppedReply: (rows: readonly MessageOut[], owner: { session: number; turn: number }, text: string) => StoppedReply | null;
}): Partial<NativeStreamState> {
  const { sessionId, en, wasRunning, baseRunId, liveRunId, baseLastTurnId, state, messages, turns, computeFailedReply, captureStoppedReply } = params;
  const active = [...turns].reverse().find(isRunningTurn);
  const nextRunning = !!active;
  const nextRunId = active?.id ?? null;
  // 缓冲归属取 flush 后的当前轮，而不是发起 GET 时的旧轮。
  const sameActiveTurn = liveRunId != null && nextRunId === liveRunId;
  const latestTurn = turns.at(-1);

  let live = "";
  let thinking = "";
  let status = "";
  let toolEvents: Record<string, Record<string, unknown>> = {};
  let toolOutput: Record<string, string> = {};

  if (sameActiveTurn && nextRunId != null) {
    live = reconcileStreamingBuffer(latestSavedTurnText(messages, sessionId, nextRunId, false), state.live);
    thinking = reconcileStreamingBuffer(latestSavedTurnText(messages, sessionId, nextRunId, true), state.thinking);
    status = state.status ?? "";
    const doneKeys = finishedToolKeys(messages, sessionId, nextRunId);
    toolEvents = { ...(state.toolEvents ?? {}) };
    toolOutput = { ...(state.toolOutput ?? {}) };
    for (const key of doneKeys) {
      delete toolEvents[key];
      delete toolOutput[key];
    }
  }

  let preview = state.preview ?? null;
  if (nextRunning) {
    preview = null;
  } else if (wasRunning && baseRunId != null && liveRunId === baseRunId) {
    if (latestTurn?.id === baseRunId && (latestTurn.status === "cancelled" || latestTurn.status === "interrupted")) {
      preview = captureStoppedReply(messages, { session: sessionId, turn: baseRunId }, state.live);
    } else {
      preview = null;
    }
  }

  let error = state.error;
  let errorTurnId = state.errorTurnId ?? null;
  let errorOwner = state.errorOwner ?? null;

  // 只能为没有更新运行轮的最新终态补失败；旧轮的错误不能盖过新轮的流式状态。
  const failedTurn = !nextRunning && latestTurn &&
    (latestTurn.id > baseLastTurnId || (wasRunning && latestTurn.id === baseRunId)) &&
    (latestTurn.status === "failed" || latestTurn.status === "blocked") ? latestTurn : undefined;

  if (failedTurn) {
    if (!error || errorTurnId !== failedTurn.id) {
      const fallback = en ? "Task execution failed" : "任务执行失败";
      error = extractTurnErrorText(messages, sessionId, failedTurn.id, fallback);
      errorTurnId = failedTurn.id;
      errorOwner = computeFailedReply(messages, sessionId, failedTurn.id, failedTurn.user_message_id);
    }
  } else if (nextRunning && errorTurnId != null && nextRunId != null && nextRunId > errorTurnId) {
    error = undefined;
    errorTurnId = null;
    errorOwner = null;
  } else if (!nextRunning && errorTurnId != null) {
    const tracked = turns.find(t => t.id === errorTurnId);
    if ((latestTurn && latestTurn.id > errorTurnId) ||
        (tracked && (tracked.status === "completed" || tracked.status === "rolled_back"))) {
      error = undefined;
      errorTurnId = null;
      errorOwner = null;
    }
  }

  return {
    running: nextRunning,
    runId: nextRunId,
    live,
    thinking,
    status,
    toolEvents,
    toolOutput,
    preview,
    error,
    errorTurnId,
    errorOwner,
  };
}
