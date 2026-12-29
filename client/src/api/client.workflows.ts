import { ApiError, del, get, getSettings, patch, PatchNotSent, post, PostNotSent, put } from "./client.transport";
import type {HistoryTemplateSourceGuard} from "../../../frontend/src/core/workflowTemplateReadback";
import { type GlobalSettingsIn, type GlobalSettingsOut, type PendingApprovalsOut, type TerminalOptionsOut } from "./client.settingsTypes";
import {
    type BrowserBookmarkOut, type BrowserHistoryOut, type WorkflowAttemptOut, type WorkflowDriftDiffOut,
    type WorkflowDriftOut, type WorkflowEventOut, type WorkflowPoolOut, type WorkflowProgramOut,
    type WorkflowRunOut, type WorkflowTemplateOut,
  } from "./client.timelineTypes";
import {
    type DesktopRecipe, type DesktopStatus, type RecipeScope, type SubagentProfileDetail,
    type SubagentProfileInput, type SubagentProfileOut,
  } from "./client.providerTypes";

export interface TerminalGateIfMatch {
  program_id: number;
  session_id: number;
  last_seq: number;
  plan_rev: number;
  node_id: number;
}

export type GateDecisionReceipt =
  | { status: "not_sent" }
  | { status: "rejected"; error: ApiError }
  | { status: "unknown"; error: unknown }
  | { status: "responded"; snapshot: WorkflowProgramOut };

