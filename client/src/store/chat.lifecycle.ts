import { api } from "../api/client";
import type { SessionOut } from "../api/client";
import { adoptWakeupTurn } from "../utils/wakeupMessages";
import { useWorkflowStore } from "./workflow";
import { chatRuntime } from "./chat.runtime";
import { type ChatState } from "./chat.contracts";
import { type SubagentMeta } from "./chat.models";

/** v37: 全局通道订阅的清理函数（与 App 生命周期绑定） */

/** plan-522-2209: 全局通道「连上 / 重连上」回调的清理函数——用于重建跨会话等待索引 */


/** 工作流状态变化：防抖刷新侧栏的工作流标记；只合并 workflow_state，不覆盖其它运行态字段 */
function scheduleWorkflowSessionRefresh(): void {
  if (chatRuntime._workflowRefreshTimer !== null) return;
  chatRuntime._workflowRefreshTimer = setTimeout(() => {
    chatRuntime._workflowRefreshTimer = null;
    void api
      .listSessions()
      .then((fresh) => {
        const states = new Map(fresh.map((x) => [x.id, x.workflow_state ?? null]));
        chatRuntime.current().setState((s) => ({
          sessions: s.sessions.map((x) => (states.has(x.id) ? { ...x, workflow_state: states.get(x.id) } : x)),
        }));
      })
      .catch(() => { /* 侧栏标记刷新失败不影响主流程 */ });
  }, 400);
}

/** 待唤醒标记（workflow.wakeup）的兜底时长。服务端一定会用 pending=false（或带 turn_id 的接管）收尾，
 *  这里只防事件丢失（断线 / 服务端重启）造成永久忙碌：到时自行清除；本会话的主代理仍在跑时顺延——
 *  服务端等会话空闲才唤醒，此时唤醒本就在等它结束。（plan-20261014-actions-wait） */
const WAKEUP_PENDING_TTL_MS = 60_000;

const _wakeupTtlTimers = new Map<number, ReturnType<typeof setTimeout>>();

/** 置位 / 清除会话的待唤醒标记，并同步兜底定时器。 */
function _setWakeupPending(sessionId: number, pending: boolean): void {
  useWorkflowStore.getState().setWakeupPending(sessionId, pending);
  const prev = _wakeupTtlTimers.get(sessionId);
  if (prev !== undefined) {
    clearTimeout(prev);
    _wakeupTtlTimers.delete(sessionId);
  }
  if (!pending) return;
  const arm = () => {
    _wakeupTtlTimers.set(sessionId, setTimeout(() => {
      _wakeupTtlTimers.delete(sessionId);
      const st = chatRuntime.current().getState();
      if (st.currentSessionId === sessionId && st.isRunning) { arm(); return; }
      useWorkflowStore.getState().setWakeupPending(sessionId, false);
    }, WAKEUP_PENDING_TTL_MS));
  };
  arm();
}

/** 工作流唤醒状态（会话通道）：pending=true 置位；pending=false 清除，带 turn_id 表示唤醒轮已创建
 *  （服务端先于启动该轮广播）——立即接管运行态（同 subagent.wakeup），并把对应的唤醒消息归入该轮，
 *  上一轮与唤醒轮立即合为一轮。先接管、后清除标记：即使两次更新之间渲染一帧，忙碌指示也不会断。 */
function _onWorkflowWakeup(payload: Record<string, unknown>): void {
  const sid = Number(payload.session_id ?? 0);
  if (!sid) return;
  const pending = payload.pending === true;
  const turnId = Number(payload.turn_id ?? 0) || null;
  if (!pending && turnId != null) {
    chatRuntime.current().setState((s) => ({
      ...(sid === s.currentSessionId
        ? { isRunning: true, runningTurnId: s.runningTurnId ?? turnId, messages: adoptWakeupTurn(s.messages, turnId) }
        : {}),
      ...patchSession(s, sid, (x) => setSessionRunning(x, true)),
    }));
  }
  _setWakeupPending(sid, pending);
}

const HEARTBEAT_TIMEOUT = 60_000;

// 60s 无事件超时兜底复位
const _stoppingTurnIds = new Set<number>();

/** v38: 统一的会话运行态变更。
 *
 * `running_started_at` 是侧栏「执行中任务」的排序键（最新开始执行的在上面）。
 * 它必须与 has_running 同步维护，且**运行期间保持首次置位的值不变**——否则每次
 * 事件都刷新时间戳，并发任务又会互相超车。置位时若已有值则沿用（幂等）。
 */
