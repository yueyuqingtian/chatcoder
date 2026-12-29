import { pauseRecovered } from "./queuePause";
import { receipt,uncheckedInput } from "./inputReceipt";
import { api } from "../api/client";
import type { AttachmentInfo, MergeReportOut } from "../api/client";
import { hasMessageId } from "../utils/messageChanges";
import { refreshMessageWindow } from "./messageHistory";
import { type ChatGet, type ChatSet, type ChatState } from "./chat.contracts";
import { TURN_ENDED_STATUS, _stoppingTurnIds, countPendingSubagents, mergeSubagentMeta } from "./chat.lifecycle";
import { _appendOrdered, _mergeRefreshed, pairOptimisticMessages } from "./chat.merge";
import { _withQueuedInputs } from "./chat.recovery";
import { chatRuntime } from "./chat.runtime";

function createRefreshActions(set: ChatSet, get: ChatGet) {
  return {

    loadSessionSubagents: async () => {
      const sid = get().currentSessionId;
      if (!sid) return;
      try {
        const list = await api.listSessionSubagents(sid);
        const st = get();
        // plan-20261019-subagent-ghost: 迟到响应不得写进已切换的会话视图（串会话）。
        // 归位到发起会话的切片——切回该会话时仍是最新数据，当前会话不被污染。
        // 切片在 set 内部读取，避免请求期间该会话的其它更新被外部快照覆盖。
        if (st.currentSessionId !== sid) {
          set((s) => {
            const slice = s.sessionState[sid];
            if (!slice) return {};
            // plan-565-2323 G11：该会话本地已结束的轮次——用于裁剪列表里已不存在的残留运行条目
            const ended = new Set(
              (slice.turns ?? []).filter((t) => TURN_ENDED_STATUS.has(String(t.status))).map((t) => t.id),
            );
            const meta = mergeSubagentMeta(slice.subagentMeta, list, ended);
            return {
              sessionState: {
                ...s.sessionState,
                [sid]: { ...slice, subagentMeta: meta, pendingSubagents: countPendingSubagents(meta) },
              },
            };
          });
          return;
        }
        set((s) => {
          const ended = new Set(
            (s.turns ?? []).filter((t) => TURN_ENDED_STATUS.has(String(t.status))).map((t) => t.id),
          );
          const meta = mergeSubagentMeta(s.subagentMeta, list, ended);
          // v39: 依据合并后的状态统计运行中子代理数——切回会话/断线重连后
          // 「等待子代理结束…」状态可恢复（终态不回退，口径与卡片一致）。
          return { subagentMeta: meta, pendingSubagents: countPendingSubagents(meta) };
        });
      } catch { /* 非阻塞 */ }
    },

    refreshMessages: async () => {
      const { currentSessionId } = get();
      if (!currentSessionId) return;
      try {
        const result = await refreshMessageWindow(currentSessionId, get().messages);
        if (!result.current()) return;
        if (get().currentSessionId !== currentSessionId) return;
        set((s) => (
          s.currentSessionId !== currentSessionId
            ? {}
            : { messages: _mergeRefreshed(s.messages, result.items, result.checkedIds) }
        ));
        if (get().currentSessionId === currentSessionId) result.commit();
      } catch (e) {
        // 切走会话时 abortMessageHistory 会中止本请求（AbortError），旧会话的迟到错误
        // 不得写进当前会话的全局 error（会被 Toast 弹成红色错误条）；主动中止本身也不算失败。
        if (get().currentSessionId !== currentSessionId) return;
        if (e instanceof DOMException && e.name === "AbortError") return;
        set({ error: String(e) });
      }
    },

    refreshTurns: async () => {
      const { currentSessionId } = get();
      if (!currentSessionId) return;
      try {
        const turns = await api.listTurns(currentSessionId, true);
        if (get().currentSessionId !== currentSessionId) return;
        const stopping = new Set(turns.filter((t) => _stoppingTurnIds.has(t.id)).map((t) => t.id));
        const running = turns.find((t) => t.status === "running" && !stopping.has(t.id));
        const interrupted = turns.find((t) => t.status === "interrupted");
        set({
          turns: turns.map((t) => (stopping.has(t.id) && t.status === "running"
            ? { ...t, status: "interrupted" }
            : t)),
          runningTurnId: running?.id ?? null,
          isRunning: Boolean(running),
          // plan-723-3029 R3：真实运行态落地，行为口的「可能在跑」提示完成使命
          runtimeHintTurnId: null,
          interruptedTurnId: interrupted?.id ?? (stopping.size ? [...stopping][0] : null),
        });
      } catch (e) {
        if(get().currentSessionId===currentSessionId)set({ error: String(e) });
      }
    },

    refreshTasks: async () => {
      const { currentSessionId } = get();
      if (!currentSessionId) return;
      try {
        const tasks = await api.listSessionTasks(currentSessionId);
        if (get().currentSessionId !== currentSessionId) return;
        // v38 (plan-482): 系统不再预拆分（无 proposed group），任务卡由 todo_write 清单驱动
        set({ tasks });
      } catch (e) {
        if(get().currentSessionId===currentSessionId)set({ error: String(e) });
      }
      if(get().currentSessionId===currentSessionId)void get().refreshArtifacts();
    },

    refreshArtifacts: async () => {
      const { currentSessionId } = get();
      if (!currentSessionId) return;
      try {
        const artifacts = await api.listSessionArtifacts(currentSessionId);
        if (get().currentSessionId !== currentSessionId) return;
         set({ artifacts });
      } catch (e) {
        if(get().currentSessionId===currentSessionId)set({ error: String(e) });
      }
    },

    // v40: 回填通道按 key（"home"/"new"/sessionId）隔离——仅目标输入框实例消费一次
    setComposerDraft: (key, text) => set({ composerBackfill: { key, text, attachments: [] } }),
    appendComposerDraft: (text) => {
      const toAppend = (text || "").trim();
      if (!toAppend) return;
      const sid = get().currentSessionId;
      const key = sid != null ? String(sid) : "home";
      const prev = get().composerBackfill;
      const base = prev && prev.key === key ? prev : { key, text: "", attachments: [] as AttachmentInfo[] };
      const merged = base.text.trim() ? `${base.text.trim()}\n\n${toAppend}` : toAppend;
      set({ composerBackfill: { ...base, text: merged } });
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("chatcoder:focus-composer"));
      }
    },
    addComposerBrowserRef: (ref) => set((s) => ({ composerBrowserRefs: [...s.composerBrowserRefs, ref] })),
    removeComposerBrowserRef: (id) => set((s) => ({ composerBrowserRefs: s.composerBrowserRefs.filter((r) => r.id !== id) })),
    clearComposerBrowserRefs: (sessionId) => set((state) => ({
      composerBrowserRefs: sessionId === undefined ? [] : state.composerBrowserRefs.filter((ref) => ref.sessionId != null && ref.sessionId !== sessionId),
    })),
    clearError: () => set({ error: null }),
    setFlowError: (text, turnId = null) => set({ flowError: { text: String(text), turnId, at: Date.now() } }),
    clearFlowError: () => set({ flowError: null }),
    // plan-41-228：末尾错误卡关闭 → 同步隐藏该 turn 内的 ERROR 消息（同一条错误只呈现一次）
    dismissTurnError: (turnId) => {
      if (turnId == null || get().hiddenTurnErrors.includes(turnId)) return;
      set((s) => ({ hiddenTurnErrors: [...s.hiddenTurnErrors, turnId] }));
    },
    resetMergeProgress: () => set({ mergeProgress: null }),
    applyMergeProgress: (payload) => set((s) => {
      // plan-308-1542 需求3-A：把 merge.progress 累积成"像消息流一样"的进度行。
      const mergeId = String(payload.merge_id ?? "");
      const phase = String(payload.phase ?? "");
      const detail = String(payload.detail ?? payload.reason ?? "");
      const path = payload.path != null ? String(payload.path) : null;
      const tool = payload.tool != null ? String(payload.tool) : null;
      const prev = s.mergeProgress;
      // 新的 merge_id 到来即开启一轮新进度
      const base = prev && prev.mergeId === mergeId
        ? prev
        : { mergeId, running: true, lines: [], report: null };
      const okVal = typeof payload.ok === "boolean" ? payload.ok : null;
      // 进度行文本：阶段 + 文件 + 工具 + 说明（紧凑可读）
      const labelMap: Record<string, string> = {
        prepare: "准备", detect: "git 分析", file_start: "开始", tool: "工具",
        file_done: "完成", apply: "提交", done: "结束", error: "出错",
      };
      let text = `[${labelMap[phase] ?? phase}]`;
      if (payload.index != null && payload.total != null) text += ` ${payload.index}/${payload.total}`;
      if (path) text += ` ${path}`;
      if (tool) text += ` · ${tool}`;
      if (detail) text += ` — ${detail}`;
      if (payload.elapsed_ms != null) text += ` (${payload.elapsed_ms}ms)`;
      const lines = [...base.lines, { phase, text, at: Date.now(), ok: okVal, path, tool }];
      return {
        mergeProgress: {
          mergeId,
          running: phase !== "done" && phase !== "error",
          lines: lines.slice(-500),  // 上限防内存膨胀
          report: (payload.summary as MergeReportOut | null) ?? base.report,
        },
      };
    }),

    requestScrollTo: (target) => set({ scrollTarget: { ...target } }),
    clearScrollTarget: () => set({ scrollTarget: null }),

    updateQueuedInput: (id, patch) => {
      set((s) => ({
        queuedInputs: patch === null
          ? s.queuedInputs.filter((q) => q.id !== id)
          : s.queuedInputs.map((q) => (q.id === id ? { ...q, ...patch } : q)),
      }));
    },

    /** plan-547: 立即发送——注入运行中的 turn（下次 LLM 调用前传达）；
     * 无运行 turn 时等效出队直发；失败仅在服务明确未接收后改发；未知回执暂停此条。 */
    flushQueuedInput: async (id) => {
      const st = get();
      const sessionId = st.currentSessionId;
      const q = st.queuedInputs.find((x) => x.id === id);
      if (!q || q.flushing || q.deliveryUnknown || sessionId == null) return;
      const dispatch=async()=>{
        let queued=false, unconfirmed=false;
        const tid=await get().sendTurn(q.content,q.attachments,q.reasoningEffort,q.mode,q.modelId,q.refs,"immediate",()=>{queued=true;},()=>{unconfirmed=true;});
        if(tid==null&&!queued)set(s=>_withQueuedInputs(s,sessionId,list=>list.some(x=>x.id===id)?list:[{...q,deliveryUnknown:unconfirmed},...list]));
      };
      if (st.runningTurnId == null) {
        set((s) => ({ queuedInputs: s.queuedInputs.filter((x) => x.id !== id) }));
        await dispatch();
        return;
      }
      const targetTurnId = st.runningTurnId;
      set((s) => ({
        queuedInputs: s.queuedInputs.map((x) => (x.id === id ? { ...x, flushing: true } : x)),
      }));
      try {
        const res = await api.injectTurnInput(targetTurnId, {
          request_id: q.id,
          content: q.content,
          attachments: q.attachments,
          model_id:q.modelId??undefined,
          refs: q.refs,
        });
        const result=receipt(res);
        if(result==="unknown")throw new Error(uncheckedInput);
        if(result==="accepted"){
          /* 注入已确认入队：按 id 从**发起会话**的队列摘除。
           * 不能只依赖 user_input.injected 事件：它没有 session_id，切走会话后过滤不到原会话切片，
           * 那条 flushing 项会在回去后被 _drainQueue 当成普通队头再发一次（同一条消息发两遍）。 */
          set((s) => _withQueuedInputs(s, sessionId, (list) => list.filter((x) => x.id !== id)));
          return;
        }
        /* plan-20261120-queue-message-mode：注入在途时用户可能已经切走会话。
         * 后端明确返回 queued=false（turn 已结束、落库副本已软删），所以先复位在途标记并留在
         * 原会话队列里等 turn 结束时续发——绝不能被 _drainQueue 当成「已送达」丢掉。 */
        if(get().currentSessionId===sessionId)await get().refreshTurns();
        set((s) => _withQueuedInputs(s, sessionId,
          (list) => list.map((x) => (x.id === id ? { ...x, flushing: false } : x))));
        if(get().currentSessionId!==sessionId||get().runningTurnId===targetTurnId
          ||!get().queuedInputs.some(item=>item.id===id&&!item.paused))return;
        // turn 恰好已结束：摘掉队列项，经 sendTurn(..., "immediate") 立即发送
        set((s) => ({ queuedInputs: s.queuedInputs.filter((x) => x.id !== id) }));
        await dispatch();
      }catch{
        // 若 WS 已确认，原条目已移除；不能因后到的网络错误把它复活。
        set(s=>_withQueuedInputs(s,sessionId,list=>list.map(item=>item.id===id?
          {...item,flushing:false,deliveryUnknown:true}:item)));
        if(get().currentSessionId===sessionId&&get().queuedInputs.some(item=>item.id===id)){
          set({error:uncheckedInput});
          void get().refreshMessages();
        }
      }
    },

    _drainQueue: async () => {
      const owner=get().currentSessionId;
      if(!owner||chatRuntime.drainingSessions.has(owner))return;
      chatRuntime.drainingSessions.add(owner);
      try {
        // plan-547: 循环 drain——发送成功后 isRunning=true 自然退出；
        // 发送失败（返回 null）时队头放回并停止，等待下次触发，消息不丢。
        for (;;) {
          const { queuedInputs, isRunning, runtimeHintTurnId, currentSessionId, pendingPlan } = get();
          /* 计划等待确认不是结束态，不能提前消费后续消息。
           * plan-723-3029 R3：hint 存在时也不要出队——先 pop 再调 sendTurn 的话，sendTurn 会因「可能在跑」
           * 把这一条重新塞回队尾，下面的失败回滚又把同一条放到队头，同一条消息会变成队列里的两份。 */
          if (!currentSessionId || isRunning || runtimeHintTurnId != null || pendingPlan || currentSessionId!==owner || chatRuntime.sendingSessions.has(owner)) return;
          const next = queuedInputs[0];
          if (!next) return;
          // 注入请求在途（flushing）：既不能重发也不能出队，等 HTTP 结果复位或摘除后再续发。
          if (next.flushing||next.deliveryUnknown||next.paused) return;
          const paused = pauseRecovered(get(), owner);
          if (paused) { set({ queuedInputs: paused }); return; }
          set((s) => ({ queuedInputs: s.queuedInputs.slice(1) }));
          let queued=false, unconfirmed=false;
          const turnId=await get().sendTurn(next.content,next.attachments,next.reasoningEffort,next.mode,
            next.modelId,next.refs,"queue",()=>{queued=true;},()=>{unconfirmed=true;});
          if (turnId == null) {
            if(!queued)set(s=>_withQueuedInputs(s,owner,list=>list.some(q=>q.id===next.id)?list:
              [{...next,deliveryUnknown:unconfirmed},...list]));
            return;
          }
        }
      } finally {
        chatRuntime.drainingSessions.delete(owner);
      }
    },

    addMessage: (msg) => {
      set((state) => {
        // 去重：相同 ID 直接跳过
        if (hasMessageId(state.messages, msg.id)) return {};
        // 处理乐观消息替换：后端真实用户消息到达时，用它的 id 顶替对应的占位
        // plan-549-2281 复盘：替换口径统一走 pairOptimisticMessages——临时 id 不再是 Date.now()，
        // 判据也不再是「超大 ID」魔法值；单条到达时与整表合并用的是同一套「已确认集合 + 一对一消费」。
        const isUserMsg = msg.sender_type === "user";
        if (isUserMsg) {
          const { pairs } = pairOptimisticMessages(state.messages, [msg]);
          const pairedId = pairs.size > 0 ? [...pairs.keys()][0] : null;
          const optimisticIdx = pairedId == null ? -1 : state.messages.findIndex((m) => m.id === pairedId);
          if (optimisticIdx >= 0) {
            const newMessages = [...state.messages];
            newMessages.splice(optimisticIdx, 1, msg); // 原位替换，保持顺序
            return { messages: newMessages };
          }
        }
        // 按 ID 升序插入（后端按 id asc 投递，常规直接追加 O(1)，仅乱序兜底排序）
        return { messages: _appendOrdered(state.messages, msg) };
      });
    },
  } satisfies Partial<ChatState>;
}

export { createRefreshActions };
