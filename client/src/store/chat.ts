import { create } from "zustand";
import type { SessionOut } from "../api/client";
import { clearMessageHistory } from "./messageHistory";
import { registerReconcileTask, RECONCILE_ORDER } from "../perf/reconcile";
import { pendingQueueOf, usePendingInteractions } from "./pendingInteractions";
import { findSession } from "./chat.lifecycle";
import { _scheduleDeltaFlush } from "./chat.stream";
import { type ChatState } from "./chat.contracts";
import { loadLastReasoning } from "./chat.defaults";
import { createBootstrapActions } from "./chat.bootstrap";
import { createNavigationActions } from "./chat.navigation";
import { createSubmissionActions } from "./chat.submission";
import { createRollbackActions } from "./chat.rollback";
import { createRefreshActions } from "./chat.refresh";
import { createEventsActions } from "./chat.events";
import { createGlobalEventsActions } from "./chat.globalEvents";
import { chatRuntime } from "./chat.runtime";

/** 当前会话（含子会话）。 */
export function useCurrentSession(): SessionOut | undefined {
  return useChatStore((s) => findSession(s, s.currentSessionId));
}

// RFL-6（S6）：注册进唯一收敛序列——order 80 流式追平。
// 收敛序列在 rAF 内按序执行，此处只需“叫一次调度”：_scheduleDeltaFlush 自身会合并并
// 在一帧内落库（见其注释），因此不会与其它收尾任务抢帧。
registerReconcileTask("chat-stream-flush", RECONCILE_ORDER.streamFlush,
  "流式缓冲追平", () => _scheduleDeltaFlush());

export const useChatStore = create<ChatState>((set, get) => ({
  projects: [],
  sessions: [],
  models: [],
  providers: [],
  currentProjectId: null,
  currentSessionId: null,
  sessionHist: [],
  sessionHistIdx: -1,
  histGo: (dir) => {
    const { sessionHist, sessionHistIdx } = get();
    const next = sessionHistIdx + dir;
    if (next < 0 || next >= sessionHist.length) return;
    set({ sessionHistIdx: next });
    void get().switchSession(sessionHist[next], true);
  },
  sessionState: {},
  messages: [],
  turns: [],
  tasks: [],
  artifacts: [],
  productsRefreshTick: 0,
  runningTurnId: null,
  isRunning: false,
  // plan-723-3029 R3：初值 null——只有切回有缓存快照的会话时才由 _sliceToView 置位
  runtimeHintTurnId: null,
  interruptedTurnId: null,
  streamingBuffers: {},
  thinkingBuffers: {},
  usage: null,
  isCompacting: false,
  usageCacheTotals: { inputSum: 0, cachedSum: 0, samples: 0 },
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
  subagentTokens: {},
  subagentMessages: {},
  subagentStreams: {},
  subagentThinking: {},
  pendingSubagents: 0,
  scrollTarget: null,
  queuedInputs: [],
  composerBackfill: null,
  composerBrowserRefs: [],
  lastReasoningEffort: loadLastReasoning(),
  lastModelId: null,
  loading: false,
  sessionLoading: false,
  sessionLoadError: false,
  forkingSessions: {},
  error: null,
  flowError: null,
  hiddenTurnErrors: [],
  mergeProgress: null,
  wsConnected: false,
  /** plan-156-619 S5：主会话 id → 子会话列表（左栏子会话行数据源） */
  subsessionsByParent: {},
  /** plan-156-619 S10：当前会话待处理的后续任务建议（默认无） */
  pendingSuggestion: null,
  /** plan-278-1391: 同路径项目已归档提示（默认无）。 */
  archivedProjectPrompt: null,
  ...createBootstrapActions(set, get),
  ...createNavigationActions(set, get),
  ...createSubmissionActions(set, get),
  ...createRollbackActions(set, get),
  ...createRefreshActions(set, get),
  ...createEventsActions(set, get),
  ...createGlobalEventsActions(set),
}));

chatRuntime.bind(useChatStore);

// plan-20261101-performance：仅保留最近五个非活动热视图；后台执行与待处理输入不淘汰。
const _viewUsedAt = new Map<number, number>();

let _viewClock = 0;

useChatStore.subscribe((state, previous) => {
  if (state.currentSessionId !== previous.currentSessionId && state.currentSessionId != null) {
    _viewUsedAt.set(state.currentSessionId, ++_viewClock);
  }
  if (state.sessionState === previous.sessionState) return;
  // plan-20261216：移除已删除或归档会话的访问记录；正在等待用户、后台子流与尚未落地的尾差不可逐出。
  for (const id of _viewUsedAt.keys())
    if (id !== state.currentSessionId && !state.sessionState[id]) _viewUsedAt.delete(id);
  const cold = Object.entries(state.sessionState).filter(([sid, view]) => Number(sid) !== state.currentSessionId
    && !view.isRunning && !view.pendingSubagents && !view.queuedInputs.length
    && !view.pendingPlan && !view.pendingPlanTurn && !view.isCompacting
    && !pendingQueueOf(Number(sid)).length
    && !Object.keys(view.streamingBuffers).length && !Object.keys(view.thinkingBuffers).length
    && !Object.values(view.pendingStreamDeltas ?? {}).some(Boolean)
    && !Object.values(view.pendingThinkingDeltas ?? {}).some(Boolean)
    && !Object.values(view.subagentStreams ?? {}).some(Boolean)
    && !Object.values(view.subagentThinking ?? {}).some(Boolean));
  if (cold.length <= 5) return;
  cold.sort(([a], [b]) => (_viewUsedAt.get(Number(b)) ?? 0) - (_viewUsedAt.get(Number(a)) ?? 0));
  const next = { ...state.sessionState };
  for (const [sid] of cold.slice(5)) {
    const id = Number(sid);
    delete next[id];
    _viewUsedAt.delete(id);
    clearMessageHistory(id);
  }
  useChatStore.setState({ sessionState: next });
});

// plan-20261103-interactions：两条事件通道和未决清单统一更新索引，当前队列只作视图投影。
usePendingInteractions.subscribe((state, previous) => {
  const current = useChatStore.getState();
  const sid = current.currentSessionId;
  if (sid == null || state.pendingBySession[sid] === previous.pendingBySession[sid]) return;
  const queue = pendingQueueOf(sid);
  const contains = (id: string) => queue.some((item) => item.approvalId === id);
  useChatStore.setState({
    approvalQueue: queue,
    pendingApproval: queue[0] ?? null,
    approvalExplain: current.approvalExplain && contains(current.approvalExplain.approvalId) ? current.approvalExplain : null,
  });
});

export { persistLastReasoning } from "./chat.defaults";
export {
    type RevertFilesOutcome, type UsageDetail, type TodoItem, type RunningToolResult, type ToolImage,
    type QueuedInput, type BrowserRef, type PlanCardInfo, type SubagentMeta, type ApprovalQueueItem,
    type ApprovalExplainState, type SessionSlice, type UsageCacheTotals,
  } from "./chat.models";
export { sessionSliceOf } from "./chat.snapshot";
export { findSession, patchSession, TERMINAL_SUBAGENT_STATUS } from "./chat.lifecycle";
export { type OptimisticPairing, pairOptimisticMessages, mergeRefreshedMessages, mergeHistoryIntoChat } from "./chat.merge";