function setSessionRunning(x: SessionOut, running: boolean): SessionOut {
  if (running) {
    return {
      ...x,
      has_running: true,
      running_started_at: x.running_started_at || new Date().toISOString(),
    };
  }
  return { ...x, has_running: false, running_started_at: null };
}

/** 子会话索引请求序号（丢弃过期响应） */


/** plan-156-620：按 id 修补子会话桶里的那一行；不在任何桶里时返回 null（调用方据此跳过 set）。
 *
 * 子会话不在 `sessions` 里（list_sessions 过滤了挂靠会话），此前全部运行态 / 标题事件
 * 都只改 `sessions`，左栏子会话行停在首次拉取时的状态——任务结束后仍一直转圈。 */
function patchSubsessionRow(
  buckets: Record<number, SessionOut[]>,
  sid: number,
  patch: (x: SessionOut) => SessionOut,
): Record<number, SessionOut[]> | null {
  for (const [parentId, list] of Object.entries(buckets)) {
    const idx = list.findIndex((c) => c.id === sid);
    if (idx < 0) continue;
    const next = list.slice();
    next[idx] = patch(list[idx]);
    return { ...buckets, [Number(parentId)]: next };
  }
  return null;
}

/** plan-156-620：按 id 找会话——主会话列表找不到时再查子会话桶。
 *
 * 子会话不在 `sessions` 里（list_sessions 过滤挂靠会话），此前标题栏、输入框（模型 /
 * 执行模式 / 权限模式）、发送逻辑都只查 `sessions`：进入子会话后标题显示「新任务」，
 * 模式与模型回落成默认值，和子会话实际继承的设置不一致。 */
export function findSession(
  s: Pick<ChatState, "sessions" | "subsessionsByParent">,
  id: number | null | undefined,
): SessionOut | undefined {
  if (id == null) return undefined;
  const own = s.sessions.find((x) => x.id === id);
  if (own) return own;
  for (const list of Object.values(s.subsessionsByParent)) {
    const hit = list.find((c) => c.id === id);
    if (hit) return hit;
  }
  return undefined;
}

/** plan-156-620：修补一个会话（主会话列表或子会话桶，哪里有改哪里），返回可直接 set 的局部状态。 */
export function patchSession(
  s: Pick<ChatState, "sessions" | "subsessionsByParent">,
  id: number,
  patch: (x: SessionOut) => SessionOut,
): Partial<Pick<ChatState, "sessions" | "subsessionsByParent">> {
  if (s.sessions.some((x) => x.id === id)) {
    return { sessions: s.sessions.map((x) => (x.id === id ? patch(x) : x)) };
  }
  const buckets = patchSubsessionRow(s.subsessionsByParent, id, patch);
  return buckets ? { subsessionsByParent: buckets } : {};
}

/** turn 终态（含待确认）：子会话行据此摘除转圈。 */
const SUBSESSION_TURN_TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "awaiting_confirmation"]);

/** 子代理终态（plan-20261018-subagent-status-fix）：一旦进入这些状态，任何
 *  「启动 / 进度」类事件都不得把它改回 running——迟到重放的 agent.started 尤其常见
 *  （断线补发）。
 *
 *  plan-20261030-subagent-resume-status：续跑（resume/continue）是合法的「重新开始」，
 *  它广播的 agent.started 带 resumed=true，不走这条「终态不可逆」规则——否则子代理
 *  已在继续输出消息，界面却永远停在红色失败。 */
export const TERMINAL_SUBAGENT_STATUS = new Set(["done", "completed", "failed", "cancelled", "terminated"]);

/** plan-565-2323 G11：轮次**真正结束**的状态。
 *  注意不含 awaiting_confirmation——那一步在等用户确认计划，子代理可能仍在跑。
 *  用途：turn 已结束时，其下 task.status 不可信（历史终态路径漏写子任务终态，重启修复也扫不到），
 *  前端据此不再把残留行当成「运行中」，否则一条脏行就把整个会话锁成 busy（本次事故的直接表现）。 */
const TURN_ENDED_STATUS = new Set(["completed", "failed", "interrupted", "cancelled"]);

/** 子代理的「未结束」状态：这些才会被计入 pendingSubagents。 */
const OPEN_SUBAGENT_STATUS = new Set(["running", "in_progress", "pending"]);

