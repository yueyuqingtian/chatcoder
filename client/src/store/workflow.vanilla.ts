/** 工作流状态（设计 §7.9）：会话内程序列表、程序快照与右侧面板当前聚焦的程序。
 *
 * 数据以服务端快照为准：事件只作为“该刷新了”的信号，按程序去抖后重新拉取快照，
 * 因此断线重连、乱序与重复事件都不会让界面偏离数据库。
 */
import { createStore } from "zustand/vanilla";
import { sameWorkflow, workflowOlder, workflowReads } from "../../../frontend/src/core/workflowReads";
import { acceptsDraft, acceptsSavedTemplate } from "../../../frontend/src/core/workflowDrafts";
import { displayedWorkflowGraph,guardedTemplateCandidate,guardedTemplateReceipt,workbookHistoryTemplateWrites,
  type HistoryTemplateMode,type HistoryTemplateScope,type HistoryTemplateProof } from "../../../frontend/src/core/workflowTemplateReadback";
import {
  ApiError,
  api,
  type WorkflowDriftDiffOut,
  type WorkflowDriftOut,
  type WorkflowPoolOut,
  type WorkflowProgramOut,
  type WorkflowRunOut,
  type WorkflowTemplateOut,
} from "../api/client";
import type { TerminalGateIfMatch } from "../api/client.workflows";

export type GateSubmitResult =
  | { status: "busy" }
  | { status: "not_sent" }
  | { status: "rejected"; statusCode: number; code?: string; message: string }
  | { status: "unknown"; message: string }
  | { status: "responded"; snapshot: WorkflowProgramOut };

export type WorkflowAction = "start" | "pause" | "resume" | "cancel";
/** approve 采纳 / 保留；rework 再试或再返工；abort 中止；include 把越界改动的文件纳入本步骤范围 */
export type GateDecision = "approve" | "rework" | "abort" | "include";

// 「后台活动」口径（纯函数）放在 workflowBusy.ts 便于单测；这里统一再导出，各处仍从本模块引用
export { sessionWorkflowRunning, sessionWorkflowBusy, selectSessionWorkflowBusy, latestWorkflowEndMs } from "./workflowBusy";

const ACTION_LABEL: Record<WorkflowAction, string> = {
  start: "开始执行", pause: "暂停", resume: "继续", cancel: "取消",
};

