import { ownsStream } from "./streamOwnership";
import type { ServerEventName } from "@chatcoder/shared/events";
import { type EventAction, type EventInput } from "./chat.contracts";
import { chatRuntime } from "./chat.runtime";
import { _clearPendingFor, _scheduleDeltaFlush, streamSlot } from "./chat.stream";
import { type PlanCardInfo, type RunningToolResult, type TodoItem, type ToolImage, type UsageDetail } from "./chat.models";
import { _pendingPlanTaskIdToTitle } from "./chat.merge";

const outputEvents = {
  "thinking.delta": ({ set, get, payload, isReplay }: EventInput) => {
    if (isReplay || !ownsStream(get(), payload)) return;
    const aid = Number(payload.agent_id);
    const delta = String(payload.delta ?? "");
    const tid = payload.thread_id != null ? Number(payload.thread_id) : null;
    // v35: 流式恢复 = 重试已成功，自动清除状态行提示
    if (get().turnStatus != null) set({ turnStatus: null });
    // plan-549-2281 复盘：只丢补发批次里的重放增量（replay 标记），实时增量一律放行
    const key = streamSlot(aid, tid);
    if (aid && delta && !chatRuntime._streamDoneText[`thinking:${key}`]) {
      chatRuntime._pendingThinking[key] = (chatRuntime._pendingThinking[key] || "") + delta;
      if (tid != null) chatRuntime._pendingThread[key] = tid;
      _scheduleDeltaFlush();
    }
    return;
  },
  "thinking.done": ({ set, get, payload }: EventInput) => {
    if (!ownsStream(get(), payload)) return;
    const aid = Number(payload.agent_id);
    const full = typeof payload.full_text === "string" ? payload.full_text : null;
    // plan-20261023-thinking-blank：纯空白终结帧直接丢弃。
    // 旧后端会把网关的空白占位当成有效思考广播，这里一旦写进 buffer 就会盖掉
    // 流式期间已展示的真实内容，思考块随即变成空白（与落库空格同源）。
    if (aid && full != null && full.trim()) {
      const tid = payload.thread_id != null ? Number(payload.thread_id) : null;
      _clearPendingFor(aid, "thinking", tid);
      if (tid != null) set((s) => ({ subagentThinking: { ...s.subagentThinking, [tid]: full } }));
      else set((s) => ({ thinkingBuffers: { ...s.thinkingBuffers, [aid]: full } }));
      chatRuntime._streamDoneText[`thinking:${streamSlot(aid, tid)}`] = full;
    }
    return;
  },
  "token.delta": ({ set, get, payload, isReplay }: EventInput) => {
    if (isReplay || !ownsStream(get(), payload)) return;
    const aid = Number(payload.agent_id);
    const delta = String(payload.delta ?? "");
    const tid = payload.thread_id != null ? Number(payload.thread_id) : null;
    // v35: 流式恢复 = 重试已成功，自动清除状态行提示
    if (get().turnStatus != null) set({ turnStatus: null });
    // plan-549-2281 复盘：同上——只丢 replay 批次里的增量，实时增量不再被时间窗误伤
    const key = streamSlot(aid, tid);
    if (aid && delta && !chatRuntime._streamDoneText[`token:${key}`]) {
      chatRuntime._pendingToken[key] = (chatRuntime._pendingToken[key] || "") + delta;
      if (tid != null) chatRuntime._pendingThread[key] = tid;
      _scheduleDeltaFlush();
    }
    return;
  },
  "token.done": ({ set, get, payload }: EventInput) => {
    if (!ownsStream(get(), payload)) return;
    const aid = Number(payload.agent_id);
    const full = typeof payload.full_text === "string" ? payload.full_text : null;
    // plan-20261023-thinking-blank：正文同理——空白终结帧不能覆盖已展示的流式正文。
    if (aid && full != null && full.trim()) {
      const tid = payload.thread_id != null ? Number(payload.thread_id) : null;
      _clearPendingFor(aid, "token", tid);
      if (tid != null) set((s) => ({ subagentStreams: { ...s.subagentStreams, [tid]: full } }));
      else set((s) => ({ streamingBuffers: { ...s.streamingBuffers, [aid]: full } }));
      chatRuntime._streamDoneText[`token:${streamSlot(aid, tid)}`] = full;
    }
    return;
  },
  "tool.call": ({ set, payload }: EventInput) => {
    // v15: 记录子代理最新工具调用，任务卡片进行中步骤行内展示实时活动
    const agentId = Number(payload.agent_id ?? 0);
    const tool = String(payload.tool ?? "");
    if (agentId && tool) {
      const preview = String(payload.args_preview ?? "").replace(/\s+/g, " ").slice(0, 60);
      set((s) => ({ agentActivity: { ...s.agentActivity, [agentId]: preview ? `${tool} ${preview}` : tool } }));
    }
    return;
  },
  "tool.output": ({ payload }: EventInput) => {
    // v7(B): 运行中命令/工具的实时输出增量——按 call_key 累积，ToolTree 展开时实时渲染。
    // plan-334-1661 S2：改为与 token/thinking 同一条帧合流（原先每 chunk 一次 set，
    // 高频输出时每 chunk 触发一次 React 提交）；顺带获得几何运动期暂停与高负载降级。
    const ok = String(payload.call_key ?? "");
    const chunk = String(payload.chunk ?? "");
    if (ok && chunk) {
      chatRuntime._pendingToolOutput[ok] = (chatRuntime._pendingToolOutput[ok] || "") + chunk;
      _scheduleDeltaFlush();
    }
    return;
  },
  "tool.result": ({ set, get, payload }: EventInput) => {
    // v7(H): 实时消费工具结果（含 change_stat/duration_ms）——运行中即可展示写操作 +N-M；
    // 落库 message.created 后由 timeline 的权威 output/changeStat 覆盖，此处仅作过渡。
    const rk = String(payload.call_key ?? "");
    if (rk) {
      const prev = get().runningToolResults[rk];
      const nextResult: RunningToolResult = {
        ok: Boolean(payload.ok),
        output_preview: (typeof payload.output_preview === "string" ? payload.output_preview : prev?.output_preview),
        change_stat: (payload.change_stat && typeof (payload.change_stat as { additions?: unknown }).additions === "number"
          ? (payload.change_stat as RunningToolResult["change_stat"])
          : prev?.change_stat),
        duration_ms: (typeof payload.duration_ms === "number" ? payload.duration_ms : prev?.duration_ms),
        image: (payload.image && typeof (payload.image as { url?: unknown }).url === "string"
          ? (payload.image as ToolImage)
          : prev?.image),
        ui_payload: (payload.ui_payload && typeof payload.ui_payload === "object"
          ? (payload.ui_payload as Record<string, unknown>)
          : prev?.ui_payload),
        exit_note: (typeof payload.exit_note === "string" ? payload.exit_note : prev?.exit_note),
        returncode: (typeof payload.returncode === "number" ? payload.returncode : prev?.returncode),
      };
      set((s) => ({
        runningToolResults: { ...s.runningToolResults, [rk]: nextResult },
      }));
    }
    return;
  },
  "file.change": ({ get, payload }: EventInput) => {
    // v24: 写盘实时广播——立即拉取该 turn 最新变更清单（含持久化审核状态），
    // 使输入框贴条"文件变更"在任务执行期间实时刷新。
    // 【串会话修复】仅本会话事件才拉取（后端已携带 session_id；无则兼容放行）。
    const changeTurnId = Number(payload.turn_id ?? 0);
    const evSidFile = Number(payload.session_id ?? 0);
    if (changeTurnId && (!evSidFile || evSidFile === get().currentSessionId)) {
      void get().loadTurnChanges(changeTurnId);
    }
    return;
  },
  "todo.updated": ({ set, get, payload }: EventInput) => {
    // plan-156-620：会话归属校验——切换瞬间旧连接派发的清单会写进新会话的进程栏目
    const evSidTodo = Number(payload.session_id ?? 0);
    if (evSidTodo && evSidTodo !== get().currentSessionId) return;
    /* plan-562-2318 B10：子代理写的清单不进主会话「进程」栏。
     * 子代理的 ToolContext.session_id 就是父会话，光靠 session_id 分不开；后端已带
     * is_subagent。此前不过滤，子代理每更新一次清单就把主会话的进度整份覆盖、
     * 1.5 秒后又恢复，表现为「进程」总数在 15 与 5 之间反复跳。 */
    if (payload.is_subagent === true) return;
    // v15: 模型自主维护的执行清单（todo_write）
    const items = Array.isArray(payload.todos) ? payload.todos : [];
    set({
      todos: items
        .filter((t): t is Record<string, unknown> => typeof t === "object" && t !== null)
        .map((t) => ({
          content: String(t.content ?? ""),
          activeForm: t.activeForm ? String(t.activeForm) : undefined,
          status: (["pending", "in_progress", "completed"].includes(String(t.status)) ? String(t.status) : "pending") as TodoItem["status"],
          // plan-156-619 S6：保留步骤执行者（子会话 id），进程行据此显示归属 chip
          owner: typeof t.owner === "number" && t.owner > 0 ? t.owner : null,
        }))
        .filter((t) => t.content),
      // plan-282-1492: 记下清单归属 turn——首载（重启）后即便清单还在，
      // 也要先判断这一轮是否已经结束，避免把结束任务的残留清单当成进行中进度。
      todosSessionId: evSidTodo || get().currentSessionId,
      todosTurnId: Number(payload.turn_id) || null,
      // 续接清单（服务端在新一轮开始时广播，carried=true）：本轮模型尚未更新，界面按「待续接」展示
      todosCarried: payload.carried === true,
      todoPersisted: Boolean(payload.persisted),
    });
    return;
  },
  "task.proposed": ({ set, get, payload }: EventInput) => {
    // 【串会话修复】事件带会话归属时必须与当前会话一致——迟到/串通道的旧会话
    // 事件会污染当前会话的计划卡与待审清单（无 session_id 时兼容放行）。
    const evSidProp = Number(payload.session_id ?? 0);
    if (evSidProp && evSidProp !== get().currentSessionId) return;
    // v38 (plan-482): 事件仅表示"方案文档已生成、等待用户确认"，
    // 统一走 pendingPlan（含文档路径），由 PlanCard 渲染确认卡。
    const turnId = Number(payload.turn_id ?? 0);
    const planDocPath = payload.plan_doc_path != null ? String(payload.plan_doc_path) : undefined;
    set((s) => {
      const clearsRunning = s.runningTurnId == null || s.runningTurnId === turnId;
      const taskTitle = _pendingPlanTaskIdToTitle(s, Number(payload.request_task_id ?? 0));
      // plan-547/624: 锚定到该 turn 最后一条 text 消息（方案汇报正文），计划卡紧跟其后渲染。
      // 只认 text 不认 thinking——思考文本也会引用计划路径，会把锚点拉到 turn 开头、
      // 卡片插到规划段开头（与历史恢复 findTurnPlan 口径一致）。
      const anchorMsgId = s.messages.reduce<number | null>((acc, m) => (
        m.turn_id === turnId && m.sender_type !== "user"
        && m.msg_type === "text" && (m.content as Record<string, unknown> | undefined)?.thinking !== true
        && (acc == null || m.id > acc) ? m.id : acc
      ), null);
      const planInfo: PlanCardInfo = {
        turnId,
        task: taskTitle,
        planDocPath: planDocPath || `ai/chatcoder-plan-${s.currentSessionId}.md`,
        status: "awaiting_confirmation",
        createdAt: Date.now(),
        anchorMsgId,
      };
      /* 【计划卡状态不可回退】修复"点过确认执行后，取消/确认按钮又冒出来"。
       *
       * 根因：本分支此前**无条件**把卡片写成 awaiting_confirmation。而 plan 模式
       * 的流程是「规划轮 → 用户确认 → 同一 turn 继续执行」（execute_confirmed_plan
       * 复用本 turn），执行阶段若再次广播 task.proposed（或断线重放补发），
       * 这张已经 confirmed 的卡片就被打回"待确认"——PlanCard 于是重新渲染出
       * 取消/确认按钮，用户会以为要再确认一次。
       *
       * 规则：已进入终态（confirmed / cancelled / superseded）的卡片，
       * 后续任何 proposed 都不得改写其状态；也不再把 pendingPlan 重新置起
       * （否则输入框上方的确认入口也会复活）。 */
      const existing = s.plansByTurn[turnId];
      const isTerminal = existing != null && existing.status !== "awaiting_confirmation";
      if (isTerminal) {
        return {
          ...(clearsRunning ? { isRunning: false, runningTurnId: null } : {}),
          turns: s.turns.map((t) => (t.id === turnId ? { ...t, status: "running" } : t)),
        };
      }
      return {
        pendingPlan: { task: taskTitle, turnId, planDocPath },
        plansByTurn: { ...s.plansByTurn, [turnId]: planInfo },
        ...(clearsRunning ? { isRunning: false, runningTurnId: null } : {}),
        turns: s.turns.map((t) => (t.id === turnId ? { ...t, status: "awaiting_confirmation" } : t)),
      };
    });
    if (turnId) void get().loadTurnChanges(turnId);
    return;
  },
  "task.updated": ({ set, get, payload }: EventInput) => {
    const taskId = Number(payload.task_id);
    const status = String(payload.status ?? "");
    const note = payload.note != null ? String(payload.note) : null;
    // v19: 子代理状态随任务状态同步（in_progress→running / done / failed）
    // plan-20261030-subagent-resume-status：续跑时后端先把子任务拉回 in_progress，
    // 这里必须真的把卡片与面板改回运行中并清掉上一次的失败原因——否则「消息流在更新，
    // 状态还红色失败」。同时：已完成的条目不因迟到的 in_progress 复活；
    // cancelled 归为 stopped（用户主动终止不是失败）。
    if (status) {
      const mapped = status === "in_progress" ? "running"
        : status === "done" ? "done"
        : status === "failed" ? "failed"
        : status === "cancelled" ? "cancelled"
        : null;
      if (mapped) {
        set((s) => {
          const hit = Object.entries(s.subagentMeta).find(([, m]) => m.taskId === taskId);
          if (!hit) return {};
          const aid = Number(hit[0]);
          const cur = s.subagentMeta[aid];
          if (mapped === "running" && cur.status === "done") return {};
          return {
            subagentMeta: {
              ...s.subagentMeta,
              [aid]: {
                ...cur,
                status: mapped,
                // 续跑正式开始：上一轮的失败原因与结束时刻都不能再挂着
                ...(mapped === "running" && cur.status !== "running"
                  ? { error: null, endedAt: null }
                  : {}),
              },
            },
          };
        });
      }
    }
    set((s) => {
      const exists = s.tasks.some((t) => t.id === taskId);
      if (exists) {
        return {
          // plan-156-620：subsession_id 随事件下发（后端 todo 落库），此前未写回——进程行的子会话标记要等刷新才出现
          tasks: s.tasks.map((t) => (t.id === taskId ? {
            ...t, status: status || t.status, ...(note ? { note } : {}),
            ...("subsession_id" in payload ? { subsession_id: Number(payload.subsession_id) > 0 ? Number(payload.subsession_id) : null } : {}),
          } : t)),
        };
      }
      return {};
    });
    // v7: 新任务（如运行中创建）实时拉取完整列表，保证任务步骤/进度即时可见
    if (!get().tasks.some((t) => t.id === taskId)) {
      get().refreshTasks();
    }
    return;
  },
  "usage.update": ({ set, get, payload, isReplay }: EventInput) => {
    // v19: 圆环仅统计主代理占用——子代理 usage 不覆盖（避免多步任务数字来回跳变）
    const agentKind = String(payload.agent_kind ?? "main");
    if (agentKind === "sub") {
      /* plan-20261116-subagent-live-stats：子代理「消耗」实时累计。
       * 后端的 task.token_usage 只在子代理收尾（_finish_done → _sync_task）才写入，
       * 运行期 REST 一直返回 0，面板头部只能等跑完才显示 token 数。
       * 这里按每次模型调用的 usage.update 累加 prompt+completion（与后端
       * agent_loop 的 total_tokens += prompt+completion 同口径）。
       *  - est_after_compact 是压缩后的占用重估，不是一次真实调用，不能计入；
       *  - 补发重放（isReplay）会重复投递同一条，累加会翻倍，跳过即可
       *    （完成后 REST 的权威值会覆盖回来）。 */
      const subAid = Number(payload.agent_id ?? 0);
      const subSource = String(payload.usage_source ?? "");
      if (subAid && !isReplay && subSource !== "est_after_compact") {
        const add = Number(payload.prompt_tokens ?? 0) + Number(payload.completion_tokens ?? 0);
        if (add > 0) {
          set((s) => ({
            subagentTokens: { ...s.subagentTokens, [subAid]: (s.subagentTokens[subAid] ?? 0) + add },
          }));
        }
      }
      return;
    }
    // v6.5: total 用 prompt_tokens（真实当前上下文占用），而非 total_tokens(prompt+completion)。
    // prompt_tokens 包含 system+history+tools+当前输入，是"窗口被占用了多少"的真实值。
    // 后端已将 total_tokens 字段也设为 prompt_tokens，这里取 prompt_tokens 更明确。
    const promptTokens = Number(payload.prompt_tokens ?? payload.input_tokens ?? 0);
    const detail: UsageDetail = {
      input: promptTokens,
      cached_input: Number(payload.cached_input_tokens ?? 0),
      output: Number(payload.completion_tokens ?? payload.output_tokens ?? 0),
      reasoning_output: Number(payload.reasoning_tokens ?? 0),
      total: promptTokens,
      context_window: Number(payload.context_window ?? 0),
      agent_name: String(payload.agent_name ?? "main"),
      breakdown: (payload.breakdown as Record<string, number> | undefined) ?? undefined,
      /* plan-282-0: 透传占用口径来源——此前该字段定义了却从未赋值，
       * 圆环无法区分「API 真实占用」与「压缩后本地估算」，用户在压缩后看到的
       * 估算值（est_after_compact）与真实占用可能相差数倍（实测估算 14.4% /
       * 真实 69%），造成"压缩后占用很低"的错觉。 */
      source: String(payload.usage_source ?? "") || undefined,
    };
    // plan-282-1421（第10项）：累加会话缓存统计，供"平均缓存命中率"使用。
    // 仅统计真实 API 样本（cached_input>0 或 prompt>0 才有意义），避免估算样本污染均值。
    const prevTotals = get().usageCacheTotals;
    const counted = detail.source === "api" && payload.cache_read_reported === true && promptTokens > 0;
    set({
      usage: detail,
      usageCacheTotals: counted
        ? {
            inputSum: prevTotals.inputSum + promptTokens,
            cachedSum: prevTotals.cachedSum + Math.min(promptTokens, Math.max(0, detail.cached_input)),
            samples: prevTotals.samples + 1,
          }
        : prevTotals,
    });
    return;
  },
} satisfies Partial<Record<ServerEventName, EventAction>>;

export { outputEvents };
