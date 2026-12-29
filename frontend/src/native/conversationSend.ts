/** 会话消息发送与首条建会话核验：从 conversation.ts 拆出以满足单文件 800 行门禁，保持 TA3 单轮纯文本契约与零自动重发。 */
import type { Ref, ShallowReactive, ShallowRef } from "vue";
import { api, ApiError, type SessionOut, type TaskSuggestionOut, type TurnOut } from "../../../client/src/api/client";
import { isRunningTurn } from "../core/wsReset";
import { clearActiveError } from "../core/dismissedErrors";
import type { NativeStreamState } from "../native-stream/types";
import type { ConversationDraft } from "./conversationActions";
import { TA3_SEND_CONTRACT, TA3_SEND_INTENT, attachmentCapability, isTa3Eligible, isTa3Model, ta3SendError, unavailable } from "./profile";
import type { BrowserRefItem, NativeScope } from "./scope";

function formatBrowserRefs(items: readonly BrowserRefItem[]): string {
  return items.map((ref) => {
    const lines = [`[浏览器标注 · ${ref.pageTitle || ref.url}]`, `页面: ${ref.url}`];
    if (ref.selector) lines.push(`选择器: ${ref.selector}`);
    if (ref.text) lines.push(`标注内容:\n${ref.text}`);
    if (ref.note) lines.push(`说明: ${ref.note}`);
    return lines.join("\n");
  }).join("\n\n");
}

// plan-20261229-at-mentions：服务端允许校正名称，回执仍需核对顺序、项目和归档选择等原始身份。
function sameRefs(saved:unknown, draft:ConversationDraft["refs"]){
  const list=saved??[];
  return Array.isArray(list)&&list.length===draft.length&&draft.every((r,i)=>{
    const s=list[i];
    if(!s||s.kind!==r.kind||s.value!==r.value)return false;
    if(r.kind!=="session")return JSON.stringify(s)===JSON.stringify(r);
    const a=r as {target_project_id?:number|null;archived?:boolean};
    return a.target_project_id===s.target_project_id&&a.archived===s.archived;
  });
}

function joinTurns(a: readonly TurnOut[], b: readonly TurnOut[]): TurnOut[] {
  const items = new Map<number, TurnOut>();
  for (const row of a) items.set(row.id, row);
  for (const row of b) items.set(row.id, row);
  return [...items.values()].sort((x, y) => x.id - y.id);
}

export interface ConversationSendDeps {
  scope: NativeScope;
  state: ShallowReactive<NativeStreamState>;
  draft: ShallowRef<ConversationDraft>;
  drafts: Map<string, ConversationDraft>;
  getKey: () => string;
  emptyDraft: () => ConversationDraft;
  consumedDraft: (value: ConversationDraft) => ConversationDraft;
  busy: Ref<boolean>;
  stopping: Ref<boolean>;
  uploading: Ref<boolean>;
  waiting: Ref<boolean>;
  decisionPending: Ref<boolean>;
  localManaged: () => boolean;
  localSend: () => Promise<boolean | undefined> | boolean | undefined;
  localFilesValid: (attachments: Record<string, unknown>[], text: string, plan: boolean) => boolean;
  localFilesStage?: (attachments: Record<string, unknown>[], files: File[]) => Record<string, unknown>[] | undefined;
  localFilesPrepare: (attachments: Record<string, unknown>[], sid: number, still: () => boolean) => Promise<Record<string, unknown>[] | undefined>;
  localFilesConsume: (attachments: Record<string, unknown>[]) => void;
  currentOptions: () => { mode: string; approval: string; effort?: string };
  accept: (value: SessionOut) => void;
  getGeneration: () => number;
  getRouteEpoch: () => number;
  bumpSuggestionEpoch: () => void;
  suggestion: ShallowRef<TaskSuggestionOut | null>;
  suggestionError: Ref<string>;
  refresh: () => void;
  error: (e: unknown) => void;
}