/** plan-20261019-subagent-ghost: 合并服务端子代理列表（以列表为基线重建）。
 *
 * 为什么不能只做增量 merge：主代理每轮结束也会广播 `agent.completed`，旧前端不看 kind
 * 就把它记成「子代理 #N」——这类幽灵条目没有消息、没有归属轮次，却一直留在工具卡上，
 * 点开是一个空白面板。以服务端列表为基线即可把它们清掉。
 * 仅保留本地仍在运行、但列表尚未落库的条目（事件先到、REST 稍后的正常窗口不误删）。
 */
function mergeSubagentMeta(
  prev: Record<number, SubagentMeta>,
  list: Awaited<ReturnType<typeof api.listSessionSubagents>>,
  /** plan-565-2323 G11：本地已知已结束的轮次（用于裁剪列表里已不存在的残留运行条目） */
  endedTurnIds: Set<number> = new Set(),
): Record<number, SubagentMeta> {
  const next: Record<number, SubagentMeta> = {};
  for (const it of list) {
    const p = prev[it.agent_id];
    // 只有在所属轮次是非正常中断/回滚/取消时，残留的开放状态才按 terminated 呈现。
    // 正常 completed 的轮次，后台子代理在正常运行中，绝不能误标记为 terminated。
    const turnAborted = it.turn_status
      ? (it.turn_status === "interrupted" || it.turn_status === "rolled_back" || it.turn_status === "cancelled")
      : (it.turn_id != null && endedTurnIds.has(it.turn_id) && it.turn_status !== "completed");
    const rawStatus = it.status || p?.status || "running";
    const status = turnAborted && OPEN_SUBAGENT_STATUS.has(rawStatus) ? "terminated" : rawStatus;

    // 终态单向不可逆：本地已进入终态（done/failed/cancelled）时，绝不被服务端滞后的开放态
    // （running/in_progress/pending）或误算的 terminated 覆盖回退。
    //
    // plan-20261030-subagent-resume-status：failed **可以**被服务端的开放态纠正。
    // 子代理失败/暂停后可以续跑（resume_subagent / continue_subagent），后端会把
    // agents.status 与 tasks 都改回运行——旧实现把这一律当成「滞后」回退成 failed，
    // 于是子代理在继续输出消息，卡片与面板却永远停在红色失败。
    // done 仍然严格单向（完成就是完成）；cancelled 是用户主动终止，不自动复活。
    const prevStatus = String(p?.status ?? "");
    const serverOpen = OPEN_SUBAGENT_STATUS.has(String(it.status)) && status !== "terminated";
    let finalStatus = status;
    if (prevStatus === "done") finalStatus = "done";
    else if (prevStatus === "running" && it.status === "pending") finalStatus = "running";
    else if (prevStatus === "failed" && serverOpen) finalStatus = "running";

    next[it.agent_id] = {
      name: it.name || p?.name || `子代理 #${it.agent_id}`,
      turnId: it.turn_id ?? p?.turnId ?? null,
      taskId: it.task_id ?? p?.taskId ?? null,
      // plan-156-624：运行中不得把 updated_at 当结束时刻（该值只在启动/进度时推进）
      startedAt: it.created_at ?? p?.startedAt ?? null,
      // plan-20261030-subagent-resume-status：paused 同样要固定「用时」终点——
      // 暂停后可续跑，但这一段的计时已经停了，不能让面板继续按当前时间累加。
      endedAt: (finalStatus === "done" || finalStatus === "failed" || finalStatus === "paused"
        || finalStatus === "cancelled" || finalStatus === "terminated")
        ? (it.updated_at ?? p?.endedAt ?? null)
        : null,
      filesCount: it.files_count ?? p?.filesCount ?? 0,
      tokens: it.token_usage ?? p?.tokens ?? 0,
      workflow: it.workflow ?? p?.workflow ?? null,
      programId: it.workflow?.program_id ?? p?.programId ?? null,
      spawnMessageId: it.spawn_message_id ?? p?.spawnMessageId ?? null,
      messageCount: it.message_count ?? p?.messageCount ?? 0,
      subagentMode: it.subagent_mode ?? p?.subagentMode ?? null,
      subagentRole: it.subagent_role ?? p?.subagentRole ?? null,
      subagentProfileName: it.subagent_profile_name ?? p?.subagentProfileName ?? null,
      status: finalStatus,
      // plan-20261030-subagent-resume-status：续跑成功后旧失败原因必须清掉，
      // 否则卡片与面板还会把上一次的错误原样挂在运行中的条目下面。
      ...(finalStatus === "running" && p?.status !== "running" ? { error: null } : {}),
    };
  }
  for (const [idStr, m] of Object.entries(prev)) {
    const id = Number(idStr);
    if (next[id]) continue;
    // plan-565-2323 G11：所属轮次已结束的本地残留条目直接丢弃，不再「因仍在运行而保留」
    if (m.turnId != null && endedTurnIds.has(m.turnId)) continue;
    // plan-20261030-subagent-resume-status：失败条目在列表里暂时缺席（事件先到、REST 稍后）
    // 时也要保留——续跑刚广播完 agent.started 的窗口里，丢掉它会让卡片直接消失。
    if (m.status === "running" || m.status === "in_progress" || m.status === "failed") next[id] = m;
  }
  return next;
}

