import { type ChatState } from "./chat.contracts";
import { type SessionSlice } from "./chat.models";
import { chatRuntime } from "./chat.runtime";
import { findSession } from "./chat.lifecycle";
import { _scheduleDeltaFlush } from "./chat.stream";

/** 视图 → slice 快照（切换会话前保存当前会话状态）。 */
function _snapshotSlice(s: ChatState): SessionSlice {
  return {
    sessionLoadError: s.sessionLoadError,
    messages: s.messages,
    turns: s.turns,
    tasks: s.tasks,
    artifacts: s.artifacts,
    runningTurnId: s.runningTurnId,
    isRunning: s.isRunning,
    interruptedTurnId: s.interruptedTurnId,
    streamingBuffers: s.streamingBuffers,
    thinkingBuffers: s.thinkingBuffers,
    usage: s.usage,
    isCompacting: s.isCompacting,
    usageCacheTotals: s.usageCacheTotals,
    pendingApproval: s.pendingApproval,
    approvalQueue: s.approvalQueue,
    approvalExplain: s.approvalExplain,
    pendingPlan: s.pendingPlan,
    pendingPlanTurn: s.pendingPlanTurn,
    plansByTurn: s.plansByTurn || {},
    reviewedFiles: s.reviewedFiles,
    rollbackPending: null, // 文件快照只属于当前导航代次，切回来必须重新预览。
    turnChanges: s.turnChanges,
    turnChangesSig: s.turnChangesSig,
    todos: s.todos,
    todosSessionId: s.todosSessionId,
    todosTurnId: s.todosTurnId,
    todosCarried: s.todosCarried,
    todoPersisted: s.todoPersisted,
    agentActivity: s.agentActivity,
    queuedInputs: s.queuedInputs,
    pendingStreamDeltas: { ...chatRuntime._pendingToken },
    pendingThinkingDeltas: { ...chatRuntime._pendingThinking },
    pendingThreads: { ...chatRuntime._pendingThread },
    // plan-330-1648 M6: 子代理面板数据（消息桶/流式缓冲/元信息）随切片保存——
    // 此前未纳入，切走再切回会发现子代理面板内容丢失。
    subagentMessages: s.subagentMessages,
    subagentStreams: s.subagentStreams,
    subagentThinking: s.subagentThinking,
    subagentMeta: s.subagentMeta,
    pendingSubagents: s.pendingSubagents,
    // plan-20261023-ownerfix：记录会话创建时间，供切回时识别 id 复用
    sessionCreatedAt: findSession(s, s.currentSessionId)?.created_at ?? null,
  };
}

/** v967: 切回会话时把快照里的增量尾巴写回模块级 pending，并调度一次 flush 合并进缓冲。 */
function _restorePendingDeltas(slice: SessionSlice) {
  chatRuntime._pendingToken = { ...(slice.pendingStreamDeltas || {}) };
  chatRuntime._pendingThinking = { ...(slice.pendingThinkingDeltas || {}) };
  chatRuntime._pendingThread = { ...(slice.pendingThreads || {}) };
  _scheduleDeltaFlush();
}

/** slice → 视图投影（切换会话时恢复缓存，跳过重复 REST 拉取）。 */
function _sliceToView(slice: SessionSlice | undefined): Partial<ChatState> {
  if (!slice) return {};
  /* plan-723-3029 R2：运行态（runningTurnId / isRunning）不是「可以从缓存恢复的视图真值」。
   *
   * 快照里这两项只代表**上次离开该会话那一刻**的状态：切走期间那一轮往往早已结束，
   * 原样展开会让进入会话的首帧「看起来这轮还在跑」——工具调用汇总行的扫光、
   * 底部「等待响应…」、「正在思考」全都据此点亮，要等异步 refreshTurns() 回来才熄
   * （表现为「进会话闪一下扫光，消息流加载完就消失」）。
   *
   * 因此这里统一复位为空：运行态只由 refreshTurns()（服务端 status === "running" 的行，
   * 见 refreshTurns 内的 runningTurnId / isRunning 写入）与 WS 事件（turn.started 等）给出。
   * 真正在跑的会话不受影响：切会话后立刻会 refreshTurns()，返回 running 行时照常点亮运行态。
   * 注意此时 _resetSessionState() 已把这两项置为 null / false（switchSession 里先展开它再展开本函数），
   * 这里显式再写一次，避免将来调整展开顺序时又把这套陈旧值放回视图。 */
  const view: Partial<ChatState> = { ...slice };
  view.runningTurnId = null;
  view.isRunning = false;
  /* plan-723-3029 R3：运行态分层——上面把「渲染可信度」用的两项复位成空，但快照里那个 turn
   * 在服务端可能真的还在跑（切走期间既可能结束、也可能没结束）。下面单独留一份 hint 给行为口：
   * 发送排队 / 停止按钮 / 心跳兜底 / cancelTurn 都按「可能在跑」处理，直到 refreshTurns 或
   * WS 事件给出真实运行态。渲染态一眼都不读它——否则「进会话闪扫光」的问题会原样复发。 */
  view.runtimeHintTurnId = slice.runningTurnId ?? null;
  // plan-20261023-ownerfix：旧缓存可能没有清单归属字段，补 null（否则 todos 会被判为不属于任何会话）
  view.todosSessionId = slice.todosSessionId ?? null;
  view.turnChangesSig = slice.turnChangesSig ?? {};
  return view;
}

/** 按会话 id 读取会话切片（侧边会话统一的基础设施，plan 20261017-side-session P1）。
 *  当前会话取顶层投影的快照；其它会话取分桶缓存。只读，不改变任何现有消费方的行为。 */
export function sessionSliceOf(state: ChatState, sid: number): SessionSlice | null {
  if (sid === state.currentSessionId) return _snapshotSlice(state);
  return state.sessionState[sid] ?? null;
}

export { _restorePendingDeltas, _sliceToView, _snapshotSlice };