export function createConversationSender(d: ConversationSendDeps) {
  const { scope, state, draft, drafts, busy, stopping, uploading, waiting, decisionPending } = d;

  // 切页会清掉可见 busy，未收回执的同一目标仍不可再次提交。不锁别的会话。
  const pendingBySession=new Set<number>();
  return async function send(explicit?: ConversationDraft, manual = true): Promise<boolean | undefined> {
    if (d.localManaged()) return explicit ? false : d.localSend();
    if (busy.value || stopping.value || uploading.value || waiting.value || state.running || decisionPending.value) return;
    if(scope.sessionId!=null&&pendingBySession.has(scope.sessionId))return false;
    const value = explicit ?? draft.value;
    const browserRefs = value.browserRefs ?? [];
    const browserText = browserRefs.length ? formatBrowserRefs(browserRefs) : "";
    const finalText = [value.text.trim(), browserText].filter(Boolean).join("\n\n");
    const cap = attachmentCapability(scope);
    if (cap === "unknown" && value.attachments.length) {
      scope.notify(scope.language === "en" ? "Attachment capability is unconfirmed; remove attachments before sending." : "当前工作区附件能力尚未确认，请移除草稿附件后再发送。");
      return false;
    }
    const isolated = cap === "isolated-text" || cap === "isolated-disabled" || !!scope.profile?.isolated;
    const planModeNow = d.currentOptions().mode === "plan";
    if (isolated && value.attachments.length && !d.localFilesValid(value.attachments, finalText, planModeNow)) return false;
    if (value.refs.length && !finalText.trim()) {
      scope.notify(scope.language === "en" ? "Add a message for these references." : "请补充引用说明后再发送。");
      return false;
    }
    if (!finalText.trim() && !value.attachments.length && !value.refs.length) return;
    if (value.refs.length && !scope.projectId) {
      scope.notify(scope.language === "en" ? "Choose a project before adding a reference" : "引用需要先选择项目");
      return false;
    }
    const unavailableReason = unavailable(scope, scope.modelId);
    if (unavailableReason) { scope.notify(unavailableReason); return false; }
    const destination = scope.models.find(m => m.id === scope.modelId);
    const ta3 = isTa3Model(destination);
    const existingSession = scope.sessions.find(s => s.id === scope.sessionId);
    const existingProject = scope.projects.find(p => p.id === (existingSession?.project_id ?? scope.projectId));
    if (ta3) {
      const ta3Error = ta3SendError(scope, {
        modelId: destination?.id,
        mode: existingSession ? existingSession.permission_mode : d.currentOptions().mode,
        attachmentsCount: value.attachments.length,
        refsCount: value.refs.length,
        manual,
        session: existingSession,
        project: existingProject,
      });
      if (ta3Error) { scope.notify(ta3Error); return false; }
    }
    const remote = isolated && destination?.provider_authorized === true;
    const intendedProject = scope.projectId, revision = destination?.provider_revision;
    let start = d.getGeneration(), confirmed = () => false;
    let submittedKey:string|undefined, pendingId:number|undefined;
    // setDraft 每次编辑都会更换对象（即使改回同样文字）；对象本身就是本次发送的草稿代次。
    // 显式重发/排队传入独立载荷，不能消费用户当前正在编辑的草稿。
    function consumeAcknowledgedDraft(){
      if(explicit||!submittedKey)return;
      if(d.getKey()===submittedKey&&draft.value===value)draft.value=d.consumedDraft(value);
      if(drafts.get(submittedKey)===value)drafts.set(submittedKey,d.consumedDraft(value));
    }
    busy.value = true;
    try {
      let session = scope.sessions.find(s => s.id === scope.sessionId);
      if (!session) {
        if (scope.sessionId !== null || explicit) return;
        const project = scope.projectId;
        if (project === null) { scope.notify(scope.language === "en" ? "Choose a project first" : "先选择项目"); return; }
        const intent = d.currentOptions(), model = scope.modelId, known = scope.sessions, route = d.getRouteEpoch();
        const goal=scope.homeGoal?.project===project?scope.homeGoal:undefined;
        session = await api.createSession({
          goal_text:goal?.text,
          project_id: project,
          title: finalText.slice(0, 64) || undefined,
          model_id: model ?? undefined,
          approval_mode: intent.approval,
          permission_mode: intent.mode,
          reasoning_effort: ta3 ? undefined : (intent.effort || undefined),
        });
        if (d.getGeneration() !== start || route !== d.getRouteEpoch() || scope.route !== "home" || scope.projectId !== project) return;
        // plan-20261217-frontcore：首条消息不能跟随异常建会话回执改投其他项目、模型或权限。
        if (!session || !Number.isSafeInteger(session.id) || session.id <= 0 || known.some(x => x.id === session!.id) ||
          session.project_id !== project || session.status !== "active" || session.side_parent_id != null ||
          session.side_kind != null || session.fork_parent_id != null || session.has_running || session.workflow_running ||
          scope.modelId !== model || session.model_id !== model || unavailable(scope, model) ||
          session.permission_mode !== intent.mode || session.approval_mode !== intent.approval ||
          (!ta3 && intent.effort && session.reasoning_effort !== intent.effort) ||
          (ta3 && !!ta3SendError(scope, {
            modelId: model, mode: session.permission_mode, attachmentsCount: value.attachments.length,
            refsCount: value.refs.length, manual, session, project: scope.projects.find(p => p.id === project),
          }))) {
          scope.notify(scope.language === "en" ? "New task details could not be verified. Nothing sent; draft kept." :
            "未能核实新任务的归属或设置，未发送消息，草稿已保留。");
          return false;
        }
        if(goal && scope.homeGoal===goal)scope.homeGoal=undefined;
        const fresh = draft.value;
        drafts.delete(d.getKey());
        draft.value = d.emptyDraft();
        d.accept(session);
        start = d.getGeneration();
        busy.value = true;
        draft.value = fresh;
      }
      const id = session.id;
      if (id !== scope.sessionId) return;
      let stagedForConsume: Record<string, unknown>[] = value.attachments;
      let attached = value.attachments;
      const browserFiles = browserRefs.map(r => r.file).filter((f): f is File => !!f);
      const selectedModel = scope.models.find(m => m.id === scope.modelId);
      const canAttachBrowserImages = browserFiles.length > 0 && !planModeNow && selectedModel?.is_multimodal !== false;
      if (canAttachBrowserImages) {
        if (isolated && scope.profile?.imageUploads && d.localFilesStage) {
          const staged = d.localFilesStage(attached, browserFiles);
          if (staged) {
            attached = staged;
            stagedForConsume = staged;
          }
        } else if (!isolated) {
          const uploaded: Record<string, unknown>[] = [];
          for (const bf of browserFiles) {
            const u = await api.uploadFile(bf);
            uploaded.push({ ...u });
          }
          attached = [...attached, ...uploaded];
        }
      }
      if (isolated && attached.length) {
        const model = scope.modelId;
        const still = () => start === d.getGeneration() && id === scope.sessionId && model === scope.modelId;
        const receipts = await d.localFilesPrepare(attached, id, still);
        if (!receipts || !still()) return false;
        attached = receipts;
      }
      const before = state.messages.at(-1)?.id ?? 0, latest = state.turns.at(-1)?.id ?? 0;
      // WS 先到的用户消息才是提交证据；仅有 turn.started 或后续不同输入不能吞掉网络错误。
      confirmed = () => state.messages.some(m => m.id > before && m.session_id === id && m.thread_id == null &&
        m.sender_type === "user" && m.msg_type === "text" && m.turn_id != null && m.turn_id > latest &&
        m.content?.text === finalText &&
        JSON.stringify(m.content.attachments ?? []) === JSON.stringify(attached) &&
        sameRefs(m.content.refs, value.refs));
      // plan-20261217-kernel：建会话或上传期间不得用新项目、新凭据或另一模型发送旧草稿。
      const current = scope.models.find(m => m.id === scope.modelId);
      const ta3Send = isolated && ta3 && isTa3Eligible(scope, current?.id);
      if (isolated && (remote || current?.provider_authorized || ta3 || isTa3Model(current)) && (!remote || !revision || !current?.provider_authorized ||
        current.provider_revision !== revision || destination?.id !== current.id || session.model_id !== current.id ||
        !intendedProject || scope.projectId !== intendedProject || session.project_id !== intendedProject || unavailable(scope, current.id) ||
        (ta3 && (!ta3Send || !isTa3Model(current) || current.desktop_send_contract !== TA3_SEND_CONTRACT ||
          !!ta3SendError(scope, {
            modelId: current.id, mode: session.permission_mode, attachmentsCount: attached.length, refsCount: value.refs.length,
            manual, session, project: scope.projects.find(p => p.id === intendedProject),
          }))))) {
        scope.notify("项目、模型或授权已变化，草稿已保留。"); return false;
      }
      if(pendingBySession.has(id))return false;
      pendingId=id;pendingBySession.add(id);
      submittedKey=d.getKey();
      const turn = await api.createTurn({
        session_id: id,
        content: finalText,
        ...(remote ? { provider_revision: revision, project_id: intendedProject, client_request_id: crypto.randomUUID() } : {}),
        ...(ta3Send ? { ta3_send_intent: current?.desktop_agent_tools && (session.permission_mode === "agent" || session.permission_mode === "readonly" || session.permission_mode === "plan" || session.permission_mode === "workflow")
          ? "manual_tools_v1" : TA3_SEND_INTENT } : {}),
        attachments: attached.length ? attached : undefined,
        refs: value.refs.length ? value.refs : undefined,
        reasoning_effort: ta3Send ? undefined : (session.reasoning_effort ?? undefined),
        model_id: scope.modelId ?? session.model_id ?? undefined,
        mode: session.permission_mode ?? null,
      });
      if (turn.session_id !== id || !Number.isSafeInteger(turn.id) || turn.id<=0) return false;
      consumeAcknowledgedDraft();
      if (isolated) d.localFilesConsume(stagedForConsume);
      if (start !== d.getGeneration() || scope.sessionId !== id) return true;
      if (!state.turns.some(t => t.id === turn.id)) {
        const newer = (state.runId ?? 0) > turn.id || (state.turns.at(-1)?.id ?? 0) > turn.id;
        state.turns = joinTurns(state.turns, [turn]);
        if (!newer) {
          state.running = isRunningTurn(turn); state.runId = state.running ? turn.id : null;
          clearActiveError(id);
          state.error = undefined; state.errorTurnId = null; state.errorOwner = null;
          d.bumpSuggestionEpoch(); d.suggestion.value = null; d.suggestionError.value = "";
        }
      }
      d.refresh();
      return true;
    } catch (e) {
      if (d.getGeneration() !== start) return false;
      if (!confirmed()) {
        if (ta3 && e instanceof ApiError && e.status === 409 && !e.message.trim()) {
          d.error(new Error("Ta+3 发送被拒绝（409），未发送本次请求，草稿已保留。"));
        } else {
          d.error(e);
        }
        return false;
      }
      if (isolated) d.localFilesConsume(value.attachments);
      consumeAcknowledgedDraft();
      return true;
    } finally {
      if(pendingId!==undefined)pendingBySession.delete(pendingId);
      if (d.getGeneration() === start) busy.value = false;
    }
  };
}