/** 运行中的子代理数（用于「等待子代理结束」与会话转圈）。 */
function countPendingSubagents(meta: Record<number, SubagentMeta>): number {
  return Object.values(meta).filter((m) =>
    m.status === "running" || m.status === "in_progress" || m.status === "pending").length;
}

/** 全局通道事件 → 子会话行运行态（置位 / 摘除）；返回 null 表示事件与运行态无关。 */
function subsessionRunningOf(event: string, p: Record<string, unknown>): boolean | null {
  // session.wakeup：子会话里的后台命令跑完也会经邮箱唤醒它自己
  if (event === "turn.started" || event === "subagent.wakeup" || event === "session.wakeup") return true;
  if (event === "turn.updated") {
    if (p.status === "running") return true;
    // 中断没有单独转发到全局通道的事件，靠 turn.updated 的终态摘除转圈
    return typeof p.status === "string" && SUBSESSION_TURN_TERMINAL.has(p.status) ? false : null;
  }
  if (event === "session.completed") return Math.max(0, Number(p.subagent_pending ?? 0)) > 0;
  if (event === "turn.completed" || event === "turn.failed") return false;
  return null;
}

/** 启动/重置心跳计时器：60s 内无任何 WS 事件则强制复位 isRunning */
function _startHeartbeat() {
  if (chatRuntime._heartbeatTimer) clearTimeout(chatRuntime._heartbeatTimer);
  chatRuntime._heartbeatTimer = setTimeout(() => {
    chatRuntime._heartbeatTimer = null;
    const st = chatRuntime.current().getState();
    // plan-723-3029 R3：带 hint（切回会话的复位窗口）时也要跑一次兜底——此时 isRunning 已复位为
    // false，若这里直接 return，refreshTurns() 首次失败后就再没人纠偏（心跳是唯一的自愈点）。
    if (!st.isRunning && st.runtimeHintTurnId == null) return;
    void st.refreshTurns().catch(() => {
      chatRuntime.current().setState({ isRunning: false, runningTurnId: null });
    }).finally(() => {
      if (chatRuntime.current().getState().isRunning) _startHeartbeat();
      // plan-547: 心跳判定 turn 已结束（结束事件丢失场景）后续发排队输入
      else void chatRuntime.current().getState()._drainQueue();
    });
  }, HEARTBEAT_TIMEOUT);
}

/** 清除心跳计时器 */
function _clearHeartbeat() {
  if (chatRuntime._heartbeatTimer) {
    clearTimeout(chatRuntime._heartbeatTimer);
    chatRuntime._heartbeatTimer = null;
  }
}

/** plan-549-2281 复盘：是否还有**别的**会话在运行（当前会话顶层运行态 + 各会话切片）。
 *
 *  心跳是全局单例，只服务当前会话的顶层 `isRunning`。切会话后清理运行态时若不看别的会话，
 *  会把仍在后台跑的会话的兜底心跳一并摘掉——它的结束事件一旦丢失就永久停在「执行中」。
 *  反之，别的会话还在跑时也不该由这里无条件 `_clearHeartbeat()`。 */
function _hasOtherRunningSession(excludeSessionId: number): boolean {
  const st = chatRuntime.current().getState();
  if (st.currentSessionId !== excludeSessionId && st.isRunning) return true;
  for (const [key, slice] of Object.entries(st.sessionState)) {
    const sid = Number(key);
    if (sid === excludeSessionId) continue;
    if (slice?.isRunning) return true;
  }
  return false;
}

export {
    TURN_ENDED_STATUS, _clearHeartbeat, _hasOtherRunningSession, _onWorkflowWakeup, _setWakeupPending,
    _startHeartbeat, _stoppingTurnIds, countPendingSubagents, mergeSubagentMeta, patchSubsessionRow,
    scheduleWorkflowSessionRefresh, setSessionRunning, subsessionRunningOf,
  };
