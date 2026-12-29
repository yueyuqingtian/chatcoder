/** 会话动作与已保存工具 diff 读回：从 conversation.ts 拆出以满足单文件 800 行门禁，保持原有代次校验与零自动重发契约。 */
import { computed, ref, watch, type ComputedRef, type Ref, type ShallowReactive, type ShallowRef } from "vue";
import { api, ApiError, type ComposerRefOut, type MessageOut, type RollbackPreviewOut, type SessionOut, type TaskSuggestionOut, type TurnOut } from "../../../client/src/api/client";
import { get } from "../../../client/src/api/client.transport";
import { planMode } from "../core/planMode";
import { isTargetCheckpoint } from "../core/compactCard";
import { workspaceFile } from "./global";
import { isTa3Model, unavailable } from "./profile";
import { positiveId, readSavedToolDiff, sameSavedToolTarget, savedToolTurn, type savedToolProof } from "../native-stream/savedToolEdit";
import type { CompactRestoreReceipt, NativeReplayPayload, NativeStreamState, NativeTranscriptModel } from "../native-stream/types";
import {connectSavedHistory} from "./savedHistoryBridge";
import {writeClipboardText} from "../core/clipboard";
import {clearActiveError, dismissError, trailingErrorKey} from "../core/dismissedErrors";
import {openTurnFileReview,type ReviewFileItem} from "../native-inspector/turnFileReview";
import type { SavedHistoryPrepared } from "../native-inspector/savedHistoryDiff";
import type { SavedToolTarget } from "../native-stream/savedToolEdit";
import type { BrowserRefItem, NativeScope } from "./scope";

export type ConversationDraft = { text: string; attachments: Record<string, unknown>[]; refs: ComposerRefOut[]; browserRefs?: BrowserRefItem[] };
export type ConversationUndo = { id: number; session: number; preview: RollbackPreviewOut };

