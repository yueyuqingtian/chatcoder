import { api } from "../api/client";
import { rejectQuestionSubmission } from "./questionDrafts";
import { normalizeApprovalMode, normalizeDraftMode } from "./drafts";
import { invalidateMessageHistory } from "./messageHistory";
import type { ServerEventName } from "@chatcoder/shared/events";
import { pendingActions, kindOfDetail } from "./pendingInteractions";
import type { CompactSummaryPayload } from "@chatcoder/shared/events";
import { type ChatState, type EventAction, type EventInput } from "./chat.contracts";
import { findSession, patchSession, setSessionRunning } from "./chat.lifecycle";
import { _clearPendingDeltas } from "./chat.stream";
import { chatRuntime } from "./chat.runtime";

const onGoalStopped = ({ set, get, payload }: EventInput) => {
    // plan-671: 目标模式事件（会话通道，作用于当前会话）——
    // goal.continued 后随后的 turn.started 接管运行态，此处只同步目标状态。
    const sid = get().currentSessionId;
    if (sid == null) return;
    const goalStatus = String(payload.status ?? "");
    const turnsUsed = Number(payload.turns_used ?? 0);
    set((s) => patchSession(s, sid, (x) => ({
      ...x,
      ...(goalStatus === "active" || goalStatus === "completed" || goalStatus === "cancelled"
        ? { goal_status: goalStatus } : {}),
      ...(typeof payload.text === "string" ? { goal_text: payload.text } : {}),
      ...(payload.turns_used != null ? { goal_turns_used: turnsUsed } : {}),
    })));
    return;
  };

const onWorkflowConflictResolved = () => {return;};

const onBgProcessExited = () => {return;};

const onMicroappHostPush = () => {return;};

