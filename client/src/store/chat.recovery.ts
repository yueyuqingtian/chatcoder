import { type ChatState } from "./chat.contracts";
import { _clearHeartbeat } from "./chat.lifecycle";
import { _clearPendingDeltas } from "./chat.stream";
import { type QueuedInput } from "./chat.models";

/** 统一清理所有会话级字段（§9.1 #18：防止切换会话后残留）。v2.2: 并入分桶重置。 */
function _resetSessionState(): Partial<ChatState> {
  _clearHeartbeat();
  _clearPendingDeltas();
  return {
    messages: [],
    turns: [],
    tasks: [],
    artifacts: [],
  productsRefreshTick: 0,
    // plan-156-620：建议卡属于会话——切换时先清空，由 loadSuggestion 按新会话重建（此前会残留上个会话的卡片）
    pendingSuggestion: null,
    runningTurnId: null,
    isRunning: false,
    // plan-723-3029 R3：切会话时行为口的「可能在跑」提示一同清空（新会话有它自己的快照）
    runtimeHintTurnId: null,
    interruptedTurnId: null,
    streamingBuffers: {},
    thinkingBuffers: {},
    usage: null,
    isCompacting: false,
    // plan-308-1542 需求1：切换会话时清空消息流错误卡（避免串到别的会话）
    flowError: null,
    hiddenTurnErrors: [],
    // 合并进度属弹窗级瞬态，切会话一并清空
    mergeProgress: null,
    turnStatus: null,
    compactingInfo: null,
    lastCompact: null,
    pendingApproval: null,
    approvalQueue: [],
    approvalExplain: null,
    pendingPlan: null,
    pendingPlanTurn: null,
    plansByTurn: {},
    reviewedFiles: {},
    rollbackPending: null,
    turnChanges: {},
    turnChangesSig: {},
    latestChangeTurnId: null,
    revertLockLoaded: false,
    todos: null,
    todosSessionId: null,
    todosTurnId: null,
    todosCarried: false,
    todoPersisted: false,
    agentActivity: {},
    runningToolOutput: {},
    runningToolResults: {},
    subagentMeta: {},
    subagentMessages: {},
    subagentStreams: {},
    subagentThinking: {},
    pendingSubagents: 0,
    scrollTarget: null,
    queuedInputs: [],
  };
}

/** 按会话 id 改写输入队列：当前会话改顶层投影，其它会话改分桶切片。
 *
 * 「立即发送」的排队项在注入在途时用户可能已经切走会话，ACK/失败都必须写回**发起那条消息的
 * 会话**，否则切走后切片里的 flushing 标记没人复位，回去后 _drainQueue 会把它再发一遍。 */
function _withQueuedInputs(
  state: ChatState,
  sessionId: number,
  fn: (list: QueuedInput[]) => QueuedInput[],
): Partial<ChatState> {
  if (state.currentSessionId === sessionId) return { queuedInputs: fn(state.queuedInputs) };
  const slice = state.sessionState[sessionId];
  if (!slice) return {};
  return {
    sessionState: { ...state.sessionState, [sessionId]: { ...slice, queuedInputs: fn(slice.queuedInputs) } },
  };
}

export { _resetSessionState, _withQueuedInputs };