export function createSavedToolEdit(deps: {
  scope: NativeScope;
  state: ShallowReactive<NativeStreamState>;
  rows: () => readonly MessageOut[];
  turns: () => readonly TurnOut[];
  waiting: Ref<boolean>;
  syncNeeded: Ref<boolean>;
  savedEdits: ReturnType<typeof savedToolProof>;
  getGeneration: () => number;
}): NonNullable<NativeTranscriptModel["savedToolEdit"]> {
  const { scope, state, rows, turns, waiting, syncNeeded, savedEdits, getGeneration } = deps;
  const savedEditEpoch = ref(0), savedEditIdentity = ref(0);
  const savedEditProject = computed(() => {
    if (!positiveId(scope.projectId)) return;
    const found = scope.projects.filter(row => row.id === scope.projectId);
    const project = found.length === 1 ? found[0] : undefined;
    return project && project.archived === false && typeof project.path === "string" && project.path.trim() ? project.path : undefined;
  });
  const savedEditSession = computed(() => {
    if (!positiveId(scope.sessionId)) return false;
    const found = scope.sessions.filter(row => row.id === scope.sessionId);
    const session = found.length === 1 ? found[0] : undefined;
    return !!session && session.project_id === scope.projectId && session.status === "active" &&
      session.side_parent_id === null && session.side_kind === null;
  });
  watch([() => scope.route, () => scope.sessionId, () => scope.projectId, savedEditProject, savedEditSession],
    () => { savedEditIdentity.value++; savedEditEpoch.value++; }, { flush: "sync" });
  watch(() => scope.full, () => { savedEditEpoch.value++; }, { flush: "sync" });
  const savedEditVisible = computed(() => {
    const map = new Map<number, MessageOut | null>();
    for (const row of rows()) map.set(row.id, map.has(row.id) ? null : row);
    return map;
  });
  function originalSavedEditTarget(message: MessageOut) {
    if (scope.route !== "chat" || !savedEditProject.value || !savedEditSession.value ||
      !positiveId(scope.sessionId) || state.sessionId !== scope.sessionId || waiting.value || syncNeeded.value) return;
    const target = savedEdits.target(message);
    if (!target || target.session !== scope.sessionId || (state.running && state.runId === target.turn)) return;
    if (savedEditVisible.value.get(target.message) !== message) return;
    const matched = turns().filter(turn => turn.id === target.turn);
    if (matched.length === 1 && savedToolTurn(matched[0], target)) return target;
  }
  // 普通中央/右侧读取还是不能在全屏时调用，不因为标题特例关闭原守卫。
  function savedEditTarget(message:MessageOut){
    return !scope.full ? originalSavedEditTarget(message) : undefined;
  }
  function prepareSavedTitle(message:MessageOut,target:SavedToolTarget):SavedHistoryPrepared["title"]{
    if(!sameSavedToolTarget(savedEditTarget(message),target))return;
    const pid=scope.projectId, nav=savedEditIdentity.value, gen=getGeneration();
    const owner=scope.sessions.find(row=>row.id===target.session);
    const project=scope.projects.find(row=>row.id===pid);
    const turn=turns().find(row=>row.id===target.turn);
    if(!owner||!project||!turn)return;
    // 标题随后会遮住 DOM 卡片；仅保留同一已核对 REST 对象和代次，不凭可重用的 ID 复活。
    return guard=>{
      const current=()=>guard()&&scope.projectId===pid&&nav===savedEditIdentity.value&&gen===getGeneration()&&
        scope.projects.find(row=>row.id===pid)===project&&scope.sessions.find(row=>row.id===target.session)===owner&&
        turns().find(row=>row.id===target.turn)===turn&&sameSavedToolTarget(originalSavedEditTarget(message),target);
      if(!current())return;
      return {current,async read(signal){
        const verifyCurrent=()=>!signal.aborted&&scope.full&&current();
        if(!verifyCurrent())return null;
        try{
          const url="/turns/"+target.turn+"/changes/saved-call?session_id="+target.session+"&message_id="+target.message;
          const value=await get<unknown>(url,signal,{verifyCurrent});
          return verifyCurrent()?readSavedToolDiff(value,target)??null:null;
        }catch{return null;} // 例外只核同一历史端点，禁止绕回实时文件。
      }};
    };
  }
  const reader:NonNullable<NativeTranscriptModel["savedToolEdit"]> = {
    get revision() { return savedEditEpoch.value; },
    target: savedEditTarget,
    async read(message, visible, signal) {
      const project = scope.projectId, epoch = savedEditEpoch.value, owner = getGeneration();
      const target = savedEditTarget(message);
      if (!target) return null;
      const verifyCurrent = () => !signal.aborted && epoch === savedEditEpoch.value && owner === getGeneration() &&
        project === scope.projectId && scope.sessionId === target.session && visible() &&
        sameSavedToolTarget(savedEditTarget(message), target);
      if (!verifyCurrent()) return null;
      try {
        const path = "/turns/" + target.turn + "/changes/saved-call?session_id=" + target.session + "&message_id=" + target.message;
        const result = await get<unknown>(path, signal, { verifyCurrent });
        if (verifyCurrent()) return readSavedToolDiff(result, target) ?? null;
      } catch { /* 旧端点、缺失历史证据或不可用文本不回退读取工作区实时文件。 */ }
      return null;
    },
  };
  reader.openPanel=connectSavedHistory(scope,reader,getGeneration,prepareSavedTitle);
  return reader;
}