const workflowsApi = {

  // ── 全局设置（v2.2: 设置中心持久化统一）──
  getGlobalSettings: (signal?: AbortSignal) => getSettings<GlobalSettingsOut>("/settings/global", signal),

  // ── 工作流 ──
  listWorkflows: (sessionId: number) => get<WorkflowRunOut[]>(`/sessions/${sessionId}/workflows`),
  /** “从预设开始”：以预设骨架生成一个待确认的工作流（编辑后再开始） */
  startWorkflowFromPreset: (sessionId: number, preset: string) =>
    post<WorkflowProgramOut>(`/sessions/${sessionId}/workflows/draft`, { preset }),
  getWorkflow: (programId: number) => get<WorkflowProgramOut>(`/workflows/${programId}`),
  getWorkflowWithTerminalGateActions: (programId: number, signal?: AbortSignal, verifyCurrent?: () => boolean) =>
    get<WorkflowProgramOut>(
      `/workflows/${programId}?include_terminal_gate_actions=1`,
      signal,
      verifyCurrent ? { verifyCurrent } : undefined,
    ),
  getWorkflowTemplateSourceGuard: (programId:number) => get<unknown>(`/workflows/${programId}?include_template_source_guard=1`),
  workflowEvents: (programId: number, afterSeq = 0) =>
    get<WorkflowEventOut[]>(`/workflows/${programId}/events?after_seq=${afterSeq}`),
  /** 续跑前的工作区漂移预览：暂停期间写入范围内被外部改动的文件 */
  /** 续跑前的工作区报告：改动文件与暂停期间 HEAD 的变化（用户提交过） */
  workflowDrift: (programId: number) =>
    get<WorkflowDriftOut>(`/workflows/${programId}/drift`),
  /** 某个改动文件自暂停以来的差异（统一格式）；reason 说明为什么无法展示差异 */
  workflowDriftDiff: (programId: number, path: string) =>
    get<WorkflowDriftDiffOut>(`/workflows/${programId}/drift/diff?path=${encodeURIComponent(path)}`),
  /** 取消运行；reason=adjusted 表示草稿已按新的要求调整，由新计划替代 */
  cancelWorkflowRun: (programId: number, reason: "user" | "adjusted" = "user") =>
    post<WorkflowProgramOut>(`/workflows/${programId}/cancel`, { reason }),
  /** 草稿计划中把某个子工作流的模板换成另一个模板的子工作流（只允许草稿） */
  swapWorkflowFlowTemplate: (programId: number, flowKey: string, template: string, flow: string) =>
    post<WorkflowProgramOut>(
      `/workflows/${programId}/flows/${encodeURIComponent(flowKey)}/template`,
      { template, flow },
    ),
  /** 新建模板：从一个探索步骤起步，在模板编辑器中补全 */
  createWorkflowTemplate: (name: string, description = "") =>
    post<WorkflowTemplateOut>("/workflows/templates", { name, description }),
  /** 运行中的步骤补充说明：经子代理的指令通道，下一次模型调用前送达 */
  addWorkflowNodeNote: (programId: number, flowKey: string, nodeKey: string, content: string) =>
    post<{ ok: boolean }>(
      `/workflows/${programId}/nodes/${encodeURIComponent(flowKey)}/${encodeURIComponent(nodeKey)}/note`,
      { content },
    ),
  /** 节点的尝试历史（时间、模式、结果、原因） */
  workflowNodeAttempts: (programId: number, flowKey: string, nodeKey: string) =>
    get<WorkflowAttemptOut[]>(
      `/workflows/${programId}/nodes/${encodeURIComponent(flowKey)}/${encodeURIComponent(nodeKey)}/attempts`,
    ),
  workflowAction: (
    programId: number,
    action: "start" | "pause" | "resume" | "cancel",
    note?: string,
    acceptDrift = false,
    acceptLocalChanges = false,
    sharedWorkspace = false,
  ) =>
    post<WorkflowProgramOut>(
      `/workflows/${programId}/${action}`,
      action === "resume"
        ? { note: note ?? "", accept_drift: acceptDrift }
        : action === "start"
          ? { accept_local_changes: acceptLocalChanges, shared_workspace: sharedWorkspace }
          : undefined,
    ),
  workflowPool: (signal?: AbortSignal) => get<WorkflowPoolOut>("/workflows/pool", signal),
  listWorkflowTemplates: (signal?: AbortSignal) => get<WorkflowTemplateOut[]>("/workflows/templates", signal),
  saveWorkflowTemplate: (programId: number, name: string, description = "") =>
    post<WorkflowTemplateOut>(`/workflows/${programId}/template`, { name, description }),
  /** Native history only: hold the initiating workbench owner until actual HTTP dispatch. */
  saveWorkflowTemplateCurrent: async (programId:number,name:string,description:string,current:()=>boolean) => {
    try{
      const template=await post<WorkflowTemplateOut>(`/workflows/${programId}/template`,{name,description},current);
      return {sent:true,template} as const;
    }catch(error){
      if(error instanceof PostNotSent)return {sent:false} as const;
      throw error; // A network or HTTP error is not evidence that no write occurred.
    }
  },
  saveWorkflowTemplateGuarded: async (source:HistoryTemplateSourceGuard,name:string,description:string,current:()=>boolean) => {
    try{
      const template=await post<unknown>(`/workflows/${source.program_id}/template`,{
        guarded_template_save:{version:1,source,name,description},
      },current);
      return {sent:true,template} as const;
    }catch(error){
      if(error instanceof PostNotSent)return {sent:false} as const;
      throw error;
    }
  },
  copyWorkflowPreset: (key: string) =>
    post<WorkflowTemplateOut>(`/workflows/templates/${encodeURIComponent(key)}/copy`),
  patchWorkflowTemplate: (
    key: string,
    body: { name?: string; description?: string; enabled?: boolean; plan?: Record<string, unknown> },
  ) => patch<WorkflowTemplateOut>(`/workflows/templates/${encodeURIComponent(key)}`, body),
  /** 编辑器专用：只记录是否取得 PATCH 响应，不把响应体当作持久化凭据。 */
  patchWorkflowTemplateDraft: async (
    key:string,body:{name:string;description:string;plan:Record<string,unknown>},current:()=>boolean,
  )=>{
    try{
      await patch<unknown>(`/workflows/templates/${encodeURIComponent(key)}`,body,current);
      return true;
    }catch(error){
      if(error instanceof PatchNotSent)return false;
      throw error;
    }
  },
  verifyWorkflowTemplateDraft:(verifyCurrent:()=>boolean,signal:AbortSignal)=>
    get<unknown>("/workflows/templates",signal,{verifyCurrent}),
  deleteWorkflowTemplate: (key: string) =>
    del<{ ok: boolean }>(`/workflows/templates/${encodeURIComponent(key)}`),
  decideWorkflowGate: (
    programId: number, flowKey: string, nodeKey: string,
    decision: "approve" | "rework" | "abort" | "include", feedback = "",
  ) =>
    post<WorkflowProgramOut>(
      `/workflows/${programId}/gates/${encodeURIComponent(flowKey)}/${encodeURIComponent(nodeKey)}`,
      feedback ? { decision, feedback } : { decision },
    ),
  decideWorkflowGateManual: async (
    programId: number,
    flowKey: string,
    nodeKey: string,
    body: {
      decision: "approve" | "rework" | "abort" | "include";
      feedback?: string;
      terminal_gate_if_match?: TerminalGateIfMatch;
    },
    beforeSend?: () => boolean,
  ): Promise<GateDecisionReceipt> => {
    try {
      const snapshot = await post<WorkflowProgramOut>(
        `/workflows/${programId}/gates/${encodeURIComponent(flowKey)}/${encodeURIComponent(nodeKey)}`,
        body,
        beforeSend,
        "error",
      );
      return { status: "responded", snapshot };
    } catch (error) {
      if (error instanceof PostNotSent) return { status: "not_sent" };
      if (error instanceof ApiError) return { status: "rejected", error };
      return { status: "unknown", error };
    }
  },
  /** 重试失败的节点：checkpoint 从断点继续，fresh 从头重做该步骤；其它已完成的步骤保持不动 */
  retryWorkflowNode: (
    programId: number, flowKey: string, nodeKey: string, mode: "checkpoint" | "fresh",
  ) =>
    post<WorkflowProgramOut>(
      `/workflows/${programId}/nodes/${encodeURIComponent(flowKey)}/${encodeURIComponent(nodeKey)}/retry`,
      { mode },
    ),
  setGlobalSettings: (data: Partial<GlobalSettingsIn>) => put<GlobalSettingsOut>("/settings/global", data),
  // plan-549-2281 复盘清理：getRuntimeLimits 已删除——前端从未消费（左栏「运行中」走
  // SessionOut.has_running），/runtime/limits 仅保留给后端诊断与测试。
  /** plan-522-2209：当前全部未决审批 / 提问的轻量摘要。
   *  全局通道在断线重连与页面重载后会丢事件，靠这个接口重建跨会话等待索引。 */
  getPendingApprovals: () => get<PendingApprovalsOut>("/approvals/pending"),
  /** 问题7/8: 终端 Shell 存在性探测 + 候选等宽字体 */
  getTerminalOptions: (signal?: AbortSignal) => getSettings<TerminalOptionsOut>("/settings/terminal/options", signal),

  // ── 电脑操控（plan-334-1661）──
  getDesktopStatus: (signal?:AbortSignal) => get<DesktopStatus>("/desktop/status",signal),
  /** 主动拉起内核并取回环境信息（设置页「立即检测」） */
  probeDesktop: () => post<{ ok: boolean; info: Record<string, unknown>; calib?: Record<string, unknown> }>("/desktop/probe", {}),
  listDesktopRecipes: (keyword = "",signal?:AbortSignal) =>
    get<{ count: number; items: DesktopRecipe[] }>(
      `/desktop/recipes${keyword ? `?keyword=${encodeURIComponent(keyword)}` : ""}`,signal,
    ),
  createDesktopRecipe: (data: {
    app_name: string; intent: string; principle: string; pitfalls?: string; scope?: RecipeScope;
  }) => post<{ created: boolean; item: DesktopRecipe }>("/desktop/recipes", data),
  updateDesktopRecipe: (
    id: number,
    data: { app_name?: string; intent?: string; principle?: string; pitfalls?: string; scope?: RecipeScope },
  ) => put<{ item: DesktopRecipe }>(`/desktop/recipes/${id}`, data),
  deleteDesktopRecipes: (ids: number[]) =>
    post<{ deleted: number }>("/desktop/recipes/delete", { ids }),
  deleteAllDesktopRecipes: () => del<{ deleted: number }>("/desktop/recipes"),
  exportDesktopRecipes: () => get<{ version: number; count: number; items: DesktopRecipe[] }>(
    "/desktop/recipes/export",
  ),
  importDesktopRecipes: (payload: { items: unknown[] }) =>
    post<{ created: number; updated: number; skipped: number }>("/desktop/recipes/import", payload),

  // ── 子代理类型（v2.2: 对齐 zcode 3.13）──
  listSubagents: (signal?:AbortSignal) => get<SubagentProfileOut[]>("/subagents", signal),
  getSubagent: (id: number,signal?:AbortSignal) => get<SubagentProfileDetail>(`/subagents/${id}`,signal),
  createSubagent: (data: SubagentProfileInput & { name: string }) =>
    post<SubagentProfileDetail>("/subagents", data),
  updateSubagent: (id: number, data: SubagentProfileInput) =>
    patch<SubagentProfileOut>(`/subagents/${id}`, data),
  deleteSubagent: (id: number) => del<{ ok: boolean }>(`/subagents/${id}`),

  // ── 内置浏览器持久化（跨会话共享书签与历史，plan-771-3177）──
  listBrowserBookmarks: (q?: string, folder?: string) => {
    const p = new URLSearchParams();
    if (q) p.set("q", q);
    if (folder !== undefined) p.set("folder", folder);
    const qs = p.toString();
    return get<{ items: BrowserBookmarkOut[]; total: number; folders: string[] }>(`/browser/bookmarks${qs ? `?${qs}` : ""}`);
  },
  saveBrowserBookmark: (body: { url: string; title?: string; folder?: string; favicon_url?: string | null; sort_order?: number }) =>
    post<{ created: boolean; item: BrowserBookmarkOut }>("/browser/bookmarks", body),
  updateBrowserBookmark: (id: number, body: { title?: string; url?: string; folder?: string; favicon_url?: string | null; sort_order?: number }) =>
    patch<{ item: BrowserBookmarkOut }>(`/browser/bookmarks/${id}`, body),
  deleteBrowserBookmark: (id: number) =>
    del<{ ok: boolean }>(`/browser/bookmarks/${id}`),
  exportBrowserBookmarks: () =>
    get<{ version: number; items: BrowserBookmarkOut[] }>("/browser/bookmarks/export"),
  importBrowserBookmarks: (items: unknown[]) =>
    post<{ imported: number }>("/browser/bookmarks/import", { items }),
  listBrowserHistory: (q?: string, limit = 50) => {
    const p = new URLSearchParams({ limit: String(limit) });
    if (q) p.set("q", q);
    return get<{ items: BrowserHistoryOut[]; total: number }>(`/browser/history?${p.toString()}`);
  },
  recordBrowserHistory: (body: { url: string; title?: string; favicon_url?: string | null }) =>
    post<{ ok: boolean; ignored: boolean; item: BrowserHistoryOut | null }>("/browser/history", body),
  deleteBrowserHistoryItem: (id: number) =>
    del<{ ok: boolean }>(`/browser/history/${id}`),
  clearBrowserHistory: (days?: number) =>
    del<{ ok: boolean; deleted: number }>(`/browser/history${days ? `?days=${days}` : ""}`),
};

export { workflowsApi };