export interface WorkflowState {
  /** 会话 id → 程序列表（摘要；每次写入快照时同步其中的对应行） */
  bySession: Record<number, WorkflowRunOut[]>;
  /** 会话 id → 服务端正要唤醒主代理送达工作流通知（只记 true 的会话；见 workflow.wakeup 事件）。
   *  程序进入终态到唤醒轮启动之间没有运行中的程序也没有运行中的 turn，此标记把这段空档接上，
   *  各处「执行中」指示不再回到空闲（plan-20261014-actions-wait）。 */
  wakeupPending: Record<number, boolean>;
  setWakeupPending: (sessionId: number, pending: boolean) => void;
  /** 程序 id → 程序快照（含子工作流与节点） */
  snapshots: Record<number, WorkflowProgramOut>;
  /** 正在执行动作的程序 id，用于按钮禁用 */
  busy: Record<number, boolean>;
  /** 右侧面板当前聚焦的程序（null = 显示列表） */
  focusId: number | null;
  /** 续跑前的工作区报告：外部改动的文件与 HEAD 变化；等待用户确认（null = 无待确认项） */
  drift: { owner: WorkflowRunOut; programId: number; files: string[]; head: WorkflowDriftOut["head"] } | null;
  /** 漂移弹层里正在查看的文件差异 */
  driftDiff: { path: string; data: WorkflowDriftDiffOut | null; loading: boolean } | null;
  /** 续跑 / 重试被模型可达性预检拦下时的提示（按程序记录，下一次成功的操作时清除） */
  notices: Record<number, string>;
  /** 草稿计划换模板后未通过校验的诊断（按程序记录） */
  planErrors: Record<number, Array<{ message: string; suggestion?: string | null }>>;
  /** 开始执行前主工作区有未提交改动：需用户确认（独立工作树看不到这些改动） */
  localChanges: { owner: WorkflowRunOut; programId: number; files: string[] } | null;
  error: string | null;
  /** 全局并发池占用（右侧面板与设置页共用） */
  pool: WorkflowPoolOut | null;
  /** 模板清单：null 表示尚未加载 */
  templates: WorkflowTemplateOut[] | null;
  loadPool: (refresh?: boolean) => Promise<void>;
  loadTemplates: (refresh?: boolean) => Promise<void>;
  templateError: string | null;
  saveTemplate: (programId: number, name: string, description?: string) => Promise<WorkflowTemplateOut | null>;
  historyTemplateStatus: (scope:HistoryTemplateScope) => HistoryTemplateProof|null;
  onHistoryTemplateChange: (scope:HistoryTemplateScope,read:()=>void) => ()=>void;
  saveHistoryTemplate: (scope:HistoryTemplateScope,name:string,description:string,mode:HistoryTemplateMode,current:()=>boolean,shownGraph?:string|null) => Promise<HistoryTemplateProof|null>;
  recheckHistoryTemplate: (scope:HistoryTemplateScope,current:()=>boolean) => Promise<HistoryTemplateProof|null>;
  copyPreset: (key: string) => Promise<WorkflowTemplateOut | null>;
  patchTemplate: (key: string, body: { name?: string; description?: string; enabled?: boolean }) => Promise<void>;
  deleteTemplate: (key: string) => Promise<void>;
  focus: (programId: number | null) => void;
  loadSession: (sessionId: number, refresh?: boolean) => Promise<void>;
  loadProgram: (programId: number, refresh?: boolean, ownerId?: number) => Promise<void>;
  act: (programId: number, action: WorkflowAction, note?: string, acceptDrift?: boolean) => Promise<void>;
  startProgram: (programId: number, acceptLocalChanges?: boolean, sharedWorkspace?: boolean) => Promise<void>;
  /** 主工作区有未提交改动时的确认：仍然开始（独立工作树）或改用共享工作区 */
  confirmLocalChanges: (sharedWorkspace: boolean) => Promise<void>;
  cancelLocalChanges: () => void;
  /** 继续：先预览工作区漂移，有改动则转入确认，无改动直接续跑 */
  requestResume: (programId: number) => Promise<void>;
  confirmDrift: () => Promise<void>;
  cancelDrift: () => void;
  decideGate: (
    programId: number, flowKey: string, nodeKey: string, decision: GateDecision, feedback?: string,
  ) => Promise<void>;
  readTerminalGateProgram: (
    programId: number, signal?: AbortSignal, verifyCurrent?: () => boolean,
  ) => Promise<WorkflowProgramOut>;
  acceptProgramSnapshot: (snap: WorkflowProgramOut, id: number, ownerId?: number, read?: boolean) => boolean;
  decideGateManual: (
    programId: number,
    flowKey: string,
    nodeKey: string,
    body: { decision: GateDecision; feedback?: string; terminal_gate_if_match?: TerminalGateIfMatch },
    beforeSend?: () => boolean,
  ) => Promise<GateSubmitResult>;
  /** 失败节点的重试：checkpoint 从断点继续，fresh 从头重做该步骤 */
  retryNode: (programId: number, flowKey: string, nodeKey: string, mode: "checkpoint" | "fresh") => Promise<void>;
  /** 草稿计划的“调整”：把要求发给主代理，成功后取消旧草稿（标记为已调整） */
  adjustDraft: (programId: number, text: string) => Promise<boolean>;
  /** 草稿计划中替换某个子工作流的模板（A → B） */
  swapTemplate: (programId: number, flowKey: string, template: string, flow: string) => Promise<void>;
  /** 新建模板（从一个探索步骤起步），返回新模板 */
  createTemplate: (name: string) => Promise<WorkflowTemplateOut | null>;
  /** 从预设骨架开始：生成待确认的工作流并聚焦到它 */
  startFromPreset: (sessionId: number, preset: string, current?: () => boolean) => Promise<number | null>;
  openDriftDiff: (path: string) => Promise<void>;
  closeDriftDiff: () => void;
  applyEvent: (payload: Record<string, unknown>) => void;
  clearError: () => void;
}

