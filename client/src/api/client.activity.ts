import type {
    ArtifactOut, CompactionIndexOut, ConfigProfileOut, CronValidateOut, ExecPolicyRuleOut, HookConfigOut,
    MemoryEntryOut, MessageOut, ScheduledMissedPolicy, ScheduledTaskOut, TaskOut, TurnSnapshotOut,
  } from "@chatcoder/shared";
import { del, get, getSettings, patch, post } from "./client.transport";
import {
    type MessagePage, type MessageSearch, type SessionOutline, type UsageRecordsOut, type UsageStatsOut,
    type WorkflowNodeBrief,
  } from "./client.timelineTypes";
import { type AuditLogOut, type PermissionProfileOut } from "./client.workspaceTypes";
import { type ExecPolicyToolInfo } from "./client.providerTypes";

export interface CompactOriginal {
  id:number; message_id:number; session_id:number; turn_id:number|null; compaction_id:string;
  sender_type:string; msg_type:string; text:string; tool_name:string; file_paths:string;
  char_offset:number; total_chars:number; next_char_offset?:number|null; truncated:boolean;
}
export type CompactPage={items:CompactOriginal[];total:number;page:number;page_size:number;total_pages:number};
const activityApi = {

  // ── 会话数据查询 ──
  listSessionMessages: (sessionId: number, threadId?: number) =>
    get<MessageOut[]>(`/turns/sessions/${sessionId}/messages${threadId != null ? `?thread_id=${threadId}` : ""}`),
  messagePage: (sessionId: number, options: { thread_id?: number; before_id?: number; after_id?: number; around_id?: number; turn_id?: number; limit?: number } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams(Object.entries(options).filter(([, value]) => value != null).map(([key, value]) => [key, String(value)]));
    return get<MessagePage>(`/turns/sessions/${sessionId}/messages/page?${params}`, signal);
  },
  searchMessages: (sessionId: number, q: string, threadId?: number, signal?: AbortSignal, beforeId?: number) =>
    get<MessageSearch>(`/turns/sessions/${sessionId}/messages/search?${new URLSearchParams({ q,
      ...(threadId != null ? { thread_id: String(threadId) } : {}), ...(beforeId != null ? { before_id: String(beforeId) } : {}) })}`, signal),
  sessionOutline: (sessionId: number, threadId?: number, signal?: AbortSignal) =>
    get<SessionOutline>(`/turns/sessions/${sessionId}/outline${threadId != null ? `?thread_id=${threadId}` : ""}`, signal),
  // v30.1: 压缩块索引 / 原文还原（AI 与前端按索引查看压缩前会话）
  listCompactions: (sessionId: number) =>
    get<CompactionIndexOut[]>(`/sessions/${sessionId}/compactions`),
  getCompactedMessages: (sessionId: number, compactionId: string) =>
    get<MessageOut[]>(`/sessions/${sessionId}/compactions/${encodeURIComponent(compactionId)}/messages`),
  compactPage: (sid:number,cid:string,filters:Record<string,number|string>,signal:AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k,v] of Object.entries(filters)) if (v!=="") qs.set(k,String(v));
    return get<CompactPage>(`/sessions/${sid}/compactions/${encodeURIComponent(cid)}/messages?${qs}`,signal,"refresh",
      {timeoutMs:60_000,maxRetries:0});
  },
  compactNow:(sid:number,current:()=>boolean)=>post<{ok:boolean;post_compact_tokens:number;summary_message_id:number;context_window:number}>(
    `/sessions/${sid}/compact`,{},current,"error"),
  restoreCompaction: (sessionId: number, compactionId: string) =>
    post<{ ok: boolean; restored_messages: number }>(`/sessions/${sessionId}/compactions/${encodeURIComponent(compactionId)}/restore`),
  // v19: 会话子代理列表（消息流卡片重建）
  listSessionSubagents: (sessionId: number) =>
    get<Array<{
      agent_id: number; name: string; turn_id: number | null; task_id: number | null;
      task_title: string | null; status: string;
      subagent_mode?: string | null; subagent_role?: string | null;
      subagent_profile_name?: string | null;
      /** v36 (plan-321-1600 M2): 面板头部“用时 / 文件数 / 用量”展示字段 */
      created_at?: string | null; updated_at?: string | null;
      token_usage?: number; files_count?: number;
      /** 工作流节点的子代理：节点信息（普通子代理为空） */
      workflow?: WorkflowNodeBrief | null;
      /** 派发时刻 = 该子代理线程 id 最小的一条消息（主代理派发给它、sender_type=user 的任务消息）。
       *  plan-723-3029：后端 listSessionSubagents 已统一按线程 min(message.id) 下发（turns.py），
       *  不再只对工作流节点生效——工作流节点卡据此定位创建位置，子代理面板也用它补回
       *  被首屏尾锚定窗口裁掉的派发消息；线程无消息时为 null。 */
      spawn_message_id?: number | null;
      /** plan-20261019-subagent-ghost: 线程消息数（0 且无任务、非运行中 = 幽灵条目） */
      message_count?: number;
      /** plan-565-2323 G11：所属轮次状态——turn 已终态时该子代理不再计入「运行中」，
       *  用于兜底库里残留的 in_progress 行把会话锁死（后端 turns.py 一并下发） */
      turn_status?: string | null;
    }>>(`/turns/sessions/${sessionId}/subagents`),
  /** plan-565-2323 G8：取消单个子代理（右面板终止按钮、模型侧 cancel_subagent 同源）。
   *  返回 cancelled / not_running / not_found，均为正常结果，不抛错。 */
  cancelSessionSubagent: (sessionId: number, agentId: number) =>
    post<{ result: string }>(`/turns/sessions/${sessionId}/subagents/${agentId}/cancel`, {}),
  listSessionTasks: (sessionId: number) => get<TaskOut[]>(`/turns/sessions/${sessionId}/tasks`),
  /** v38 (plan-482): 确认/取消方案文档（不再涉及 group/steps）。 */
  confirmPlanTurn: (turnId: number, data: { accepted: boolean }) =>
    post<{ ok: boolean; mode?:string; permission_mode?: string|null }>(`/turns/${turnId}/plan/confirm`, data),
  retryTask: (turnId: number, taskId: number) =>
    post<{ ok: boolean }>(`/turns/${turnId}/tasks/${taskId}/retry`, {}),
  listSessionArtifacts: (sessionId: number) => get<ArtifactOut[]>(`/turns/sessions/${sessionId}/artifacts`),
  /** 摘要面板「产物」：本会话写过且现在仍存在的文件（与变更卡片同一口径，删除的不算） */
  listSessionProducts: (sessionId: number) => get<{ files: string[] }>(`/turns/sessions/${sessionId}/products`),
  listSessionSnapshots: (sessionId: number) => get<TurnSnapshotOut[]>(`/turns/sessions/${sessionId}/snapshots`),
  listSessionAudit: (sessionId: number) => get<AuditLogOut[]>(`/turns/sessions/${sessionId}/audit`),
  getSessionUsage: (sessionId: number) => get<{
    total: number; context_window: number; message_count: number;
    input: number; cached_input: number; output: number; reasoning_output: number;
    agent_name: string;
    source?: string;  // v1.1: api_last=最后一次 API 真实占用 / est=本地估算
  }>(`/turns/sessions/${sessionId}/usage`),
  // plan-20261216-qa-onboarding：首页只消费每日合计；旧服务忽略 view 时仍读取同一个 daily_all。
  getHomeActivity: (signal?: AbortSignal) =>
    getSettings<Pick<UsageStatsOut, "daily_all">>("/usage/stats?days=371&view=activity", signal),
  getUsageStats: (params?: { start?: string; end?: string; days?: number; provider?: string }, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (params?.start) q.set("start", params.start);
    if (params?.end) q.set("end", params.end);
    if (params?.days) q.set("days", String(params.days));
    // plan-308-1542 需求6：按供应商筛选
    if (params?.provider) q.set("provider", params.provider);
    const qs = q.toString();
    return getSettings<UsageStatsOut>(`/usage/stats${qs ? `?${qs}` : ""}`, signal);
  },
  /** plan-20261021-usage-update：调用记录（分页，默认每页 20 条），区间 / 供应商口径同 getUsageStats */
  getUsageRecords: (params?: { start?: string; end?: string; days?: number; provider?: string; page?: number; page_size?: number }, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (params?.start) q.set("start", params.start);
    if (params?.end) q.set("end", params.end);
    if (params?.days) q.set("days", String(params.days));
    if (params?.provider) q.set("provider", params.provider);
    if (params?.page) q.set("page", String(params.page));
    if (params?.page_size) q.set("page_size", String(params.page_size));
    const qs = q.toString();
    return getSettings<UsageRecordsOut>(`/usage/records${qs ? `?${qs}` : ""}`, signal);
  },

  // ── 定时任务（plan-230-1144 M1.1：调度器落地）──
  listScheduledTasks: () => get<ScheduledTaskOut[]>("/scheduled-tasks"),
  createScheduledTask: (data: { session_id: number; name: string; cron: string; prompt: string; missed_policy?: ScheduledMissedPolicy }) =>
    post<ScheduledTaskOut>("/scheduled-tasks", data),
  updateScheduledTask: (id: number, data: { name?: string; cron?: string; prompt?: string; enabled?: boolean; missed_policy?: ScheduledMissedPolicy }) =>
    patch<ScheduledTaskOut>(`/scheduled-tasks/${id}`, data),
  deleteScheduledTask: (id: number) => del<{ ok: boolean }>(`/scheduled-tasks/${id}`),
  /** 立即试跑一次（不影响既有排程） */
  runScheduledTask: (id: number) => post<{ ok: boolean; task_id: number; triggered_at: string }>(`/scheduled-tasks/${id}/run`, {}),
  /** 预览接下来 N 次触发时刻 */
  previewScheduledTask: (id: number, count = 5) =>
    get<{ cron: string; next_runs: string[] }>(`/scheduled-tasks/${id}/preview?count=${count}`),
  /** 表单实时校验 cron */
  validateCron: (cron: string) =>
    get<CronValidateOut>(`/scheduled-tasks/meta/validate?cron=${encodeURIComponent(cron)}`),

  // ── 权限模式（plan-230-1144 M2：白名单+提示词外置，支持自定义模式）──
  listPermissionProfiles: (signal?: AbortSignal) => get<PermissionProfileOut[]>("/permission-profiles",signal),
  upsertPermissionProfile: (data: {
    name: string; display_name?: string; kind?: string;
    description?: string; tools?: string[]; hint?: string;
  }) => post<PermissionProfileOut>("/permission-profiles", data),
  deletePermissionProfile: (name: string) => del<{ ok: boolean }>(`/permission-profiles/${encodeURIComponent(name)}`),

  // ── 配置 profile ──
  listProfiles: (projectId?: number) =>
    get<ConfigProfileOut[]>(`/profiles${projectId ? `?project_id=${projectId}` : ""}`),
  createProfile: (data: { name: string; scope?: string; project_id?: number; data?: Record<string, unknown> }) =>
    post<ConfigProfileOut>("/profiles", data),
  updateProfile: (id: number, data: { data?: Record<string, unknown>; is_active?: boolean }) =>
    patch<ConfigProfileOut>(`/profiles/${id}`, data),
  deleteProfile: (id: number) => del<{ ok: boolean }>(`/profiles/${id}`),
  switchSessionProfile: (sessionId: number, profileId: number) =>
    post<{ ok: boolean; profile_id: number }>(`/profiles/sessions/${sessionId}/profile?profile_id=${profileId}`),

  // ── 执行策略 ──
  listExecPolicyRules: (signal?: AbortSignal) => get<ExecPolicyRuleOut[]>("/exec-policy",signal),
  updateExecPolicyRule: (id:number,data:import("../../../frontend/src/core/policy").Replacement) =>
    patch<ExecPolicyRuleOut>(`/exec-policy/${id}`,data),
  listExecPolicyTools: (signal?: AbortSignal) => get<ExecPolicyToolInfo[]>("/exec-policy/tools",signal),
  createExecPolicyRule: (data: { session_id?: number; command_pattern: string; decision: string; justification?: string; tool_name?: string }) =>
    post<ExecPolicyRuleOut>("/exec-policy", data),
  deleteExecPolicyRule: (id: number) => del<{ ok: boolean }>(`/exec-policy/${id}`),

  // ── 钩子 ──
  listHooks: (signal?: AbortSignal) => get<HookConfigOut[]>("/hooks", signal),
  /** S12（plan-41-197）：command=执行脚本；prompt=向 AI 注入提示词（二选一） */
  createHook: (data: {
    event: string; command?: string; matcher?: string; enabled?: boolean;
    hook_type?: "command" | "prompt"; prompt?: string;
  }) => post<HookConfigOut>("/hooks", data),
  updateHook: (id: number, data: {
    event?: string; command?: string; matcher?: string; enabled?: boolean;
    hook_type?: "command" | "prompt"; prompt?: string;
  }) => patch<HookConfigOut>(`/hooks/${id}`, data),
  deleteHook: (id: number) => del<{ ok: boolean }>(`/hooks/${id}`),

  // ── 记忆 ──
  // plan-230-1144 M4.1: 三层化——可按 scope/project 过滤、可提升作用域
  listMemories: (opts?: { sessionId?: number; scope?: string; projectId?: number; includeCandidate?: boolean; q?: string }, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (opts?.q) q.set("q", opts.q);
    if (opts?.sessionId != null) q.set("session_id", String(opts.sessionId));
    if (opts?.scope) q.set("scope", opts.scope);
    if (opts?.projectId != null) q.set("project_id", String(opts.projectId));
    if (opts?.includeCandidate === false) q.set("include_candidate", "false");
    const qs = q.toString();
    return get<MemoryEntryOut[]>(`/memories${qs ? `?${qs}` : ""}`, signal);
  },
  /** plan-memory-fix：各作用域总数（与列表筛选无关） */
  countMemories: (includeCandidate = true, signal?: AbortSignal) =>
    get<{ all: number; global: number; project: number; session: number }>(
      `/memories/counts${includeCandidate ? "" : "?include_candidate=false"}`, signal),
  deleteMemory: (id: number) => del<{ ok: boolean }>(`/memories/${id}`),
  /** S8（plan-41-197）：编辑记忆文本/类型（编辑即人工确认，候选标记清除） */
  updateMemory: (id: number, data: { text?: string; kind?: string }) =>
    patch<{ ok: boolean }>(`/memories/${id}`, data),
  /** 提升/降级记忆作用域（session ↔ project ↔ global） */
  promoteMemory: (id: number, targetScope: "session" | "project" | "global", projectId?: number) =>
    post<{ ok: boolean }>(`/memories/${id}/promote`, { target_scope: targetScope, project_id: projectId }),
  consolidateMemories: (sessionId: number, projectId: number) =>
    post<{ ok: boolean; path: string; entries: number }>(`/memories/consolidate?session_id=${sessionId}&project_id=${projectId}`),
};

export { activityApi };
