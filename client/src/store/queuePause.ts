import type { ChatState } from "./chat.contracts";
import type { QueuedInput } from "./chat.models";

type Turn = { id: number; session_id: number; status: string };

function latest(turns: readonly Turn[], session: number) {
  let newest: Turn | undefined;
  for (const turn of turns) {
    if (turn.session_id === session && (!newest || turn.id > newest.id)) newest = turn;
  }
  return newest;
}

function abnormal(status: string) {
  return status === "cancelled" || status === "interrupted" || status === "failed" || status === "blocked";
}

function pause(items: QueuedInput[]) {
  return items.map(item => item.paused ? item : { ...item, paused: true });
}

/** 暂停只属于出错轮次当时已排队的内容，不污染其他会话或后续新输入。
 * 以条目保存，避免切回、心跳恢复或晚到 completed 误发。手动「立即发送」仍可使用。 */
export function pauseEnded(state: ChatState, session: number | null, turn: number, status: string): Partial<ChatState> {
  if (!session || !turn || !abnormal(status)) return {};
  const here = state.currentSessionId === session;
  const slice = here ? state : state.sessionState[session];
  if (!slice?.queuedInputs.length) return {};
  const owner = slice.runningTurnId ?? latest(slice.turns, session)?.id;
  if (owner !== turn) return {};
  const queuedInputs = pause(slice.queuedInputs);
  if (here) return { queuedInputs };
  return { sessionState: { ...state.sessionState, [session]: { ...state.sessionState[session], queuedInputs } } };
}

/** WS 丢失时只在非运行的自动出队入口检查最新轮次。 */
export function pauseRecovered(state: ChatState, session: number) {
  const last = latest(state.turns, session);
  return last && abnormal(last.status) ? pause(state.queuedInputs) : null;
}
