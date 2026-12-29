import type { ChatState } from "./chat.contracts";

type Owner = Pick<ChatState, "currentSessionId" | "runningTurnId" | "interruptedTurnId">;
type Identity = { session_id?: unknown; turn_id?: unknown; thread_id?: unknown };

/**
 * 只在协议给了身份时判断冲突。老网关可省略 turn_id，不能拿“最近一次”
 * 补归属，也不能在切换会话后一刀切丢弃一段时间的真实帧。
 * 线程有自己的存储桶，不能用主会话的活动轮去否定独立执行的线程。
 */
export function ownsStream(state: Owner, source: Identity, archival = false): boolean {
  if (source.session_id != null && Number(source.session_id) !== state.currentSessionId) return false;
  if (source.thread_id != null || source.turn_id == null) return true;
  const turn = Number(source.turn_id);
  if (!Number.isSafeInteger(turn) || turn <= 0) return false;
  if (state.runningTurnId != null) return turn === state.runningTurnId;
  // 本地停止后仍收落库；不能让同一个已中断轮的在途增量重建缓冲。
  return archival || turn !== state.interruptedTurnId;
}
