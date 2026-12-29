import { TurnReceipt } from "./turnReceipt";
import { api, ApiError } from "../api/client";
import type { MessageOut } from "../api/client";
import { wsClient } from "../api/ws";
import { questionAttachmentRefs } from "./questionDrafts";
import { inputRequestId,receipt,uncheckedInput } from "./inputReceipt";
import { planMode } from "../../../frontend/src/core/planMode";
import { pendingActions } from "./pendingInteractions";
import { type ChatGet, type ChatSet, type ChatState } from "./chat.contracts";
import { _clearHeartbeat, _hasOtherRunningSession, _startHeartbeat, _stoppingTurnIds, findSession, patchSession, setSessionRunning } from "./chat.lifecycle";
import { chatRuntime } from "./chat.runtime";
import { nextOptimisticMessageId } from "./chat.merge";
import { _clearPendingDeltas } from "./chat.stream";
import { _snapshotSlice } from "./chat.snapshot";

function createSubmissionActions(set: ChatSet, get: ChatGet) {
  return {

    sendTurn: async (content, attachments, reasoningEffort, mode, modelId, refs, delivery = "queue", queued, uncertain) => {
      // plan-723-3029 R3：runtimeHintTurnId 只用于行为口判定（见 ChatState 上的注释）
      const { currentSessionId, isRunning, runtimeHintTurnId } = get();
      if (!currentSessionId || get().sessionLoading || get().sessionLoadError) return null;
      // 空态新会话可能在 WS 建连前就收到首条消息，先本地投影标题，避免等待事件丢失。
      const currentSession = findSession(get(), currentSessionId);
      const navigation=chatRuntime._sessionNavigationVersion;
      const sameOwner=()=>!currentSession?.created_at||findSession(get(),currentSessionId)?.created_at===currentSession.created_at;
      const sameView=()=>navigation===chatRuntime._sessionNavigationVersion&&get().currentSessionId===currentSessionId&&sameOwner();
      if (currentSession && !currentSession.title && get().messages.length === 0 && content.trim()) {
        const title = content.trim().replace(/\n/g, " ").slice(0, 30);
        set((s) => patchSession(s, currentSessionId, (x) => ({ ...x, title })));
      }
      // v14: 支持「只发附件不带文字」——只要 content 或 attachments 有其一即可发送
      const hasText = Boolean(content && content.trim());
      const hasAtts = Array.isArray(attachments) && attachments.length > 0;
      if (!hasText && !hasAtts) return null;
      // v2.2: 输入队列——运行中发送的消息进入队列，当前 turn 完成后自动续发
      if (chatRuntime.sendingSessions.has(currentSessionId)) {
        // 并发保护（如 turn 结束事件连续触发）：放回队头不丢失
        set((s) => ({
          queuedInputs: [{
            id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            content, attachments, reasoningEffort, mode, modelId, refs,
          }, ...s.queuedInputs],
        }));
        queued?.();
        return null;
      }
      /* plan-723-3029 R3：hint 存在时同样走运行中分支——复位窗口里后端 turn 可能仍在跑，
       * 直发 api.createTurn 会双发（后端 create_turn 无会话级并发守卫，engine.start_turn 只防同 turn 重入）。 */
      if (isRunning || runtimeHintTurnId != null) {
        if (delivery !== "immediate") {
          set((s) => ({
            queuedInputs: [...s.queuedInputs, {
              id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              content,
              attachments,
              reasoningEffort,
              mode,
              modelId,
              refs,
            }],
          }));
          queued?.();
          return null;
        }

        // plan-20261120-queue-message-mode：立即发送——注入运行中的 turn（不进入排队托盘）
        const findBackendRunningTurnId = async (): Promise<number|null|undefined> => {
          try {
            const turns = await api.listTurns(currentSessionId);
            const running = turns
              .filter((t) => t.status === "running")
              .sort((a, b) => b.id - a.id)[0];
            return running ? running.id : null;
          }catch{
            // 活跃轮次未查明，不等同已结束。不得据此新开另一轮。
            if(sameView())set({error:"未能确认当前任务状态。请检查连接后再发送。"});
            return undefined;
          }
        };

        const tryInjectToTurn = async (targetTurnId: number): Promise<{ injected: boolean; notRunning: boolean }> => {
          if(!sameView())return {injected:false,notRunning:false};
          const optimisticId = nextOptimisticMessageId();
          const optimisticInjectedMsg: MessageOut = {
            id: optimisticId,
            session_id: currentSessionId,
            turn_id: targetTurnId,
            thread_id: null,
            sender_type: "user",
            sender_id: null,
            msg_type: "text",
            content: {
              text: content || "",
              ...(hasAtts ? { attachments } : {}),
              ...(refs && refs.length > 0 ? { refs } : {}),
            },
            token_usage: 0,
            created_at: new Date().toISOString(),
          };
          const showOptimistic = get().currentSessionId === currentSessionId;
          if (showOptimistic) get().addMessage(optimisticInjectedMsg);
          const removeOptimistic = () => {
            if (get().currentSessionId !== currentSessionId) return;
            set((s) => ({ messages: s.messages.filter((m) => m.id !== optimisticId) }));
          };
          try {
            const res = await api.injectTurnInput(targetTurnId, {
              request_id:inputRequestId(),
              content,
              attachments,
              model_id: modelId ?? undefined,
              refs,
            });
            const outcome=receipt(res);
            if(outcome==="accepted")return {injected:true,notRunning:false};
            if(outcome==="stopped"){
              removeOptimistic();
              return {injected:false,notRunning:true};
            }
          }catch{
            // HTTP 中断不等同业务拒绝。相同文字可能是旧消息，不能据此认领或盲重发。
          }
          removeOptimistic();
          uncertain?.();
          if(sameView()){
            set({error:uncheckedInput});
            void get().refreshMessages();
          }
          return {injected:false,notRunning:false};
        };

        let targetTurnId = get().runningTurnId ?? get().runtimeHintTurnId;
        if (targetTurnId == null) {
          const resolved=await findBackendRunningTurnId();
          if(resolved===undefined||!sameView())return null;
          targetTurnId=resolved;
        }
        if (targetTurnId != null) {
          const first = await tryInjectToTurn(targetTurnId);
          if (first.injected) return targetTurnId;
          if (!first.notRunning) return null;
          // 原 turn 恰好结束：再查一次后端是否已开启新 turn，若已彻底空闲则回落新建 turn
          const nextRunningId = await findBackendRunningTurnId();
          if(nextRunningId===undefined||!sameView())return null;
          if(nextRunningId===targetTurnId){
            set({error:"任务状态正在同步，请先核对会话再发送。"});
            return null;
          }
          if (nextRunningId != null) {
            const retry = await tryInjectToTurn(nextRunningId);
            if (retry.injected) return nextRunningId;
            // 两个轮次先后结束，此时不能猜测第三个轮次是否已开始。
            if(retry.notRunning&&sameView())set({error:"任务已切换，请核对当前会话后再发送。"});
            return null;
          }
        }
        // 后端已无运行中 turn：清理陈旧运行态，直接走下方新建 turn 流程立即发出
        if (sameView()) {
          _clearHeartbeat();
          set((s) => ({
            isRunning: false,
            runningTurnId: null,
            runtimeHintTurnId: null,
            ...patchSession(s, currentSessionId, (x) => setSessionRunning(x, false)),
          }));
        }
      }
      if(!sameView())return null;
      chatRuntime.sendingSessions.add(currentSessionId);
      // 立即添加用户消息到本地状态，实现即时显示（流式体验）
      const optimisticUserMsg: MessageOut = {
        // plan-549-2281 复盘：临时 id 用单调自增序列，不再用 Date.now()——
        // 同毫秒两条（连发 / 队列续发）会拿到相同 id，被 addMessage 的去重直接吞掉。
        id: nextOptimisticMessageId(),
        session_id: currentSessionId,
        turn_id: null, // turn_id 稍后由 WebSocket 事件回填
        thread_id: null,
        sender_type: "user",
        sender_id: null,
        msg_type: "text",
        content: hasAtts ? { text: content || "", attachments } : { text: content },
        token_usage: 0,
        created_at: new Date().toISOString(),
      };
      get().addMessage(optimisticUserMsg);
      // v26/v38: 新消息开始 = 旧方案提案失效（但旧计划卡片仍保留在 plansByTurn 时间线上，不被随意覆盖）
      const prevPending = get().pendingPlan;
      set((s) => ({
        isRunning: true,
        pendingPlan: null,
        pendingPlanTurn: null,
        // 发新消息 = 默认放弃上一条「下一步建议」：卡片立即消失（后端在建 turn 时同步置为已取消）
        pendingSuggestion: null,
        ...(prevPending?.turnId != null && s.plansByTurn[prevPending.turnId]
          ? {
              plansByTurn: {
                ...s.plansByTurn,
                [prevPending.turnId]: {
                  ...s.plansByTurn[prevPending.turnId],
                  // 若之前未确认，标记为已调整/取消；已确认/已完成的保持原状态不变
                  status: s.plansByTurn[prevPending.turnId].status === "awaiting_confirmation" ? "cancelled" : s.plansByTurn[prevPending.turnId].status,
                },
              },
            }
          : {}),
        // plan-560-2311 E5：运行态一律走 patchSession（同时覆盖子会话桶），不再直写 s.sessions.map
        ...patchSession(s, currentSessionId, (x) => setSessionRunning({ ...x, last_activity_at: new Date().toISOString() }, true)),
      }));
      _startHeartbeat();
      const flight = new TurnReceipt(optimisticUserMsg.id);
      chatRuntime.turnReceipts.set(currentSessionId, flight);
      // 只在真正发起新一轮时清旧标记。HTTP 回来时首帧甚至整轮可能已到。
      _clearPendingDeltas();
      try {
        const turn = await api.createTurn({ session_id: currentSessionId, content, attachments, reasoning_effort: reasoningEffort, mode, model_id: modelId ?? undefined, refs });
        /* plan-549-2281 复盘（plan-560-2311 E5 同类漏洞的补齐）：建 turn 的响应同样不认会话归属。
         *
         * 发送后立刻切会话（或 _drainQueue 续发期间切走）时，`currentSessionId` 已经是新会话，
         * 而这里会把**旧会话**的 turn 追加进新会话的 turns、把 runningTurnId 指向别的会话的 turn、
         * isRunning 置真——新会话凭空被判成「运行中」。refreshMessages / refreshTurns /
         * refreshTasks / loadRevertLock 早都有归属校验，唯独发送路径漏了。
         *
         * 处理原则与 E5 一致：顶层运行态只属于当前会话；会话自己的列表态（左栏转圈、
         * 最近活动时间）照常更新，因为任务确实开跑了。 */
        if(!sameOwner())return turn.id;
        const stillOnSession = sameView();
        const state = get();
        const view = state.currentSessionId === currentSessionId ? state : state.sessionState[currentSessionId];
        if (_stoppingTurnIds.has(turn.id) || flight.superseded(turn.id, view)) return turn.id;
        set((s) => ({
          ...(stillOnSession
            ? {
                turns: s.turns.some(t => t.id === turn.id) ? s.turns : [...s.turns, turn],
                runningTurnId: turn.id,
                isRunning: true,
                interruptedTurnId: null,
              }
            : {}),
          // 发送消息后，乐观将当前会话置为运行中转圈状态（列表态与是否当前会话无关）
          ...patchSession(s, currentSessionId, (x) => setSessionRunning(x, true)),
          // v7: /plan 不再立即弹确认框——记录待确认 plan turn，
          // 等后端真正生成 plan 文档并 turn.completed 后才弹出确认弹窗
          ...(stillOnSession && mode === "plan" ? { pendingPlanTurn: { turnId: turn.id, task: content } } : {}),
        }));
        if (stillOnSession) _startHeartbeat();
        return turn.id;
      } catch (e) {
        /* plan-549-2281 复盘：失败分支同理——切走后再无条件清运行态，会把**新会话**
         * 正在跑的 turn 的运行态一起清掉（它的 turn.completed 尚未到达）。 */
        if(!(e instanceof ApiError)||e.status===408||e.status>=500)uncertain?.();
        if(!sameOwner())return null;
        const state = get();
        const stillOnSession = state.currentSessionId === currentSessionId;
        const owner = stillOnSession ? state : state.sessionState[currentSessionId];
        // 已有配对落库 + 同轮 WS：保留 WS 结果。网络回执仍不确定，不清新草稿、不自动重发。
        if (flight.witnessed()) return null;
        // 另一个来源已开轮时，失败只撤自己的占位，不终止真实任务。
        if (owner?.runningTurnId != null) {
          if (stillOnSession) {
            set(s => ({ messages: s.messages.filter(m => m.id !== optimisticUserMsg.id) }));
            get().setFlowError(String(e), null);
          } else {
            set(s => {
              const slice = s.sessionState[currentSessionId];
              if (!slice) return {};
              return { sessionState: { ...s.sessionState, [currentSessionId]: {
                ...slice, messages: slice.messages.filter(m => m.id !== optimisticUserMsg.id),
                flowError: { text: String(e), turnId: null, at: Date.now() },
              } } };
            });
          }
          return null;
        }
        if (stillOnSession) {
          // v23: 发送失败回退乐观运行态（左侧转圈同步摘除）
          if (!_hasOtherRunningSession(currentSessionId)) _clearHeartbeat();
          set((s) => ({
            isRunning: false, runningTurnId: null, pendingPlan: null, pendingPlanTurn: null,
            messages: s.messages.filter((m) => m.id !== optimisticUserMsg.id),
            ...patchSession(s, currentSessionId, (x) => setSessionRunning(x, false)),
          }));
        } else {
          // 已切走：只回退该会话自己的列表运行态；全局心跳留给仍在跑的会话
          set((s) => patchSession(s, currentSessionId, (x) => setSessionRunning(x, false)));
          if (!_hasOtherRunningSession(currentSessionId)) _clearHeartbeat();
        }
        // plan-308-1542 需求1：发送失败属任务执行类错误——只进消息流错误卡，不弹右上角 Toast。
        // 切走时错误卡和临时消息仍归原会话，避免给新会话显示错误。
        if (stillOnSession) get().setFlowError(String(e), null);
        else set((s) => {
          const slice = s.sessionState[currentSessionId];
          if (!slice) return {};
          return {
            sessionState: {
              ...s.sessionState,
              [currentSessionId]: {
                ...slice,
                isRunning: false,
                messages: slice.messages.filter((m) => m.id !== optimisticUserMsg.id),
                flowError: { text: String(e), turnId: null, at: Date.now() },
              },
            },
          };
        });
        return null;
      } finally {
        chatRuntime.turnReceipts.delete(currentSessionId);
        chatRuntime.sendingSessions.delete(currentSessionId);
      }
    },

    confirmPlan: async (task) => {
      const { currentSessionId } = get();
      if (!currentSessionId || !task.trim()) return;
      // 兼容旧插件：有计划编号走正式确认；无编号只沿用当前会话的模式，不先写 agent。
      const tid=get().pendingPlan?.turnId;
      if(tid!=null)return get().confirmPlanTurn(true,tid);
      await get().sendTurn(task);
    },

    dismissPlan: (turnId?: number) => {
      // 计划卡取消必须落库（复用确认接口 accepted=false 的"停止任务"语义）：
      // 此前只改本地 plansByTurn，数据库 plan_status 仍停在 proposed，
      // 重启/切回会话后卡片按真值恢复，"取消 / 确认执行"按钮复活。
      void get().confirmPlanTurn(false, turnId);
    },

    /** v38 (plan-482): 确认/取消方案文档（不再涉及 group/steps）。 */
    confirmPlanTurn: async (accepted, turnId) => {
      const start=get();
      const currentSessionId=start.currentSessionId;
      if(currentSessionId==null)return;
      const submittedMode=findSession(start,currentSessionId)?.permission_mode;
      const pending = start.pendingPlan;
      // 计划卡动作不依赖 pendingPlan：显式 turnId 优先（重启/历史恢复的卡片
      // pendingPlan 为 null，只依赖它会让按钮点击静默短路、点了没反应）。
      const tid = turnId ?? pending?.turnId ?? null;
      if (tid == null) return;
      const card = get().plansByTurn[tid];
      if(!card&&pending?.turnId!==tid&&!get().turns.some(t=>t.id===tid))return;
      const navigation=chatRuntime._sessionNavigationVersion;
      const same=()=>get().currentSessionId===currentSessionId&&navigation===chatRuntime._sessionNavigationVersion;
      const taskTitle = pending?.task ?? card?.task ?? "任务执行计划";
      const docPath = pending?.planDocPath || card?.planDocPath || "";
      // 更新 plansByTurn 对应卡片的状态为 confirmed 或 cancelled，保留卡片在时间线上
      set((s) => ({
        plansByTurn: {
          ...s.plansByTurn,
          [tid]: {
            ...s.plansByTurn[tid],
            turnId: tid,
            task: taskTitle,
            planDocPath: docPath || s.plansByTurn[tid]?.planDocPath || "",
            status: accepted ? "confirmed" : "cancelled",
          },
        },
        pendingPlan: null,
        pendingPlanTurn: null,
        // plan-282-1422: 确认执行不新建 turn（后端 execute_confirmed_plan 复用本 turn 继续跑），
        // 前端就地乐观进入执行态：否则「点确认 → turn.started 到达」窗口内本 turn 的行状态
        // 仍是 awaiting_confirmation，该 turn 首条用户消息（全局最近一条，操作行 is-latest
        // 常显）会异常常驻复制/回滚按钮，直到 turn.started 才收回。
        ...(accepted
          ? {
              isRunning: true,
              runningTurnId: tid,
              interruptedTurnId: null,
              turns: s.turns.map((t) => (t.id === tid ? { ...t, status: "running" } : t)),
              ...(s.currentSessionId != null
                ? patchSession(s, s.currentSessionId, (x) => setSessionRunning(x, true))
                : {}),
            }
          : {}),
      }));
      if (accepted) _startHeartbeat();
      if (currentSessionId != null) {
        const slice = _snapshotSlice(get());
        set((s) => ({ sessionState: { ...s.sessionState, [currentSessionId]: slice } }));
      }
      try {
        const res = await api.confirmPlanTurn(tid, { accepted });
        if(!same())return;
        if(res?.ok!==true)throw new Error("计划确认未成功，请刷新会话核对。");
        const before=findSession(get(),currentSessionId)?.permission_mode;
        const mode=planMode(submittedMode,before,accepted,res);
        if(mode&&mode!==before){
          // 对话组件直接订阅所属会话。不再向侧聊、首页和已切走的编辑器广播全局模式事件。
          set(s=>patchSession(s,currentSessionId,x=>({...x,permission_mode:mode})));
        }
        await get().refreshTasks();
        if(!accepted&&same())await get().refreshTurns();
      } catch (e) {
        if(!same())return;
        const msg = String(e);
        if ((e instanceof ApiError&&e.status===409)||msg.includes("已处理或不在待确认状态")) {
          await get().refreshTasks();
          if(same())await get().refreshTurns();
        } else {
          // plan-282-1422: 确认请求失败——回退上面的乐观执行态，否则界面会一直停在"运行中"
          if (accepted) {
            _clearHeartbeat();
            set({ isRunning: false, runningTurnId: null });
          }
          // plan-308-1542 需求1：计划确认/执行失败属任务执行类——只进消息流
          get().setFlowError(msg, tid);
        }
      }
    },

    retryTask: async (taskId) => {
      const task = get().tasks.find((t) => t.id === taskId);
      if (!task || task.turn_id == null) return;
      try {
        await api.retryTask(task.turn_id, taskId);
        await get().refreshTasks();
      } catch (e) {
        // plan-308-1542 需求1：重试失败属任务执行类——只进消息流
        get().setFlowError(`重试失败：${String(e)}`, task.turn_id);
      }
    },

    respondApproval: (approvalId, approved, remember = false, answer, rememberScope = "session", files) => {
      // plan-20261103-interactions：切回时连接可能尚未就绪，未发出的答案不能被记成已处理。
      if (!wsClient.connected) {
        set({ error: "会话连接尚未恢复，请稍后重试。" });
        return false;
      }
      // v2.2 (对齐 zcode 3.12/3.14): remember=true 生成"始终允许"规则；
      // v3.0 (plan-88): rememberScope 区分会话级/全局规则（session / global）
      // answer 为 ask_user_question 的结构化回答
      wsClient.send("approval.response", {
        approval_id: approvalId, approved, remember,
        remember_scope: rememberScope,
        ...(answer ? { answer } : {}),
        ...(files ? { answer_attachments: questionAttachmentRefs(files) } : {}),
      });
      if (answer) return true;
      // 本地立即关闭横幅，避免等待广播返回造成的 UI 延迟
      // plan-75-332: 一并清掉解释内容（本次审批已结束，保留下来只会串到下个审批卡）
      // 只摘掉本次作答的那一项：队列里其余待审批继续排队展示（不能像单槽那样整体清空）
      set((s) => {
        const queue = s.approvalQueue.filter((x) => x.approvalId !== approvalId);
        return {
          approvalQueue: queue,
          pendingApproval: queue[0] ?? null,
          approvalExplain: s.approvalExplain?.approvalId === approvalId ? null : s.approvalExplain,
        };
      });
      // 会话隔离修复：同步摘掉跨会话索引里的这一条。回执广播只回到发起会话，
      // 若只清当前队列，残留条目会让卡片在切回原会话后复活（表现为反复回到第 1 题）。
      pendingActions.clearByApprovalId(approvalId);
      return true;
    },

    /** plan-75-332: 请求 AI 解释审批项。立即置 loading（UI 立刻出骨架），
     *  内容由 approval.explain.delta/done/error 事件补充。 */
    explainApproval: (approvalId) => {
      set({ approvalExplain: { approvalId, status: "loading", text: "", error: null } });
      wsClient.send("approval.explain", { approval_id: approvalId });
    },

    /** plan-75-332: 清空解释状态（含增量缓冲，避免下个审批卡复用残留文本）。 */
    resetApprovalExplain: () => { if (get().approvalExplain) set({ approvalExplain: null }); },

    markFileReviewed: (path, reviewed) => {
      set((s) => {
        const next = { ...s.reviewedFiles };
        if (reviewed) next[path] = true;
        else delete next[path];
        return { reviewedFiles: next };
      });
    },

    // plan-404-1892（图3）：按路径审核——同一文件可能出现在多个 turn（多次编辑），逐个提交。
    reviewPath: (path, reviewed) => {
      const sel = get();
      const turnIds = Object.keys(sel.turnChanges)
        .map(Number)
        .filter((tid) => (sel.turnChanges[tid] ?? []).some((c) => c.path === path));
      if (turnIds.length === 0) {
        // 无 turn 归属（纯产物清单条目）：本地兜底，避免写入不存在的 turn
        sel.markFileReviewed(path, reviewed);
        return;
      }
      for (const tid of turnIds) void sel.reviewFiles(tid, [path], reviewed);
    },

  } satisfies Partial<ChatState>;
}

export { createSubmissionActions };
