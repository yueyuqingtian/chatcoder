import type { RollbackPreviewOut, RollbackResult, GoalOut, SessionOut, TurnOut } from "@chatcoder/shared";
import { del, get, patch, post, postCancel } from "./client.transport";
import {
    type ArchivePurgeResult, type ComposerRefOut, type RollbackParams, type SessionMentionCandidate,
    type TurnCreateBody,
  } from "./client.workspaceTypes";
import { type TaskSuggestionOut } from "./client.timelineTypes";
import { type ForkHistoryOut } from "./client.preview";
import { type BgProcessOut } from "./client.settingsTypes";

import type { WorktreeRemoval } from "../../../frontend/src/core/worktreeReceipt";

const sessionsApi = {

  // ── 会话 ──
  sessionMentionCandidates: (params: { current_session_id?: number; project_id?: number; all_projects?: boolean;
    query?: string; include_archived?: boolean; cursor?: string; limit?: number }, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) q.set(key, String(value));
    return get<{ items: SessionMentionCandidate[]; next_cursor: string | null }>(`/sessions/mention-candidates?${q}`, signal);
  },
  listSessions: (projectId?: number, includeArchived?: boolean,
    options?: { archivedOnly?: boolean; signal?: AbortSignal }) => {
    // 旧服务忽略 archived_only；两个参数同时传，客户端仍按 status 做最终筛选。
    const q = [projectId != null ? `project_id=${projectId}` : "",
      includeArchived || options?.archivedOnly ? "include_archived=true" : "",
      options?.archivedOnly ? "archived_only=true" : ""].filter(Boolean).join("&");
    return get<SessionOut[]>(`/sessions${q ? `?${q}` : ""}`, options?.signal);
  },
  createSession: (data: { project_id: number; title?: string; model_id?: number; permission_mode?: string; approval_mode?: string; reasoning_effort?: string; goal_text?: string }) =>
    post<SessionOut>("/sessions", data),
  getSession: (id: number) => get<SessionOut>(`/sessions/${id}`),
  /** 从主会话开一个侧边会话（子会话）：沿用主会话的项目、模型与模式，之后走同一条 turn 流水线。 */
  createSideSession: (parentId: number) => post<SessionOut>(`/sessions/${parentId}/side-sessions`),
  listSideSessions: (parentId: number) => get<SessionOut[]>(`/sessions/${parentId}/side-sessions`),
  /** plan-156-620：全部未归档执行子会话（一次请求，前端按 side_parent_id 分桶）。
   *  plan-549-2281：子会话的创建与控制已下线，该接口只服务「历史子会话仍然可见可打开」。
   *  保留原因：左栏缩进展示与登录后重建桶都依赖它——替代「每个主会话各请求一次」，
   *  此前上百个并发请求曾拖慢所有接口。 */
  listSubsessionIndex: () => get<SessionOut[]>(`/sessions/subsession-index`),
  /** plan-156-619 S10：取会话当前待处理的后续任务建议（刷新后重建卡片）。 */
  getLatestSuggestion: (sessionId: number) =>
    get<{ suggestion: TaskSuggestionOut | null }>(`/sessions/${sessionId}/suggestions/latest`),
  /** plan-549-2281：接受建议 → 在**当前会话**里开新一轮执行，不再新建子会话。
   *  返回该轮的归属会话与轮次 id，前端据此刷新消息流并接收这一轮的流。 */
  acceptSuggestion: (suggestionId: number) =>
    post<{ session_id: number; turn_id: number }>(`/suggestions/${suggestionId}/accept`),
  /** 取消建议 → 永久不再展示。 */
  dismissSuggestion: (suggestionId: number) =>
    post<{ ok: boolean }>(`/suggestions/${suggestionId}/dismiss`),
  updateSession: (id: number, data: { title?: string; model_id?: number; pinned?: boolean; status?: string; permission_mode?: string; approval_mode?: string; reasoning_effort?: string }) =>
    patch<SessionOut>(`/sessions/${id}`, data),
  /** 删除会话。默认语义 = 归档（可恢复）；permanent=true 走物理删除（plan-282-1441 #4） */
  deleteSession: (id: number, permanent = false) =>
    del<{ ok: boolean }>(`/sessions/${id}${permanent ? "?permanent=true" : ""}`),
  /** plan-20261014-fix4：归档页批量永久删除——项目（含工作树子项目与其下全部会话）与会话一次请求完成；
   *  已不存在的 id 计入 missing 而不报错。POST 自带 10 分钟超时，足够覆盖删除后的空间回收。 */
  purgeArchived: (data: { project_ids: number[]; session_ids: number[] }) =>
    post<ArchivePurgeResult>("/archive/purge", data),
  // ── 目标模式（plan-671）──
  getSessionGoal: (id: number) => get<GoalOut>(`/sessions/${id}/goal`),
  setSessionGoal: (id: number, text: string) => post<GoalOut>(`/sessions/${id}/goal`, { text }),
  cancelSessionGoal: (id: number) => del<GoalOut>(`/sessions/${id}/goal`),
  /** 用户确认目标完成（goal_complete 工具的同义用户路径） */
  completeSessionGoal: (id: number) => del<GoalOut>(`/sessions/${id}/goal?complete=true`),
  forkSession: (id: number, requestId?: string) => post<SessionOut>(`/sessions/${id}/fork`, { request_id: requestId }),
  forkHistory: (id: number) => get<ForkHistoryOut>(`/sessions/${id}/fork-history`),
  /** 停止按钮：中断本会话的一切执行（主代理及子代理、后台子代理、运行中的工作流——暂停保留进度） */
  stopSession: (id: number) => post<{ ok: boolean; turns: number; agent_managers: number; workflows_paused: number; wakeup_cancelled?: number }>(`/sessions/${id}/stop`),
  /** plan-20261020-bgtask：会话名下仍在运行的后台命令（右上角「后台任务」栏的数据源） */
  listBgProcesses: (sessionId: number) => get<{ items: BgProcessOut[] }>(`/sessions/${sessionId}/bg-processes`),
  /** 用户停止一个后台命令：终止进程树，并由服务端把「被用户停止」通知给会话 */
  stopBgProcess: (sessionId: number, shellId: string) =>
    post<{ ok: boolean; stopped: boolean; returncode: number | null }>(
      `/sessions/${sessionId}/bg-processes/${encodeURIComponent(shellId)}/stop`,
    ),
  renameSession: (id: number, title: string) =>
    post<SessionOut>(`/sessions/${id}/rename?title=${encodeURIComponent(title)}`),
  createWorktree: (id: number, branch?: string) =>
    post<{ ok: boolean; path: string; branch: string | null }>(
      `/sessions/${id}/worktree${branch ? `?branch=${encodeURIComponent(branch)}` : ""}`),
  removeWorktree: (id: number) => del<WorktreeRemoval>(`/sessions/${id}/worktree`),

  // ── 轮次（turn）──
  createTurn: (body: TurnCreateBody) => post<TurnOut>("/turns", body),
  /** plan-547: 向运行中的 turn 注入用户消息（下次 LLM 调用前传达，不新开 turn） */
  injectTurnInput: (turnId: number, body: { request_id?: string; content: string; attachments?: Record<string, unknown>[]; model_id?: number; refs?: ComposerRefOut[] }) =>
    post<{ ok: boolean; queued: boolean; error?: string }>(`/turns/${turnId}/inputs`, body),
  listTurns: (sessionId: number, withChangeHint = false) =>
    get<TurnOut[]>("/turns/sessions/" + sessionId + (withChangeHint ? "?with_change_hint=true" : "")),
  cancelTurn: (turnId: number) => postCancel<{ ok: boolean }>(`/turns/${turnId}/cancel?source=main`),
  resumeTurn: (turnId: number) => post<TurnOut>(`/turns/${turnId}/resume`),
  rollbackTurn: (turnId: number, params: RollbackParams = {}) => {
    const qs = new URLSearchParams();
    if (params.restore_to_composer === false) qs.set("restore_to_composer", "false");
    if (params.allow_partial) qs.set("allow_partial", "true");
    if (params.rollback_files === false) qs.set("rollback_files", "false");
    const q = qs.toString() ? `?${qs.toString()}` : "";
    return post<RollbackResult>(`/turns/${turnId}/rollback${q}`);
  },
  rollbackPreview: (turnId: number) => get<RollbackPreviewOut>(`/turns/${turnId}/rollback_preview`),
};

export { sessionsApi };
