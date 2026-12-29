import { chatRuntime } from "./chat.runtime";
import { ownsStream } from "./streamOwnership";
import { pauseEnded } from "./queuePause";
import type { MessageOut } from "../api/client";
import { failedReply } from "../../../frontend/src/core/failedReply";
import { notifyTaskFinished } from "../utils/taskNotify";
import { hasMessageId } from "../utils/messageChanges";
import type { ServerEventName } from "@chatcoder/shared/events";
import { handOffThinkingExpand } from "./flowExpand";
import { type ChatState, type EventAction, type EventInput } from "./chat.contracts";
import { _clearPendingDeltas, _clearPendingFor, _clearStreamDoneFor } from "./chat.stream";
import { _appendOrdered, pairOptimisticMessages } from "./chat.merge";
import { _stoppingTurnIds, patchSession, setSessionRunning } from "./chat.lifecycle";

const turnEvents = {
  "message.created": ({ set, get, payload }: EventInput) => {
    // 后端 payload 结构为 { msg: MessageOut }，需解包
    const rawMsg = (payload.msg ?? payload) as MessageOut;
    if (rawMsg.id != null) rawMsg.id = Number(rawMsg.id);
    if (rawMsg.content == null) rawMsg.content = {};
    /* 【串会话修复】会话归属校验（兜底防线）。
     *
     * 链路：后端 message_service 按 session_id 定向广播 → WsClient 用 currentSessionId
     * 过滤旧连接 → 本处再按消息自带 session_id 复核。
     *
     * 为什么要第三道：wsClient 的过滤依赖"切换/重连时序"，一旦存在竞态
     * （切换瞬间旧 socket 已派发、或 sync.request 补齐的历史事件跨越了会话边界），
     * 别的会话的消息就会被 _appendOrdered 追加进当前 messages —— 表现为
     * "当前会话里冒出另一个会话的内容"。消息自带 session_id，直接按它丢弃最可靠。
     *
     * 子代理线程消息（thread_id != null）同样属于本会话，一并校验。 */
    const msgSessionId = rawMsg.session_id != null ? Number(rawMsg.session_id) : null;
    if (msgSessionId != null && msgSessionId !== get().currentSessionId) {
      return;
    }
    // v1.3: 合并 addMessage 和清空 buffer 为一次 set()，避免中间态闪烁
    const sid = Number(rawMsg.sender_id);
    // 历史消息仍入库。只有当前轮、非用户的首次归档才能移交对应缓冲。
    const ownsBuffer = Boolean(sid) && rawMsg.sender_type !== "user" && rawMsg.sender_type !== "system"
      && ownsStream(get(), rawMsg, true);
    // plan-20261114-message-flow：两种思考消息都需要移交展开态，不能只识别正文上的兼容标记。
    const isThinking = rawMsg.msg_type === "thinking" || Boolean((rawMsg.content as Record<string, unknown>).thinking);
    // v19: 子代理线程消息进独立桶（右面板完整会话数据源），不混入主消息流
    const rawThread = rawMsg.thread_id != null ? Number(rawMsg.thread_id) : null;
    const channel = isThinking ? "thinking" : "token";
    if (rawThread != null) {
      // 流式思考落库：展开态移交给落库后的思考块（只认新增消息，重复投递不移交）
      if (isThinking && !hasMessageId(get().subagentMessages[rawThread] ?? [], rawMsg.id)) {
        handOffThinkingExpand(rawMsg.id, rawThread);
      }
      set((state) => {
        const bucket = state.subagentMessages[rawThread] ?? [];
        if (hasMessageId(bucket, rawMsg.id)) return {};
        if (!ownsBuffer) return { subagentMessages: { ...state.subagentMessages, [rawThread]: _appendOrdered(bucket, rawMsg) } };
        const subStreams = { ...state.subagentStreams };
        const subThinking = { ...state.subagentThinking };
        // plan-330-1648 M6: 落库清理流式缓冲时**保留未落库的尾部增量**——
        // 消息落库与 delta 到达存在竞态，旧实现直接 delete 会让已渲染的尾字丢失、
        // 或让后续 delta 重复追加（表现为面板文本闪烁/重复）。
        if (isThinking) {
          // 正文可能已经开流，思考落库不碰它。
          delete subThinking[rawThread];
        } else {
          const _landedText = typeof (rawMsg.content as Record<string, unknown>)?.text === "string"
            ? String((rawMsg.content as Record<string, unknown>).text) : "";
          const _bufText = subStreams[rawThread] || "";
          if (_landedText && _bufText.startsWith(_landedText)) {
            const _tail = _bufText.slice(_landedText.length);
            if (_tail) subStreams[rawThread] = _tail;
            else delete subStreams[rawThread];
          } else {
            delete subStreams[rawThread];
          }
        }
        _clearPendingFor(sid, channel, rawThread);
        _clearStreamDoneFor(sid, channel, rawThread);
        return {
          subagentMessages: { ...state.subagentMessages, [rawThread]: _appendOrdered(bucket, rawMsg) },
          subagentStreams: subStreams,
          subagentThinking: subThinking,
        };
      });
      return;
    }
    // 流式思考落库：展开态移交给落库后的思考块（只认新增消息，重复投递不移交）
    if (ownsBuffer && isThinking && !hasMessageId(get().messages, rawMsg.id)) handOffThinkingExpand(rawMsg.id);
    set((state) => {
      // 去重
      if (hasMessageId(state.messages, rawMsg.id)) return {};
      // 处理乐观消息替换
      const isUserMsg = rawMsg.sender_type === "user";
      let newMessages: MessageOut[];
      if (isUserMsg) {
        // plan-549-2281 复盘：与 addMessage 同口径——按一对一配对选占位，不再「取第一条同文本」
        const { pairs } = pairOptimisticMessages(state.messages, [rawMsg]);
        const pairedId = pairs.size > 0 ? [...pairs.keys()][0] : null;
        const optimisticIdx = pairedId == null ? -1 : state.messages.findIndex((m) => m.id === pairedId);
        if (optimisticIdx >= 0) {
          if (state.currentSessionId != null && pairedId != null) {
            chatRuntime.turnReceipts.get(state.currentSessionId)?.paired(pairedId, rawMsg.turn_id);
          }
          newMessages = [...state.messages];
          newMessages.splice(optimisticIdx, 1, rawMsg);
        } else {
          newMessages = _appendOrdered(state.messages, rawMsg);
        }
      } else {
        newMessages = _appendOrdered(state.messages, rawMsg);
      }
      // 清空对应 agent 的流式 buffer，与消息落库同一次渲染完成
      const newStreaming = ownsBuffer && !isThinking ? { ...state.streamingBuffers } : state.streamingBuffers;
      const newThinking = ownsBuffer && isThinking ? { ...state.thinkingBuffers } : state.thinkingBuffers;
      if (ownsBuffer) {
        _clearPendingFor(sid, channel, null);
        _clearStreamDoneFor(sid, channel); // 落库后允许同 turn 的下一段思考/正文继续流式
        if (isThinking) {
          delete newThinking[sid];
        } else {
          delete newStreaming[sid];
        }
      }
      return {
        messages: newMessages,
        streamingBuffers: newStreaming,
        thinkingBuffers: newThinking,
      };
    });
    return;
  },
  "turn.started": ({ set, get, payload }: EventInput) => {
    const startedTurnId = Number(payload.turn_id);
    const eventSid = Number(payload.session_id ?? 0);
    const activeSid = eventSid || get().currentSessionId;
    // plan-560-2311 E5：事件属于**别的**会话时（多会话并行 / 迟到补发）只更新左栏列表态，
    // 绝不改当前会话的顶层运行态与待清理缓冲——否则后台会话开跑会让当前会话空转。
    const isCurrentEvent = !eventSid || eventSid === get().currentSessionId;
    // v2.2: 只让"当前运行 turn 或更新的 turn"接管运行态——断线补发/迟到事件中
    // 旧 turn 的 turn.started 不得覆盖新 turn（同一会话内 turn id 单调递增）。
    const takesOver = (s: ChatState) => s.runningTurnId == null || startedTurnId >= s.runningTurnId;
    if (isCurrentEvent && takesOver(get())) _clearPendingDeltas(); // v6.5: 清理上一轮残留 delta/完成标记，思考从第一个 token 实时显示
    set((s) => {
      // 旧 turn 的迟到 turn.started 不接管运行态，也不清当前 turn 的清单/活动记录
      if (isCurrentEvent && !takesOver(s)) return {};
      return {
        // v15: 新 turn 清空上一轮的清单与活动记录（仅当前会话）
        ...(isCurrentEvent
          ? {
              runningTurnId: startedTurnId,
              isRunning: true,
              // plan-723-3029 R3：WS 已给出真实运行态，hint 清空
              runtimeHintTurnId: null,
              agentActivity: {},
              // v7(B/H): 新 turn 清空上一轮运行中的工具实时输出/结果缓存
              runningToolOutput: {},
              runningToolResults: {},
              todos: null,
              todosTurnId: null,
              todosCarried: false,
              todoPersisted: false,
              // plan-282-1421（第10项）：新 turn 重置缓存均值统计——
              // "平均缓存命中率"应是当前任务的滑动均值，跨 turn 累加会越来越钝。
              usageCacheTotals: { inputSum: 0, cachedSum: 0, samples: 0 },
              // v35: 新 turn 开始时清掉上一轮残留的重试状态提示
              turnStatus: null,
              // plan-308-1542 需求1：新一轮开始即清掉上一轮的消息流错误卡
              flowError: null,
              // v26: 新 turn 开始 = 旧方案提案失效，隐藏旧方案卡片（task.proposed 后再展示新卡片）
              pendingPlan: null,
              pendingPlanTurn: null,
            }
          : {}),
        // 左栏转圈按事件归属精确置位（patchSession 同时覆盖主会话与子会话桶）
        ...(activeSid != null ? patchSession(s, activeSid, (x) => setSessionRunning(x, true)) : {}),
      };
    });
    if (!isCurrentEvent) return;
    // v19: 重建子代理卡片（历史 turn 的子代理经 REST 恢复）
    void get().loadSessionSubagents();
    // v23: 新 turn 开始即刷新任务列表——request 任务/新拆分步骤立刻进入任务摘要与贴条
    void get().refreshTasks();
    return;
  },
  "user_input.injected": ({ set, payload }: EventInput) => {
    // plan-547: 注入成功确认——按 request_id 移除排队项，turn 结束后不再续发同一条
    const injectedReqId = String(payload.request_id ?? "");
    if (injectedReqId) {
      set((s) => ({ queuedInputs: s.queuedInputs.filter((q) => q.id !== injectedReqId) }));
    }
    return;
  },
  "turn.updated": ({ set, get, payload }: EventInput) => {
    const turnId = Number(payload.turn_id);
    const status = String(payload.status ?? "");
    const eventSid = Number(payload.session_id ?? 0);
    const activeSid = eventSid || get().currentSessionId;
    // plan-560-2311 E5：非当前会话的事件只更新左栏列表态（patchSession），
    // 不改当前会话的顶层运行态 / 待清理缓冲 / plan 待确认标记。
    const isCurrentEvent = !eventSid || eventSid === get().currentSessionId;
    set((s) => {
      const ended = status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted" || status === "blocked" || status === "awaiting_confirmation";
      if (ended) _stoppingTurnIds.delete(turnId);
      if (!isCurrentEvent) {
        // 只更新该会话的列表状态及它自己缓存中的队列，不触碰当前会话。
        return activeSid != null ? {
          ...patchSession(s, activeSid, (x) => (ended ? setSessionRunning(x, false) : setSessionRunning(x, true))),
          ...pauseEnded(s, activeSid, turnId, status),
        } : {};
      }
      // plan turn 异常结束（未生成 plan）时清除待确认记录
      const clearPlanTurn = ended && status !== "completed" && s.pendingPlanTurn?.turnId === turnId;
      // v2.2: 仅当结束的 turn 就是当前运行中的 turn（或当前无运行 turn）时才复位运行态。
      // 迟到/断线补发的旧 turn 结束事件不得清掉新 turn 的运行态（否则出现
      // "会话已显示完成态、实际消息流还在刷新"的错乱）。
      const clearsRunning = ended && (s.runningTurnId == null || s.runningTurnId === turnId);
      return {
        turns: s.turns.map((t) => (t.id === turnId
          ? { ...t, status, ...(ended && !t.completed_at ? { completed_at: new Date().toISOString() } : {}) }
          : t)),
        // v35: turn 结束时清掉残留的重试状态提示
        ...(ended && s.turnStatus != null ? { turnStatus: null } : {}),
        // 停止请求完成前忽略后端残留的 running 回跳，避免按钮再次恢复为运行态。
        ...(status === "running" && !_stoppingTurnIds.has(turnId) && (s.runningTurnId == null || s.runningTurnId === turnId)
          ? {
              runningTurnId: turnId,
              isRunning: true,
              ...(activeSid != null ? patchSession(s, activeSid, (x) => setSessionRunning(x, true)) : {}),
            }
          : {}),
        ...(clearsRunning
          ? {
              runningTurnId: null,
              isRunning: false,
              // plan-723-3029 R3：轮次到终态，行为口的「可能在跑」提示作废
              runtimeHintTurnId: null,
              ...(activeSid != null ? patchSession(s, activeSid, (x) => setSessionRunning(x, false)) : {}),
            }
          : {}),
        ...(status === "interrupted"
          ? { interruptedTurnId: turnId, ...(clearsRunning ? { runningTurnId: null, isRunning: false } : {}) }
          : {}),
        ...pauseEnded(s, activeSid, turnId, status),
        ...(clearPlanTurn ? { pendingPlanTurn: null } : {}),
      };
    });
    // 只有正常完成自动续发；异常终态仍要刷新变更清单和撤销锁。
    const endedNow = ["completed", "failed", "cancelled", "interrupted", "blocked"].includes(String(payload.status ?? ""));
    if (!isCurrentEvent) return;
    if (status === "completed") void get()._drainQueue();
    // v26: plan 模式 turn 完成（awaiting_confirmation，方案文档已写盘）也刷新变更清单，
    // 否则输入框上方"文件变更"贴条缺失方案文档（非 git 仓库同样适用）。
    // 【串会话修复】迟到/串通道的旧会话事件不得拉取本会话变更（无 session_id 兼容放行）。
    if (endedNow || status === "awaiting_confirmation") {
      const evSid = Number(payload.session_id ?? 0);
      if (!evSid || evSid === get().currentSessionId) void get().loadTurnChanges(turnId);
      // plan-20261018-turn-changes-fix：结束态必须重拉撤销锁——本轮写盘记录刚落地，
      // 锁不刷新就永远停在开跑前的值（卡片有变更但撤销按钮禁用）。
      const lockSid = evSid || get().currentSessionId;
      if (lockSid != null) void get().loadRevertLock(lockSid);
    }
    return;
  },
  "turn.completed": ({ set, get, payload }: EventInput) => {
    const turnId = Number(payload.turn_id);
    const evSidDone = Number(payload.session_id ?? 0);
    const turnCompletedSid = evSidDone || get().currentSessionId;
    // plan-560-2311 E5：非当前会话的完成事件只更新左栏列表态。
    const isCurrentEvent = !evSidDone || evSidDone === get().currentSessionId;
    // v2.2: 仅当前运行 turn 完成时才清残留 delta（迟到/旧 turn 的 completed 不干扰新 turn 流式）
    if (isCurrentEvent && (get().runningTurnId == null || get().runningTurnId === turnId)) _clearPendingDeltas();
    set((s) => {
      // v38 (plan-482): 方案文档已由 task.proposed 驱动；遗留 plan turn 结束时
      // 仅清理 pendingPlanTurn 标记（不再有 proposed group 兜底）。
      let pendingPlan = s.pendingPlan;
      let pendingPlanTurn = s.pendingPlanTurn;
      if (pendingPlanTurn && pendingPlanTurn.turnId === turnId) {
        pendingPlanTurn = null;
      }
      // 别的会话：只按归属摘除它自己的转圈标记，绝不改当前会话的顶层运行态与流式缓冲
      if (!isCurrentEvent) {
        return {
          ...(turnCompletedSid != null
            ? patchSession(s, turnCompletedSid, (x) => setSessionRunning(x, false))
            : {}),
          pendingPlan,
          pendingPlanTurn,
        };
      }
      // v2.2: 仅当完成的就是当前运行 turn（或当前无运行 turn）才复位运行态/清流式缓冲，
      // 旧 turn 的迟到 completed（断线补发/队列场景）不得串到新 turn 上。
      const clearsRunning = s.runningTurnId == null || s.runningTurnId === turnId;
      return {
        turns: s.turns.map((t) => (t.id === turnId
          ? {
              ...t,
              status: "completed",
              summary: (payload.summary as string) ?? t.summary,
              completed_at: t.completed_at ?? new Date().toISOString(),
            }
          : t)),
        ...(clearsRunning
          ? {
              // plan-723-3029 R3：轮次已完成，hint 同时清空（否则输入框会停在「可能在跑」）
              runningTurnId: null, isRunning: false, runtimeHintTurnId: null,
              streamingBuffers: {}, thinkingBuffers: {},  // v1.3: turn 结束兜底清空
              subagentStreams: {}, subagentThinking: {},  // v19: 子代理流式缓冲同样兜底清空
              // v1.1/v37: 本地摘除会话转圈标记（按事件携带的 session_id 精确复位，切会话不串）
              ...(turnCompletedSid != null
                ? patchSession(s, turnCompletedSid, (x) => setSessionRunning(x, false))
                : {}),
            }
          : {}),
        pendingPlan,
        pendingPlanTurn,
      };
    });
    // R4：任务完成系统通知（三档：always / unfocused / off）。放在 isCurrentEvent 的
    // 提前退出之前——别的会话的轮次结束同样值得提示（用户可能正切到别处干活）。
    // plan-633-2604：补发批次必须跳过。重连 / 进入会话时 ws 会把缓冲里的历史事件逐条
    // 补发并打上 replay 标记，若照此弹通知，一次重连就会把一批旧任务全部提醒一遍。
    if (!(payload as { replay?: boolean }).replay) {
      notifyTaskFinished({
        turnId,
        sessionId: turnCompletedSid,
        ok: true,
        sessionTitle: get().sessions.find((x) => x.id === turnCompletedSid)?.title,
        detail: (payload.summary as string) ?? null,
      });
    }
    if (!isCurrentEvent) return;
    get().refreshMessages();
    get().refreshTasks();
    // v11: turn 完成后拉取变更审核清单（写盘变更 + 持久化审核状态）
    // 【串会话修复】与 turn.updated 同口径：别的会话的迟到事件不得拉取。
    get().loadTurnChanges(turnId);
    // plan-20261018-turn-changes-fix：完成态重拉撤销锁（本轮写盘记录在此刻才完整）。
    const doneLockSid = evSidDone || get().currentSessionId;
    if (doneLockSid != null) void get().loadRevertLock(doneLockSid);
    /* plan-20261018-subagent-status-fix：轮次结束是子代理状态的**兜底对账点**。
       `agent.completed` 一旦丢失（断线 / 重连补发不含子代理），工具卡与右面板会一直
       停在「运行中」；此前只有切会话或失败/中断才重拉，正常完成这条主路径反而没有。 */
    if (!evSidDone || evSidDone === get().currentSessionId) void get().loadSessionSubagents();
    // 正常完成才自动续发队列；用户主动 Stop 后队列保留，避免误发。
    if (!_stoppingTurnIds.has(turnId)) void get()._drainQueue();
    return;
  },
  "turn.failed": ({ set, get, payload }: EventInput) => {
    // v45: 执行失败——必须可视化：写入消息流错误卡 + 复位运行态 + 刷新消息
    // （后端已补错误消息；此前 failed 与中断共用事件导致静默终止）。
    // plan-308-1542 需求1：任务执行失败属"任务执行类错误"——只进消息流，不弹右上角 Toast。
    const turnId = Number(payload.turn_id);
    const failEventSid = Number(payload.session_id ?? 0);
    const failSid = failEventSid || get().currentSessionId;
    const failReason = String(
      (payload as { error?: unknown; summary?: unknown }).error
        ?? (payload as { summary?: unknown }).summary
        ?? "任务执行失败",
    );
    // plan-560-2311 E5：非当前会话的失败事件只修补它的列表标记，
    // 不改当前会话的顶层运行态，也不把错误卡写进当前会话的消息流。
    const isCurrentEvent = !failEventSid || failEventSid === get().currentSessionId;
    // v2.2: 仅当失败的就是当前运行 turn 才复位运行态（迟到事件同样不串扰）
    const clearsRunningFail = isCurrentEvent
      && (get().runningTurnId == null || get().runningTurnId === turnId);
    set((s) => ({
      ...(isCurrentEvent
        ? {
            turnStatus: null,
            turns: s.turns.map((t) => (t.id === turnId
              ? { ...t, status: "failed", summary: t.summary ?? failReason, completed_at: t.completed_at ?? new Date().toISOString() }
              : t)),
          }
        : {}),
      ...(clearsRunningFail
        // plan-723-3029 R3：失败也是轮次终态，hint 一并清空
        ? { runningTurnId: null, isRunning: false, runtimeHintTurnId: null, streamingBuffers: {}, thinkingBuffers: {} }
        : {}),
      ...pauseEnded(s, failSid, turnId, "failed"),
      ...(failSid != null ? patchSession(s, failSid, (x) => setSessionRunning(x, false)) : {}),
    }));
    // R4：任务失败同样发系统通知（正文带失败原因）；非当前会话的失败也提示。
    // plan-633-2604：与 turn.completed 同口径——补发批次（replay）不弹，避免重连后刷旧失败通知。
    if (!(payload as { replay?: boolean }).replay) {
      notifyTaskFinished({
        turnId,
        sessionId: failSid,
        ok: false,
        sessionTitle: get().sessions.find((x) => x.id === failSid)?.title,
        detail: failReason,
      });
    }
    if (!isCurrentEvent) return;
    // 只给真实执行失败绑定重试来源。其他操作报错不具备重新提交用户消息的语义。
    const owner=get().turns.find(turn=>turn.id===turnId && turn.session_id===failSid);
    const retrySource=failedReply(get().messages,failSid??0,turnId,owner?.user_message_id);
    set({flowError:{text:failReason,turnId,at:Date.now(),retrySource}});
    get().refreshMessages();
    get().refreshTurns();
    get().refreshTasks();
    void get().loadSessionSubagents();
    // plan-20261018-turn-changes-fix：失败前也可能已写盘（工具执行过半），锁同样要重拉
    if (failSid != null) void get().loadRevertLock(failSid);
    // 失败后不自动消费队列（避免连环失败刷屏），用户确认后手动继续。
    return;
  },
  "turn.interrupted": ({ set, get, payload }: EventInput) => {
    const turnId = Number(payload.turn_id);
    const intEventSid = Number(payload.session_id ?? 0);
    const intSid = intEventSid || get().currentSessionId;
    // plan-560-2311 E5：非当前会话的中断事件只修补它的列表标记。
    const isCurrentEvent = !intEventSid || intEventSid === get().currentSessionId;
    // v2.2: 仅当被中断的就是当前运行 turn 才复位运行态（迟到事件同理不串扰）
    const clearsRunning = isCurrentEvent
      && (get().runningTurnId == null || get().runningTurnId === turnId);
    set((s) => ({
      ...(isCurrentEvent
        ? {
            interruptedTurnId: turnId,
            turns: s.turns.map((t) => (t.id === turnId
              ? { ...t, status: "interrupted", completed_at: t.completed_at ?? new Date().toISOString() }
              : t)),
          }
        : {}),
      // plan-723-3029 R3：中断同样是轮次终态，hint 一并清空
      ...(clearsRunning ? { runningTurnId: null, isRunning: false, runtimeHintTurnId: null, streamingBuffers: {}, thinkingBuffers: {} } : {}),
      ...pauseEnded(s, intSid, turnId, "interrupted"),
      ...(intSid != null ? patchSession(s, intSid, (x) => setSessionRunning(x, false)) : {}),
    }));
    if (!isCurrentEvent) return;
    get().refreshMessages();
    get().refreshTasks();
    void get().loadSessionSubagents();
    // plan-20261018-turn-changes-fix：中断时本轮可能已有写盘，锁必须重拉
    if (intSid != null) void get().loadRevertLock(intSid);
    // interrupted 由用户停止，不自动消费队列。
    return;
  },
  "turn.rolled_back": ({ set, get, payload }: EventInput) => {
    // v11: 已回滚 turn 的变更已撤销，清掉其审核卡片
    // plan-1094: 回滚语义为撤销该 turn 及其之后的写盘（后端删除 turn_id >= turn_id
    // 的 RollbackWrite），缓存清理同口径 >=；该事件由后端 rollback_service 补广播
    // 【串会话修复】仅本会话的回滚事件才清缓存——别的会话的迟到事件会误删
    // 当前会话更大编号的待审分组（该事件 payload 已带 session_id）。
    const rolledSid = Number((payload as { session_id?: unknown }).session_id ?? 0);
    if (rolledSid && rolledSid !== get().currentSessionId) return;
    const rollbackTurnId = Number((payload as { turn_id?: unknown }).turn_id ?? 0);
    set((s) => {
      if (!rollbackTurnId) return {};
      const next = { ...s.turnChanges };
      // plan-20261026-round-changes: 签名与清单缓存同生命周期，删除键时一并清
      const nextSig = { ...s.turnChangesSig };
      let changed = false;
      for (const k of Object.keys(next)) {
        if (Number(k) >= rollbackTurnId) {
          delete next[Number(k)];
          delete nextSig[Number(k)];
          changed = true;
        }
      }
      /* plan-20261023-emptyflow：回滚会软删该轮及之后的全部消息（含快照最大 id），
       * 这类「尾部删除」无法由 _mergeRefreshed 的 max-id 判据识别，故在此就地裁剪；
       * 随后的 refreshMessages 再按 DB 真值补齐（无 turn_id 的独立消息不参与）。 */
      return {
        ...(changed ? { turnChanges: next, turnChangesSig: nextSig } : {}),
        productsRefreshTick: s.productsRefreshTick + 1,
        messages: s.messages.filter((m) => m.turn_id == null || m.turn_id < rollbackTurnId),
      };
    });
    get().refreshMessages();
    get().refreshTurns();
    get().refreshTasks();
    // plan-20261018-turn-changes-fix：回滚删除了 turn_id >= 目标的写盘记录，锁应前移；
    // 不重拉会让剩余轮次的卡片全部落在旧锁上、按钮一直禁用。
    {
      const rollLockSid = rolledSid || get().currentSessionId;
      if (rollLockSid != null) void get().loadRevertLock(rollLockSid);
    }
    return;
  },
  "turn.files_reverted": ({ set, get, payload }: EventInput) => {
    // plan-20261018-turn-changes: 单轮文件撤销——该轮变更缓存失效、顺序锁前移。
    // plan-20261026-round-changes: 整组撤销时 payload 带 turn_ids（组内全部轮，基底轮+续跑轮），
    // 必须把组内每一轮的缓存与签名都清掉；否则切走再切回时，续跑轮键上的残留会让卡片重现。
    // 【串会话修复】同 turn.rolled_back：只处理本会话事件，避免别的会话撤销误清当前缓存。
    const revSid = Number((payload as { session_id?: unknown }).session_id ?? 0);
    if (revSid && revSid !== get().currentSessionId) return;
    const revTurnId = Number((payload as { turn_id?: unknown }).turn_id ?? 0);
    const revRawIds = (payload as { turn_ids?: unknown }).turn_ids;
    const revTurnIds = Array.isArray(revRawIds)
      ? revRawIds
          .map((v) => Number(v))
          .filter((v) => Number.isInteger(v) && v > 0)
      : [];
    // 无 turn_ids（旧后端 / 旧事件）时退回现有单 turn_id 行为
    const revKeys = revTurnIds.length > 0 ? revTurnIds : revTurnId ? [revTurnId] : [];
    if (revKeys.length > 0) {
      set((s) => {
        const next = { ...s.turnChanges };
        const nextSig = { ...s.turnChangesSig };
        for (const id of revKeys) {
          delete next[id];
          delete nextSig[id];
        }
        return { turnChanges: next, turnChangesSig: nextSig, productsRefreshTick: s.productsRefreshTick + 1 };
      });
    } else {
      set((s) => ({ productsRefreshTick: s.productsRefreshTick + 1 }));
    }
    const revCur = get().currentSessionId;
    if (revCur != null) void get().loadRevertLock(revCur);
    return;
  },
} satisfies Partial<Record<ServerEventName, EventAction>>;

export { turnEvents };