export interface ConversationActionsDeps {
  scope: NativeScope;
  state: ShallowReactive<NativeStreamState>;
  draft: ShallowRef<ConversationDraft>;
  undo: ShallowRef<ConversationUndo | null>;
  suggestion: ShallowRef<TaskSuggestionOut | null>;
  suggestionBusy: Ref<boolean>;
  suggestionError: Ref<string>;
  busy: Ref<boolean>;
  stopping: Ref<boolean>;
  waiting: Ref<boolean>;
  decisionPending: ComputedRef<boolean>;
  resyncPending: Ref<boolean>;
  syncNeeded: Ref<boolean>;
  localManaged: () => boolean;
  wsConnected: () => boolean;
  wsSend: (event: string, payload: Record<string, unknown>) => void;
  getGeneration: () => number;
  nextUndoEpoch: () => number;
  getUndoEpoch: () => number;
  reachableTurn: (id: number) => boolean;
  rows: () => readonly MessageOut[];
  patchLoadedMessage: (row: MessageOut) => void;
  restored: (sessionId:number) => void;
  resetWindowLatest: () => void;
  returnAfterSend: () => () => void;
  invalidateReading: (dropAnchor?: boolean) => void;
  revokeReferenceProof: () => void;
  cancelResync: (clearState?: boolean) => void;
  clearRestTail: () => void;
  resetStream: (sid: number | null) => void;
  refresh: () => void;
  resync: () => Promise<void>;
  history: (reset: boolean) => Promise<void>;
  send: (explicit?: ConversationDraft, manual?: boolean) => Promise<boolean | undefined>;
  error: (e: unknown) => void;
  reselectLocalFiles: () => void;
  compactionReceipts: ShallowReactive<Map<string, CompactRestoreReceipt>>;
  restoreKey: (mid: number, cid: string) => string;
}