export function createWorkflowState(
  postAdjustment:(sid:number,text:string,unchanged:()=>boolean)=>Promise<boolean>,
  active:(sid:number)=>boolean=()=>true,
  workbench?:object,
  terminalGateActions=false,
) {
const history=workbench?workbookHistoryTemplateWrites(workbench):undefined;
const _reloadTimers = new Map<number, number>();

/** 同一程序的连续事件在 250ms 内合并为一次快照刷新 */
function scheduleReload(programId: number, reload: () => void) {
  const prev = _reloadTimers.get(programId);
  if (prev !== undefined) window.clearTimeout(prev);
  _reloadTimers.set(programId, window.setTimeout(() => {
    _reloadTimers.delete(programId);
    reload();
  }, 250));
}

const errorText = (action: string, e: unknown) =>
  `${action}失败：${e instanceof Error ? e.message : String(e)}`;

return createStore<WorkflowState>((set, get) => {
  // 用户连续点击、切换面板再返回，也不能把一次写入当作两次。
  const drafts = new Set<number>();
  const saving = new Set<number>();
  let readingTemplates: Promise<void> | undefined;
  const sessions = workflowReads();
  const programs = workflowReads();
  const pool = workflowReads();
  const invalid = "工作流状态已变化或回执与操作不符，请先返回列表核对。";
  const currentRun = (id: number) => get().snapshots[id]?.run;
  const templateReadback=(scope:HistoryTemplateScope,guard:()=>boolean,shownGraph?:string|null)=>({
    source:()=>api.getWorkflow(scope.runId),
    catalog:()=>api.listWorkflowTemplates(),
    current:()=>guard()&&active(scope.sessionId)&&currentRun(scope.runId)?.session_id===scope.sessionId,
    ownsSource:(row:Record<string,unknown>)=>{
      const known=currentRun(scope.runId);
      return !!known&&known.session_id===scope.sessionId&&
        (["status","last_seq","plan_rev","updated_at"] as const).every(k=>known[k]===row[k])&&
        (shownGraph===undefined||(shownGraph!==null&&displayedWorkflowGraph(row.graph)===shownGraph));
    },
  });
  const begin = (id: number) => {
    const state = get();
    if (state.busy[id] || state.localChanges?.programId === id || state.drift?.programId === id) return false;
    set((s) => ({ busy: { ...s.busy, [id]: true } }));
    return true;
  };
  const finish = (id: number) => set((s) => {
    return { busy: { ...s.busy, [id]: false } };
  });

  /** 以显式目标核对回执，不按服务端返回的 ID 将数据写到另一会话。 */
  const commit = (snap: WorkflowProgramOut, id: number, ownerId?: number, read = false) => {
    const previous = currentRun(id);
    const sid = ownerId ?? previous?.session_id ?? snap?.run?.session_id;
    if (!Number.isSafeInteger(sid) || sid <= 0 || !acceptsDraft(snap, sid) ||
        snap.run.id !== id || (previous && previous.session_id !== sid)) throw new Error(invalid);
    const list = get().bySession[sid];
    const listed = list?.find(r => r.id === id);
    if ((previous && workflowOlder(snap.run, previous)) || (listed && workflowOlder(snap.run, listed))) return;
    if (!read) programs.supersede(id);
    const nodes = snap.flows.flatMap((f) => f.nodes);
    const progress = {
      done: nodes.filter((n) => n.status === "done" || n.status === "skipped").length,
      total: nodes.length,
    };
    set((s) => ({
      snapshots: { ...s.snapshots, [snap.run.id]: snap },
      bySession: listed && list
        ? { ...s.bySession, [sid]: list.map((r) => (r.id === snap.run.id ? { ...snap.run, progress } : r)) }
        : s.bySession,
      error: read && !s.error?.startsWith("加载工作流失败") ? s.error : null,
    }));
    if (!listed) void get().loadSession(sid, !read);
  };

  const runAction = async (programId: number, label: string, task: () => Promise<WorkflowProgramOut>) => {
    if (!begin(programId)) return;
    const sid = currentRun(programId)?.session_id;
    try {
      commit(await task(), programId, sid);
      set((s) => ({ notices: { ...s.notices, [programId]: "" } }));
    } catch (e) {
      const code = e instanceof ApiError ? (e.detail as { code?: string } | undefined)?.code : undefined;
      if (code === "model_unavailable" && e instanceof ApiError) {
        // 模型暂不可用：保持暂停、不消耗重试次数，界面就地提示（§6.9）
        set((s) => ({ notices: { ...s.notices, [programId]: e.message } }));
      } else {
        set({ error: errorText(label, e) });
      }
    } finally {
      finish(programId);
    }
  };

  return {
    bySession: {},
    wakeupPending: {},
    snapshots: {},
    busy: {},
    focusId: null,
    drift: null,
    driftDiff: null,
    notices: {},
    planErrors: {},
    localChanges: null,
    pool: null,
    templates: null,
    templateError: null,
    error: null,

    focus: (programId) => set({ focusId: programId }),

    setWakeupPending: (sessionId, pending) =>
      set((s) => {
        if (!!s.wakeupPending[sessionId] === pending) return s; // 无变化：不触发订阅者
        const next = { ...s.wakeupPending };
        if (pending) next[sessionId] = true;
        else delete next[sessionId];
        return { wakeupPending: next };
      }),

    loadPool: (refresh = false) => pool.read(0, async live => {
      try {
        const value = await api.workflowPool();
        if (live()) set({ pool: value });
      } catch {
        /* 占用信息是辅助展示，失败不打扰用户 */
      }
    }, refresh),

    loadTemplates: (refresh = false) => {
      if (!refresh && readingTemplates) return readingTemplates;
      const request = Promise.resolve().then(async () => {
        try {
          const templates = await api.listWorkflowTemplates();
          if (request !== readingTemplates) return;
          if (!Array.isArray(templates)) throw new Error("模板目录不可用");
          set({ templates, templateError: null });
        } catch (e) {
          if (request !== readingTemplates) return;
          const message = errorText("加载模板", e);
          set({ templateError: message, error: message });
        } finally {
          if (request === readingTemplates) readingTemplates = undefined;
        }
      });
      readingTemplates = request;
      set((s) => ({ templateError: null, error: s.error === s.templateError ? null : s.error }));
      return request;
    },

    saveTemplate: async (programId, name, description = "") => {
      if (saving.has(programId)) return null;
      saving.add(programId);
      try {
        const saved = await api.saveWorkflowTemplate(programId, name, description);
        if (!acceptsSavedTemplate(saved, name, description))
          throw new Error("返回的名称或内容不符，请先到设置核对模板，避免重复保存");
        await get().loadTemplates(true);
        return saved;
      } catch (e) {
        set({ error: errorText("保存模板", e) });
        return null;
      } finally {
        saving.delete(programId);
      }
    },

    historyTemplateStatus: scope => history?.status(scope)??null,
    onHistoryTemplateChange: (scope,read) => history?.subscribe(scope,read)??(()=>{}),
    saveHistoryTemplate: async (scope,name,description,mode,current,shownGraph) => {
      if(!history)return null;
      if(mode==="unavailable")return {kind:"not-submitted",message:"本机隔离资料库尚未核实。未提交。"};
      if(mode==="guarded"&&!shownGraph)return {kind:"not-submitted",message:"无法核实此处显示的源工作流计划。未提交。"};
      const reads=templateReadback(scope,current,mode==="guarded"?shownGraph:undefined);
      if(mode==="ordinary")return history.save(scope,name,description,{
        ...reads,write:()=>api.saveWorkflowTemplateCurrent(scope.runId,name,description,reads.current),
      });
      return history.save(scope,name,description,{...reads,prepare:async()=>{
        if(!reads.current())return null;
        const prepared=guardedTemplateCandidate(await api.getWorkflowTemplateSourceGuard(scope.runId),scope);
        if(!prepared||!reads.current())return null;
        const {snapshot,guard}=prepared;
        return {snapshot,write:async()=>{
          const receipt=await api.saveWorkflowTemplateGuarded(guard,name,description,reads.current);
          if(!receipt.sent)return receipt;
          // Check and drop the echoed one-use token at the call boundary. It must
          // not enter the ledger, a workflow snapshot, or any visible error.
          return {sent:true,template:guardedTemplateReceipt(receipt.template,guard)};
        }};
      }});
    },
    recheckHistoryTemplate: async (scope,current) => history?.recheck(scope,templateReadback(scope,current))??null,

    copyPreset: async (key) => {
      try {
        const copied = await api.copyWorkflowPreset(key);
        await get().loadTemplates(true);
        return copied;
      } catch (e) {
        set({ error: errorText("复制模板", e) });
        return null;
      }
    },

    patchTemplate: async (key, body) => {
      try {
        await api.patchWorkflowTemplate(key, body);
        await get().loadTemplates(true);
      } catch (e) {
        set({ error: errorText("更新模板", e) });
      }
    },

    deleteTemplate: async (key) => {
      try {
        await api.deleteWorkflowTemplate(key);
        await get().loadTemplates(true);
      } catch (e) {
        set({ error: errorText("删除模板", e) });
      }
    },

    requestResume: async (programId) => {
      const owner = currentRun(programId);
      if (!owner || owner.status !== "paused" || !begin(programId)) return;
      try {
        const report = await api.workflowDrift(programId);
        if (!sameWorkflow(currentRun(programId), owner) ||
            !Array.isArray(report?.files) || !report.files.every(f => typeof f === "string" && !!f))
          throw new Error(invalid);
        if (report.files.length > 0) {
          if (get().drift) throw new Error("请先完成已有的工作区核对");
          set({ drift: { owner, programId, files: report.files, head: report.head }, driftDiff: null });
          return;
        }
        if (report.head) {
          set(s => ({ notices: { ...s.notices,
            [programId]: `暂停期间仓库有新的提交（${report.head?.from ?? "?"} → ${report.head?.to ?? "?"}），继续时以当前工作区为准`,
          } }));
        }
      } catch (e) {
        set({ error: errorText("继续", e) });
        return;
      } finally {
        finish(programId);
      }
      if (active(owner.session_id)) await get().act(programId, "resume");
    },

    confirmDrift: async () => {
      const pending = get().drift;
      if (!pending) return;
      set({ drift: null, driftDiff: null });
      if (!sameWorkflow(pending.owner, currentRun(pending.programId))) return set({ error: invalid });
      await get().act(pending.programId, "resume", undefined, true);
    },

    cancelDrift: () => set({ drift: null, driftDiff: null }),

    openDriftDiff: async (path) => {
      const pending = get().drift;
      if (!pending || !pending.files.includes(path)) return;
      const request = { path, data: null, loading: true };
      const live = () => get().drift === pending && get().driftDiff === request;
      set({ driftDiff: request });
      try {
        const data = await api.workflowDriftDiff(pending.programId, path);
        if (!live()) return;
        if (data?.path !== path) throw new Error("返回的文件路径不一致");
        set({ driftDiff: { path, data, loading: false } });
      } catch (e) {
        if (live()) set({ driftDiff: null, error: errorText("查看差异", e) });
      }
    },

    closeDriftDiff: () => set({ driftDiff: null }),

    adjustDraft: async (programId, text) => {
      const trimmed = text.trim();
      const owner = currentRun(programId);
      if (!trimmed || !owner || owner.status !== "draft" || !begin(programId)) return false;
      let sent = false;
      try {
        const valid=()=>active(owner.session_id)&&sameWorkflow(owner, currentRun(programId));
        if(!valid())throw new Error(invalid);
        if(!await postAdjustment(owner.session_id,"请调整刚才的工作流计划："+trimmed,valid))return false;
        sent = true;
        if (!valid()) throw new Error(invalid);
        commit(await api.cancelWorkflowRun(programId, "adjusted"), programId, owner.session_id);
        return true;
      } catch (e) {
        // 已有聊天回执但取消旧计划失败时，禁止引导用户再次发送相同要求。
        set({ error: sent ? "调整要求已提交，旧计划状态尚未确认，请核对后再操作。" : errorText("调整计划", e) });
        return sent;
      } finally {
        finish(programId);
      }
    },

    swapTemplate: async (programId, flowKey, template, flow) => {
      if (!begin(programId)) return;
      const sid = currentRun(programId)?.session_id;
      set((s) => ({ planErrors: { ...s.planErrors, [programId]: [] } }));
      try {
        commit(await api.swapWorkflowFlowTemplate(programId, flowKey, template, flow), programId, sid);
      } catch (e) {
        const detail = e instanceof ApiError
          ? (e.detail as { code?: string; errors?: Array<{ message: string; suggestion?: string | null }> } | undefined)
          : undefined;
        if (detail?.code === "plan_invalid") {
          set((s) => ({ planErrors: { ...s.planErrors, [programId]: detail.errors ?? [] } }));
        } else {
          set({ error: errorText("换模板", e) });
        }
      } finally {
        finish(programId);
      }
    },

    startFromPreset: async (sessionId, preset, current = () => true) => {
      if (drafts.has(sessionId) || !current()) return null;
      drafts.add(sessionId);
      try {
        const snap = await api.startWorkflowFromPreset(sessionId, preset);
        if (!acceptsDraft(snap, sessionId))
          throw new Error("待确认工作流的会话或内容不符，请先返回列表核对");
        // 新的草稿由 commit 在未列出时补拉一次。关闭面板或更换会话后不抢焦点。
        commit(snap, snap.run.id, sessionId);
        if (current()) set({ focusId: snap.run.id });
        return snap.run.id;
      } catch (e) {
        if (current()) set({ error: errorText("从预设开始", e) });
        return null;
      } finally {
        drafts.delete(sessionId);
      }
    },

    createTemplate: async (name) => {
      try {
        const created = await api.createWorkflowTemplate(name);
        await get().loadTemplates(true);
        return created;
      } catch (e) {
        set({ error: errorText("新建模板", e) });
        return null;
      }
    },

    startProgram: async (programId, acceptLocalChanges = false, sharedWorkspace = false) => {
      const owner = currentRun(programId);
      if (!owner || owner.status !== "draft" || !begin(programId)) return;
      try {
        const result = await api.workflowAction(programId, "start", undefined, false, acceptLocalChanges, sharedWorkspace);
        commit(result, programId, owner.session_id);
      } catch (e) {
        // 再次确认的是这一版程序，不能复用其它版本的授权。
        const detail = e instanceof ApiError ? (e.detail as { code?: string; files?: string[] } | undefined) : undefined;
        if (detail?.code === "local_changes") {
          if (get().localChanges || !sameWorkflow(currentRun(programId), owner))
            set({ error: invalid });
          else set({ localChanges: { owner, programId, files: detail.files ?? [] } });
        } else {
          set({ error: errorText("开始执行", e) });
        }
      } finally {
        finish(programId);
      }
    },

    confirmLocalChanges: async (sharedWorkspace) => {
      const pending = get().localChanges;
      if (!pending) return;
      set({ localChanges: null });
      if (!sameWorkflow(pending.owner, currentRun(pending.programId))) return set({ error: invalid });
      await get().startProgram(pending.programId, true, sharedWorkspace);
    },

    cancelLocalChanges: () => set({ localChanges: null }),

    loadSession: (sessionId, refresh = false) => sessions.read(sessionId, async live => {
      const initial = get().bySession[sessionId];
      try {
        const rows = await api.listWorkflows(sessionId);
        if (!live()) return;
        if (!Array.isArray(rows) || !rows.every(r => r?.session_id === sessionId &&
          Number.isSafeInteger(r.id) && r.id > 0 && r.kind === "program")) throw new Error(invalid);
        const current = get().bySession[sessionId];
        const changed = current !== initial ? new Map(initial?.map(r => [r.id, r])) : null;
        const prior = new Map(current?.map(r => [r.id, r]));
        const list = rows.map(r => {
          const local = prior.get(r.id);
          if (local && ((changed && changed.get(r.id) !== local) || workflowOlder(r, local))) return local;
          return r;
        });
        void get().loadPool();
        set((s) => ({ bySession: { ...s.bySession, [sessionId]: list } }));
      } catch (e) {
        if (live()) set({ error: errorText("加载工作流", e) });
      }
    }, refresh),

    loadProgram: (programId, refresh = false, ownerId) => programs.read(programId, async live => {
      const sid = ownerId ?? currentRun(programId)?.session_id;
      try {
        const snap = terminalGateActions
          ? await api.getWorkflowWithTerminalGateActions(programId)
          : await api.getWorkflow(programId);
        if (live()) commit(snap, programId, sid, true);
      } catch (e) {
        if (live()) set({ error: errorText("加载工作流", e) });
      }
    }, refresh),

    act: (programId, action, note, acceptDrift) =>
      action === "start"
        ? get().startProgram(programId)
        : runAction(programId, ACTION_LABEL[action], () => api.workflowAction(programId, action, note, acceptDrift)),

    retryNode: (programId, flowKey, nodeKey, mode) =>
      runAction(programId, mode === "fresh" ? "从头重做" : "从断点继续", () =>
        api.retryWorkflowNode(programId, flowKey, nodeKey, mode),
      ),

    decideGate: (programId, flowKey, nodeKey, decision, feedback) =>
      runAction(programId, "提交决定", () =>
        api.decideWorkflowGate(programId, flowKey, nodeKey, decision, feedback),
      ),

    readTerminalGateProgram: (programId, signal, verifyCurrent) =>
      api.getWorkflowWithTerminalGateActions(programId, signal, verifyCurrent),

    acceptProgramSnapshot: (snap, id, ownerId, read = false) => {
      try {
        commit(snap, id, ownerId, read);
        if (!read) set((s) => ({ notices: { ...s.notices, [id]: "" } }));
        const stored = currentRun(id);
        return !!stored && stored.id === snap.run.id && stored.last_seq === snap.run.last_seq && stored.status === snap.run.status;
      } catch {
        return false;
      }
    },

    decideGateManual: async (programId, flowKey, nodeKey, body, beforeSend) => {
      if (!begin(programId)) return { status: "busy" };
      try {
        const receipt = await api.decideWorkflowGateManual(programId, flowKey, nodeKey, body, beforeSend);
        if (receipt.status === "not_sent") return { status: "not_sent" };
        if (receipt.status === "rejected") {
          const detail = receipt.error.detail as { code?: string } | undefined;
          return {
            status: "rejected",
            statusCode: receipt.error.status,
            code: detail?.code ?? receipt.error.code,
            message: receipt.error.message,
          };
        }
        if (receipt.status === "unknown") {
          return { status: "unknown", message: errorText("提交决定", receipt.error) };
        }
        return { status: "responded", snapshot: receipt.snapshot };
      } finally {
        finish(programId);
      }
    },

    applyEvent: (payload) => {
      const runId = Number(payload.run_id ?? 0);
      if (!Number.isSafeInteger(runId) || runId <= 0) return;
      scheduleReload(runId, () => {
        void get().loadProgram(runId, true);
        void get().loadPool(true);
      });
    },

    clearError: () => set({ error: null }),
  };
});
}