const sessionEvents = {
  "merge.progress": ({ get, payload }: EventInput) => {
    /* plan-308-1542 需求3-A：AI 自动合并的实时进度。
     *
     * 后端 ai_merge_all 边执行边广播（prepare / detect / file_start / tool /
     * file_done / done），这里累积成进度行供合并弹窗渲染；
     * done 携带的 summary 作为汇总报告。
     * 会话归属校验：事件带 session_id 时只接受当前会话的（避免其它会话的合并串入）。
     */
    const mpSid = Number(payload.session_id ?? 0);
    if (mpSid && mpSid !== get().currentSessionId) return;
    get().applyMergeProgress(payload);
    return;
  },
  "context.folded": () => {return;},
  "compact.started": ({ set, payload }: EventInput) => {
    // v6.5: 压缩开始，前端显示"正在压缩上下文"反馈
    // v30: 记录触发占用信息，消息流顶部渲染"压缩中"卡片
    set({
      isCompacting: true,
      compactingInfo: {
        usedTokens: Number(payload.used_tokens ?? 0) || undefined,
        contextWindow: Number(payload.context_window ?? 0) || undefined,
        ratio: Number(payload.ratio ?? 0) || undefined,
      },
    });
    return;
  },
  "compact.summary": ({ set, payload }: EventInput) => {
    // v30: 压缩落库完成，记录阴影定价结果（供压缩完成卡片展示）
    set({ lastCompact: payload as CompactSummaryPayload });
    return;
  },
  "compact.completed": ({ set, get, payload }: EventInput) => {
    // v6.5: 压缩完成，关闭反馈提示；v30: 刷新消息流拿到 SUMMARY checkpoint 消息
    set((s) => ({
      isCompacting: false,
      compactingInfo: null,
      // compact.summary 事件可能先于 completed 到达；completed 兜底记录结果
      lastCompact: s.lastCompact ?? ((payload as Partial<CompactSummaryPayload>).compaction_id ? payload as CompactSummaryPayload : null),
    }));
    void get().refreshMessages();
    return;
  },
  "approval.request": ({ get, payload, isReplay }: EventInput) => {
    // plan-20261103-interactions：历史请求不显示，真实未决项由清单与全局实时通道恢复。
    if (isReplay) return;
    // plan-230-1144: 跨会话串线双保险——服务端已按 detail.session_id 精确路由，
    // 前端再校验一次：detail 携带的 session_id 与当前会话不一致时忽略
    // （历史遗留事件、多窗口重放等场景下防止提问/审批弹进错误的会话）。
    const detail = (payload.detail || {}) as Record<string, unknown>;
    const evtSid = Number(detail.session_id ?? 0);
    const curSid = get().currentSessionId;
    // 会话隔离：会话未就绪（首页）或事件属于其他会话时一律不入队。
    // 此前仅在 curSid != null 时校验，首页/切换瞬间到达的请求会进入当前队列并被
    // 快照进会话切片，表现为「A 会话的提问卡出现在 B 会话」。
    if (evtSid > 0 && evtSid !== curSid) return;
    // 作答草稿按 approvalId 键控，这里不动它（草稿只在本提问被作答 / 取消 / 回执时清）。
    // 切回会话时 WS 的 sync 会按序重放历史审批事件：若这里清草稿，中间那些已结束审批的
    // request 会把仍在等待的提问已填好的答案冲掉（“切走再回来草稿丢失”的根因）。
    const approvalId = String(payload.approval_id ?? "");
    if (curSid != null) pendingActions.noteRequest(curSid, approvalId, kindOfDetail(detail), detail);
    return;
  },
  "approval.response": ({ set, payload }: EventInput) => {
    // 审批结果广播回前端（含其他窗口），关闭本地审批横幅。
    // plan-75-332: 一并清掉解释内容（本次审批已结束，保留只会串到下个审批卡）。
    // 只清属于该审批的状态：切回会话时 sync 重放的历史回执不能误清当前仍在等待的提问及其草稿。
    const respondedId = String(payload.approval_id ?? "");
    // 会话隔离：回执到达即摘掉跨会话索引条目。全局通道会按广播的 session_id 再清一次，
    // 这里按 approvalId 兜底，保证回执丢失或延迟时卡片也不会复活。
    if (respondedId) pendingActions.clearByApprovalId(respondedId);
    set((s) => {
      const patch: Partial<ChatState> = {};
      const queue = s.approvalQueue.filter((x) => x.approvalId !== respondedId);
      if (queue.length !== s.approvalQueue.length) {
        patch.approvalQueue = queue;
        patch.pendingApproval = queue[0] ?? null;
      }
      if (s.approvalExplain?.approvalId === respondedId) patch.approvalExplain = null;
      return patch;
    });
    return;
  },
  "approval.explain.delta": ({ set, get, payload }: EventInput) => {
    // plan-75-332: 解释流式增量。按 approvalId 严格过滤——审批已被处理时
    // 后端仍可能推送尾部事件，不过滤会把内容写到已消失的卡片（下次审批复活）。
    const cur = get().approvalExplain;
    const aid = String(payload.approval_id ?? "");
    if (cur && aid && cur.approvalId === aid) {
      set({
        approvalExplain: {
          ...cur,
          status: "streaming",
          text: cur.text + String(payload.delta ?? ""),
        },
      });
    }
    return;
  },
  "approval.explain.done": ({ set, get, payload }: EventInput) => {
    const cur = get().approvalExplain;
    const aid = String(payload.approval_id ?? "");
    if (cur && aid && cur.approvalId === aid) {
      set({
        approvalExplain: {
          ...cur,
          status: "done",
          text: String(payload.text ?? cur.text),
          model: typeof payload.model === "string" ? payload.model : undefined,
          reasoningEffort:
            typeof payload.reasoning_effort === "string" ? payload.reasoning_effort : undefined,
        },
      });
    }
    return;
  },
  "approval.explain.error": ({ set, get, payload }: EventInput) => {
    const cur = get().approvalExplain;
    const aid = String(payload.approval_id ?? "");
    if (cur && aid && cur.approvalId === aid) {
      set({
        approvalExplain: {
          ...cur,
          status: "error",
          error: String(payload.message ?? "解释失败，请重试"),
        },
      });
    }
    return;
  },
  "session.updated": ({ set, payload }: EventInput) => {
    const sid = Number(payload.session_id ?? 0);
    const title = typeof payload.title === "string" ? payload.title : null;
    // v2.2 (plan-88): 执行结束后后端恢复 plan 模式 → 同步 permission_mode，
    // ComposerCore 据此把输入框切回「计划模式」。
    const pm = payload.permission_mode;
    // plan-75-332: 执行模式新三档（agent/plan/readonly）；旧值 default/accept_edits
    // 经 normalizeDraftMode 归一化，避免会话里留下菜单选不中的脏值。
    const permissionMode = typeof pm === "string" && pm ? normalizeDraftMode(pm) : null;
    // plan-75-332: 权限模式同步（多窗口/多端场景下其他端改动要跟随）
    const am = payload.approval_mode;
    const approvalMode = typeof am === "string" && am ? normalizeApprovalMode(am) : null;
    if (sid > 0 && (title || permissionMode || approvalMode)) {
      // plan-156-620：子会话也要同步（它不在 sessions 里，patchSession 会落到子会话桶）
      set((s) => patchSession(s, sid, (x) => ({ ...x,
        ...(title ? { title } : {}),
        ...(permissionMode ? { permission_mode: permissionMode } : {}),
        ...(approvalMode ? { approval_mode: approvalMode } : {}) })));
    }
    return;
  },
  "suggestion.created": ({ set, get, payload }: EventInput) => {
    // plan-156-619 S10：AI 在收尾时提了一条后续任务建议 → 消息流底部渲染卡片。
    // 只接受当前会话的事件（多会话并发时避免卡片串到别的会话）。
    const sid = Number(payload.session_id ?? 0);
    if (sid > 0 && sid !== get().currentSessionId) return;
    const suggestionId = Number(payload.suggestion_id ?? 0);
    if (suggestionId <= 0) return;
    // 订阅重放会把历史上的 suggestion.created 再投递一遍——已取消 / 已接受的建议若直接渲染，
    // 重进会话后卡片又冒出来，再点取消还报「该建议已处理过」。事件只当作「有新建议」的信号，
    // 是否展示以后端当前的 pending 为准（建议先落库再广播，核对必然看得到真正的新建议）。
    const evSid = sid > 0 ? sid : get().currentSessionId;
    const fromEvent = {
      id: suggestionId,
      session_id: sid,
      turn_id: payload.turn_id != null ? Number(payload.turn_id) : null,
      title: String(payload.title ?? "下一步建议"),
      summary: String(payload.summary ?? ""),
      steps: Array.isArray(payload.steps) ? payload.steps.map((s) => String(s)) : [],
      mode: String(payload.mode ?? "agent"),
      rationale: payload.rationale ? String(payload.rationale) : undefined,
    };
    if (evSid == null) return;
    void api.getLatestSuggestion(evSid).then((res) => {
      if (get().currentSessionId !== evSid) return;
      set({ pendingSuggestion: res.suggestion ?? null });
    }).catch(() => {
      // 核对失败：宁可展示（点取消时遇到「已处理过」会自动清掉），也不吞掉新建议
      if (get().currentSessionId === evSid) set({ pendingSuggestion: fromEvent });
    });
    return;
  },
  "session.completed": ({ set, get, payload }: EventInput) => {
    const sid = Number((payload as { session_id?: unknown }).session_id ?? 0);
    // v39: 后台子代理仍在跑时保持“运行中”（转圈 + 等待子代理结束…）——
    // 此前无条件摘除运行标记，子代理续跑期间界面误显为空闲；
    // 待 subagent.pending=0 事件到达再摘除。
    const subPending = Math.max(0, Number((payload as { subagent_pending?: unknown }).subagent_pending ?? 0));
    // v1.1: 本地立即摘除转圈标记，避免等待 REST
    set((s) => {
      // v2.2: 仅当完成的就是当前会话才复位视图运行态——
      // 后台会话的 session.completed 只更新其列表标记，不串扰当前会话。
      const isCurrent = sid === s.currentSessionId;
      return {
        ...(isCurrent ? { isRunning: false, runningTurnId: null, pendingSubagents: subPending } : {}),
        ...(sid ? patchSession(s, sid, (x) => setSessionRunning(x, subPending > 0)) : {}),
      };
    });
    // 仅当前会话需要立即刷新 turn/task（后台会话切回时由 switchSession 的 refresh 补齐）
    if (sid === get().currentSessionId) {
      get().refreshTurns();
      get().refreshTasks();
    }
    // 完成态回读仅属于本轮的这一行。唤醒、标题推送、同号复用或再次完成都会换掉行对象，
    // 迟到的 HTTP 不应覆盖更新后的资料，也不能让等待中的子代理误报空闲。
    const observed = sid ? findSession(get(), sid) : undefined;
    if (!observed) return;
    void api.getSession(sid).then((updated) => {
      if (updated.id !== sid || findSession(get(), sid) !== observed) return;
      set((s) => patchSession(s, sid, () => subPending > 0
        ? { ...updated, has_running: true, running_started_at: observed.running_started_at }
        : updated));
    }).catch(() => { /* 标题刷新失败不影响已完成的会话 */ });
    return;
  },
  "goal.updated": onGoalStopped,
  "goal.completed": onGoalStopped,
  "goal.continued": onGoalStopped,
  "goal.stopped": onGoalStopped,
  "error": ({ set, payload }: EventInput) => {set({ error: String((payload as { message?: string }).message ?? "未知错误") });
    return;},
  "ack": ({ payload }: EventInput) => {
    const ref = String(payload.ref ?? "");
    if (ref && payload.resolved === true) pendingActions.clearByApprovalId(ref);
    if (ref && payload.resolved === false) {
      rejectQuestionSubmission(ref, String(payload.error ?? "回答提交失败，请重试。"));
    }
    return;
  },
  "sync.response": ({ set, get, payload }: EventInput) => {
    const count = Number(payload.count ?? 0);
    if (payload.reset_required && get().currentSessionId != null) invalidateMessageHistory(get().currentSessionId!);
    if (count > 0 || payload.reset_required) {
      // plan-568-2333：只有「没有运行中轮次」时才能清空流式缓冲。服务端不把
      // token/thinking 增量写入补偿缓冲（见 gateway/ws.py 的 _STREAM_NO_BUFFER_EVENTS），
      // 所以运行中清空不会补回任何内容，只会把当前正在输出的正文与思考整段抹掉，
      // 直到 token.done 的 full_text 到达才跳回来。运行中改为只刷新列表态。
      if (!get().isRunning) {
        _clearPendingDeltas();
        set({ streamingBuffers: {}, thinkingBuffers: {} });
      }
      void get().refreshMessages();
      void get().refreshTurns();
      void get().refreshTasks();
    }
    // plan-20261103-interactions：清单统一校对索引；请求期间的实时事件及作答优先。
    const pendingSid = get().currentSessionId;
    const navigation = chatRuntime._sessionNavigationVersion;
    const startedAt = pendingActions.snapshotVersion();
    if (pendingSid != null) {
      void api.getPendingApprovals().then((res) => {
        if (get().currentSessionId !== pendingSid || navigation !== chatRuntime._sessionNavigationVersion) return;
        pendingActions.reconcile(res.items, startedAt, pendingSid);
      }).catch(() => { /* 保留实时状态，后续连接时再校对 */ });
    }
    return;
  },
  "workflow.wakeup": onWorkflowConflictResolved,
  "workflow.run.updated": onWorkflowConflictResolved,
  "workflow.node.updated": onWorkflowConflictResolved,
  "workflow.gate.opened": onWorkflowConflictResolved,
  "workflow.log.appended": onWorkflowConflictResolved,
  "workflow.conflict.detected": onWorkflowConflictResolved,
  "workflow.conflict.resolved": onWorkflowConflictResolved,
  "bg.process.started": onBgProcessExited,
  "bg.process.exited": onBgProcessExited,
  "microapp.host.response": onMicroappHostPush,
  "microapp.host.push": onMicroappHostPush,
} satisfies Partial<Record<ServerEventName, EventAction>>;

export { sessionEvents };