export function createConversationActions(d: ConversationActionsDeps) {
  const { scope, state, draft, undo, suggestion, suggestionBusy, suggestionError, busy, stopping, waiting, decisionPending, resyncPending, syncNeeded } = d;
  const nextSequence=()=>(scope.panelRequest?.sequence??0)+1;

  async function stop() {
    if (d.localManaged() || !state.runId || stopping.value) return;
    const start = d.getGeneration();
    const turn = state.runId;
    stopping.value = true;
    try {
      await api.cancelTurn(turn);
      if (start === d.getGeneration() && state.runId === turn) d.refresh();
    } catch (e) { if (d.getGeneration() === start) d.error(e); }
    finally { if (d.getGeneration() === start) stopping.value = false; }
  }

  async function confirmUndo(rollbackFiles = true) {
    const request = undo.value;
    if (!request || busy.value || request.session !== scope.sessionId) return;
    if (!d.reachableTurn(request.id) || state.running || waiting.value || decisionPending.value) {
      undo.value = null;
      scope.notify(scope.language === "en" ? "This step is no longer available." : "轮次状态已改变，请重新确认。");
      return;
    }
    const start = d.getGeneration();
    busy.value = true;
    try {
      const result = await api.rollbackTurn(request.id, {
        allow_partial: rollbackFiles && request.preview.files.some(f => f.conflict),
        rollback_files: rollbackFiles,
      });
      if (d.getGeneration() !== start || undo.value !== request || request.session !== scope.sessionId) return;
      if (!result.ok || result.turn_id !== request.id) throw new Error("未能确认回滚结果");
      d.invalidateReading(true);
      d.revokeReferenceProof();
      if (!draft.value.text && !draft.value.attachments.length && !draft.value.refs.length && !draft.value.browserRefs?.length) {
        draft.value = { text: result.user_message ?? "", attachments: scope.profile?.isolated ? [] : result.user_attachments ?? [], refs: (result.user_refs ?? []) as ComposerRefOut[] };
      }
      if (scope.profile?.isolated && result.user_attachments?.length) d.reselectLocalFiles();
      undo.value = null;
      const owed = syncNeeded.value;
      d.cancelResync(!owed);
      d.clearRestTail();
      d.resetWindowLatest();
      d.resetStream(scope.sessionId);
      if (owed) await d.resync(); else await d.history(true);
      void scope.reload?.();
    } catch (e) { if (start === d.getGeneration()) { undo.value = null; d.error(e); } }
    finally { if (d.getGeneration() === start) busy.value = false; }
  }

  function normalizeLocalHref(raw: string): string | null {
    let text = raw.trim();
    if (!text) return null;
    if (/^file:\/\//i.test(text)) {
      try {
        const u = new URL(text);
        let p = decodeURIComponent(u.pathname);
        if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
        text = p;
      } catch { return null; }
    } else {
      try { text = decodeURIComponent(text); } catch { /* 保留原样 */ }
    }
    text = text.replace(/#L?\d+(?:[-–]\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "").trim();
    if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\") || text.startsWith("/")) {
      return text;
    }
    return null;
  }

  async function openTarget(href: string) {
    if (/^https?:\/\//i.test(href)) {
      try {
        const u = new URL(href);
        if (u.username || u.password) throw Error();
        const ok = await writeClipboardText(u.href);
        scope.notify(ok ? (scope.language === "en" ? "Link copied" : "链接已复制") : (scope.language === "en" ? "Unable to copy link" : "无法复制链接"));
      } catch { scope.notify(scope.language === "en" ? "Unable to copy link" : "无法复制链接"); }
      return;
    }
    const project = scope.projects.find(p => p.id === scope.projectId);
    const session = scope.sessions.find(s => s.id === scope.sessionId);
    const root = session?.worktree_path || project?.path || "";
    const path = root ? workspaceFile(root, href) : undefined;
    if (path) {
      scope.openPanel("files");
      scope.panelRequest = { sequence: nextSequence(), sessionId: scope.sessionId, projectId: scope.projectId, kind: "files", path };
      return;
    }
    // plan-fix19-24：消息流中的外部绝对路径文件直接走 local_ref 在右侧面板只读预览，不再限制于当前工作目录。
    const absPath = normalizeLocalHref(href);
    if (absPath && scope.sessionId != null) {
      const displayName = absPath.split(/[\\/]/).filter(Boolean).pop() || absPath;
      scope.openPanel("files");
      scope.panelRequest = {
        sequence: nextSequence(),
        sessionId: scope.sessionId,
        projectId: scope.projectId,
        kind: "files",
        path: displayName,
        attachment: { source: "local_ref", session_id: scope.sessionId, path: absPath },
      };
      return;
    }
    scope.notify(scope.language === "en" ? "Cannot locate this file" : "无法定位该文件路径");
  }

  scope.planAction = async (sessionId, turnId, accepted) => {
    const start = d.getGeneration();
    const turn = state.turns.find(t => t.id === turnId && t.session_id === sessionId);
    const current = () => scope.sessions.find(x => x.id === sessionId)?.permission_mode;
    if (busy.value || sessionId !== scope.sessionId || typeof accepted !== "boolean" || !turn || turn.inherited ||
      turn.status !== "awaiting_confirmation" || turn.plan_status !== "proposed") throw Error("计划状态已变化，请刷新会话核对。");
    const submitted = current();
    busy.value = true;
    try {
      const result = await api.confirmPlanTurn(turn.id, { accepted });
      if (d.getGeneration() !== start) return;
      if (result?.ok !== true) throw Error("计划确认未成功，请刷新会话核对。");
      const next = planMode(submitted, current(), accepted, result);
      if (next) {
        scope.sessions = scope.sessions.map(s => s.id === sessionId ? { ...s, permission_mode: next } as SessionOut : s);
        // plan-r0108-13：计划确认后切回智能体模式时给予轻量状态提示，明确告知输入框模式已同步更新。
        if (submitted === "plan" && next === "agent") {
          scope.notify(scope.language === "en" ? "Plan confirmed — switched to Agent mode" : "已确认执行计划，已自动切换为智能体模式");
        }
      }
      await d.history(false);
    } catch (e) { if (d.getGeneration() === start) { d.error(e); throw e; } }
    finally { if (d.getGeneration() === start) busy.value = false; }
  };

  async function restoreCompaction(payload: unknown) {
    const target = payload as { sessionId?: number; compactionId?: string; messageId?: number } | null;
    const sid = scope.sessionId, cid = target?.compactionId, mid = target?.messageId;
    if (sid == null || target?.sessionId !== sid || typeof cid !== "string" || !cid ||
      typeof mid !== "number" || !Number.isSafeInteger(mid) || mid < 1 ||
      !d.rows().some(row => isTargetCheckpoint(row, sid, mid, cid))) return;
    const key = d.restoreKey(mid, cid), receipt = d.compactionReceipts.get(key);
    if (receipt?.busy || receipt?.verified) return;
    if (!receipt && (d.localManaged() || busy.value || stopping.value || state.running || decisionPending.value)) return;
    const start = d.getGeneration(), project = scope.projectId;
    const valid = () => d.getGeneration() === start && scope.sessionId === sid && scope.projectId === project;
    let acknowledged = receipt?.acknowledged ?? false, confirmed = false;
    d.compactionReceipts.set(key, { busy: true, acknowledged });
    try {
      if (!receipt) {
        try { acknowledged = (await api.restoreCompaction(sid, cid))?.ok === true; }
        catch { /* POST 异常不证明没有写入；后续仅允许读核对，不盲目重发。 */ }
      }
      if (!valid()) return;
      d.compactionReceipts.set(key, { busy: true, acknowledged });
      const page = await api.messagePage(sid, { around_id: mid, limit: 2 });
      if (!valid() || !Array.isArray(page?.items)) return;
      const verified = page.items.find(row => isTargetCheckpoint(row, sid, mid, cid) && row.content?.restored === true);
      if (!verified) return;
      acknowledged = confirmed = true;
      if (state.messages.some(row => isTargetCheckpoint(row, sid, mid, cid)))
        state.messages = state.messages.map(row => isTargetCheckpoint(row, sid, mid, cid) ? verified : row);
      d.patchLoadedMessage(verified);
      // plan-core4-1228：还原后旧压缩用量已失效，仅在核实同一会话的检查点后通知用量环。
      d.restored(sid);
    } catch { /* 回读失败保留待核对收据；用户可以只重试 GET。 */ }
    finally { d.compactionReceipts.set(key, { busy: false, acknowledged, verified: confirmed }); }
  }

  async function action(type: string, payload: unknown) {
    const start = d.getGeneration();
    if(type==="open-reference"||type==="restore-input"){
      const req=payload as {sessionId?:number;messageId?:number;index?:number}|null;
      const sid=scope.sessionId;
      if(!req||!sid||sid!==state.sessionId||req.sessionId!==sid||!positiveId(req.messageId))return;
      const msg=d.rows().find(m=>m.id===req.messageId&&m.session_id===sid&&m.thread_id==null&&m.sender_type==="user");
      const list=msg?.content?.refs;
      if(!msg||!Array.isArray(list))return;
      if(type==="restore-input"){
        const cur=draft.value;
        if(cur.text||cur.refs.length||cur.attachments.length||cur.browserRefs?.length){
          scope.notify("输入框已有草稿，请先处理当前草稿。");return;
        }
        if(msg.content?.text && !d.localManaged()){
          draft.value={text:String(msg.content.text),refs:list as ComposerRefOut[],attachments:[]};
          window.dispatchEvent(new Event("chatcoder:focus-composer"));
        }
        return;
      }
      const r=list[req.index??-1];
      if(!r||!r.value)return;
      if(r.kind==="session"){
        const target=scope.sessions.find(s=>s.id===Number(r.value)&&s.status==="active"&&s.side_parent_id==null);
        if(!target){scope.notify("该会话已归档、不可用或属于侧边对话，请从对应列表查看。");return;}
        scope.selectSession(target.id);
      }else if((r.kind==="file"||r.kind==="dir")&&typeof r.value==="string"&&scope.projectId){
        const owner=scope.sessions.find(x=>x.id===sid);
        const root=owner?.worktree_path||scope.projects.find(x=>x.id===scope.projectId)?.path;
        const path=root?workspaceFile(root,r.value):undefined;
        if(!path){scope.notify("当前工作区无法预览该引用。");return;}
        scope.openPanel("files");
        scope.panelRequest={sequence:nextSequence(),sessionId:sid,projectId:scope.projectId,kind:"files",path};
      }
      return;
    }
    if (type === "dismiss-error") {
      const sid = scope.sessionId;
      if (sid != null) {
        if (state.error) dismissError(trailingErrorKey(sid, state.errorTurnId, state.error));
        clearActiveError(sid);
      }
      state.error = undefined; state.errorTurnId = null; state.errorOwner = null;
      return;
    }
    if (type === "resync") {
      const target = payload as { sessionId?: number | null } | null;
      if (scope.sessionId != null && !resyncPending.value && (!target || target.sessionId === scope.sessionId)) void d.resync();
      return;
    }
    if(type==="open-workflow-run"){
      const hint=payload as {sessionId?:number;turnId?:number;messageId?:number;callKey?:string;runId?:number}|null;
      const sid=scope.sessionId,pid=scope.projectId;
      if(scope.route!=="chat"||scope.full||!positiveId(sid)||!positiveId(pid)||sid!==state.sessionId||
         waiting.value||syncNeeded.value||!hint||hint.sessionId!==sid||!positiveId(hint.turnId)||!positiveId(hint.messageId)||
         !positiveId(hint.runId)||typeof hint.callKey!=="string"||!hint.callKey||!d.reachableTurn(hint.turnId))return;
      const session=scope.sessions.find(s=>s.id===sid),project=scope.projects.find(p=>p.id===pid);
      if(!session||session.project_id!==pid||session.status!=="active"||session.side_kind!=null||session.side_parent_id!=null||!project||project.archived!==false)return;
      const rows=d.rows().filter(m=>m.session_id===sid&&m.turn_id===hint.turnId&&m.thread_id==null&&m.sender_type==="agent"&&
        m.content?.call_key===hint.callKey&&["plan_workflow","PlanWorkflow"].includes(String(m.content?.tool)));
      const calls=rows.filter(m=>m.msg_type==="tool_call"),results=rows.filter(m=>m.msg_type==="tool_result");
      const r=results[0],run=(r?.content?.data as Record<string,unknown>|undefined)?.run_id;
      if(calls.length!==1||results.length!==1||rows.indexOf(calls[0])>=rows.indexOf(r)||calls[0].content.tool!==r.content.tool||
        r.id!==hint.messageId||r.content?.ok!==true||!positiveId(run)||run!==hint.runId)return;
      scope.openPanel("workflow");
      scope.panelRequest={sequence:nextSequence(),kind:"workflow",sessionId:sid,projectId:pid,run};
      return;
    }
    if (type === "stop") return stop();
    if (type === "approval-explain") {
      const choice = payload as { sessionId: number; approval_id: string };
      const target = state.approvals?.find(x => x.id === choice?.approval_id);
      if (!target || scope.sessionId !== target.sessionId) return;
      if (!d.wsConnected()) { scope.notify("等待重新连接"); return; }
      d.wsSend("approval.explain", { approval_id: target.id });
      return;
    }
    if (type === "approval") {
      const choice = payload as { sessionId: number; approval_id: string; approved: boolean; answer?: Record<string, unknown>; answer_attachments?: Record<string,unknown[]>; remember?: boolean; remember_scope?: "session" | "global" };
      const target = state.approvals?.find(x => x.id === choice?.approval_id);
      if (!target || scope.sessionId !== target.sessionId ||
        choice.sessionId !== target.sessionId || typeof choice.approved !== "boolean") throw Error("审批已失效");
      if (!d.wsConnected()) throw Error("等待重新连接");
      d.wsSend("approval.response", {
        approval_id: target.id,
        approved: choice.approved,
        answer: choice.approved ? choice.answer : undefined,
        answer_attachments: choice.approved && target.detail.kind==="question" ? choice.answer_attachments : undefined,
        remember: choice.approved && choice.remember === true,
        remember_scope: choice.approved && choice.remember === true ? (choice.remember_scope === "global" ? "global" : "session") : "session",
      });
      return;
    }
    if (type === "plan") {
      const choice = payload as { sessionId: number; turnId: number; accepted: boolean };
      if (busy.value || !choice || choice.sessionId !== scope.sessionId) return;
      try { await scope.planAction?.(choice.sessionId, choice.turnId, choice.accepted); }
      catch (e) { if (start === d.getGeneration()) scope.notify(e instanceof Error ? e.message : "计划状态已变化"); }
      return;
    }
    if (type === "open-attachment") {
      const req = payload as { sessionId:number; messageId?:number; fileId?:string; localPath?:string; uploadId?:string; uploadName?:string; name:string };
      if (!req || req.sessionId !== scope.sessionId || !scope.projectId || !req.name) return;
      if (req.fileId && Number.isSafeInteger(req.messageId) && (req.messageId ?? 0) > 0) {
        scope.openPanel("files");
        scope.panelRequest = {
          sequence: nextSequence(), sessionId:req.sessionId, projectId:scope.projectId, kind:"files", path:req.name,
          attachment:{ source:"attachment", session_id:req.sessionId, message_id:req.messageId!, file_id:req.fileId },
        };
      } else if (req.localPath) {
        scope.openPanel("files");
        scope.panelRequest = {
          sequence: nextSequence(), sessionId:req.sessionId, projectId:scope.projectId, kind:"files", path:req.name,
          attachment:{ source:"local_ref", session_id:req.sessionId, path:req.localPath },
        };
      } else if (req.uploadId && req.uploadName) {
        scope.openPanel("files");
        scope.panelRequest = {
          sequence: nextSequence(), sessionId:req.sessionId, projectId:scope.projectId, kind:"files", path:req.name,
          attachment:{ source:"upload", file_id:req.uploadId, filename:req.uploadName, session_id:req.sessionId },
        };
      }
      return;
    }
    if (type === "review-turn-file") {
      const req = payload as { sessionId?: number; turnId?: number; files?: readonly ReviewFileItem[]; index?: number } | null;
      if (!req || req.sessionId !== scope.sessionId || !req.turnId || !req.files?.length || req.index == null) return;
      openTurnFileReview(scope, {
        sessionId: req.sessionId,
        projectId: scope.projectId,
        turnId: req.turnId,
        files: req.files,
        index: req.index,
      });
      return;
    }
    if (type === "open") {
      const target = payload as { sessionId: number; href: string };
      if (target?.sessionId === scope.sessionId && typeof target.href === "string") await openTarget(target.href);
      return;
    }
    if (type === "restore-compaction") return restoreCompaction(payload);
    if (type === "ui-fill") {
      // plan-1223-parity-fixes-1：present_ui 卡片「填入输入框」动作。
      const req = payload as { sessionId?: number | null; ref?: ComposerRefOut; note?: string } | null;
      if (!req || req.sessionId !== scope.sessionId || !req.ref) return false;
      const added = scope.addReference?.({
        kind: "ui-selection",
        value: req.ref.value,
        label: req.ref.label,
        detail: req.ref.detail,
      });
      if (req.note && req.note.trim()) {
        scope.addQuote?.(req.note.trim());
      }
      if (added) scope.notify(scope.language === "en" ? "Added to composer" : "已填入输入框，可继续补充说明后发送");
      return !!added;
    }
    if (type === "ui-confirm") {
      // plan-1223-parity-fixes-1：present_ui 卡片「选定并继续」与沙箱桥接回传动作。
      const req = payload as { sessionId?: number | null; text?: string; refs?: ComposerRefOut[] } | null;
      if (!req || req.sessionId !== scope.sessionId || typeof req.text !== "string" || !req.text.trim()) return false;
      const returnIfCurrent = d.returnAfterSend();
      const sent = await d.send({ text: req.text, attachments: [], refs: req.refs ?? [] });
      if (sent && start === d.getGeneration() && scope.sessionId === req.sessionId) returnIfCurrent();
      return !!sent;
    }
    if (type === "accept-suggestion" || type === "dismiss-suggestion") {
      const target = payload as { sessionId?: number; suggestionId?: number } | null;
      const sid = scope.sessionId, currentSuggestion = suggestion.value;
      if (sid == null || !target || target.sessionId !== sid || !currentSuggestion || target.suggestionId !== currentSuggestion.id || suggestionBusy.value) return;
      const targetId = currentSuggestion.id, expectedProject = scope.projectId;
      if (type === "accept-suggestion") {
        if (d.localManaged() || busy.value || state.running || decisionPending.value) return;
        const reason = isTa3Model(scope.models.find(m => m.id === scope.modelId))
          ? (scope.language === "en" ? "Ta+3 supports manual plain-text turns only, not suggestion execution." : "Ta+3 仅支持主动手动发送纯文本，不支持接受建议自动执行。")
          : unavailable(scope, scope.modelId);
        if (reason) { suggestionError.value = reason; scope.notify(reason); return; }
      }
      suggestionBusy.value = true; suggestionError.value = "";
      try {
        if (type === "accept-suggestion") {
          const res = await api.acceptSuggestion(targetId);
          if (start !== d.getGeneration() || scope.sessionId !== sid || scope.projectId !== expectedProject) return;
          if (suggestion.value?.id === targetId) suggestion.value = null;
          if (res?.session_id === sid && Number.isSafeInteger(res.turn_id) && res.turn_id > 0) {
            if ((state.runId ?? 0) < res.turn_id) {
              state.running = true; state.runId = res.turn_id;
              clearActiveError(sid);
              state.error = undefined; state.errorTurnId = null; state.errorOwner = null;
            }
            d.refresh();
          }
        } else {
          await api.dismissSuggestion(targetId);
          if (start !== d.getGeneration() || scope.sessionId !== sid || scope.projectId !== expectedProject) return;
          if (suggestion.value?.id === targetId) suggestion.value = null;
        }
      } catch (e) {
        if (start !== d.getGeneration() || scope.sessionId !== sid || scope.projectId !== expectedProject) return;
        const msg = e instanceof Error ? e.message : String(e);
        if ((e instanceof ApiError && /已处理过|不存在/.test(msg)) || /已处理过|不存在/.test(msg)) {
          if (suggestion.value?.id === targetId) suggestion.value = null;
        } else {
          suggestionError.value = (scope.language === "en" ? "Operation failed: " : "操作失败：") + msg.slice(0, 220);
        }
      } finally {
        if (start === d.getGeneration() && scope.sessionId === sid) suggestionBusy.value = false;
      }
      return;
    }
    const row = payload as Partial<NativeReplayPayload> | null;
    if (!row || row.sessionId !== scope.sessionId || typeof row.turnId !== "number") return;
    if (!d.reachableTurn(row.turnId)) return;
    if (type === "rollback") {
      const stamp = d.nextUndoEpoch();
      try {
        const result = await api.rollbackPreview(row.turnId);
        if (stamp === d.getUndoEpoch() && start === d.getGeneration() && result.turn_id === row.turnId && d.reachableTurn(row.turnId))
          undo.value = { id: row.turnId, session: row.sessionId, preview: result };
      } catch (e) { if (start === d.getGeneration()) d.error(e); }
      return;
    }
    if (type === "retry" || type === "regenerate") {
      if (scope.profile?.isolated && row.attachments?.length) return d.reselectLocalFiles();
      if (typeof row.text !== "string") return;
      const source = d.rows().find((m: MessageOut) => m.id === row.messageId && m.turn_id === row.turnId &&
        m.session_id === scope.sessionId && m.thread_id == null && m.sender_type === "user" && m.msg_type === "text");
      if (!source || source.content?.text !== row.text) return;
      const returnIfCurrent = d.returnAfterSend();
      const sent = await d.send({ text: row.text, attachments: row.attachments ?? [], refs: (row.refs ?? []) as unknown as ComposerRefOut[] });
      if (sent && start === d.getGeneration() && scope.sessionId === row.sessionId) returnIfCurrent();
    }
  }

  return { stop, confirmUndo, action };
}
