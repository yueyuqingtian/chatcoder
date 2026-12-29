import {claimDraft} from "./drafts";
import { changeReads } from "./changeReads";
import { api } from "../api/client";
import type { MessageOut } from "../api/client";
import { wsClient } from "../api/ws";
import { parseServerTime } from "../utils/time";
import { initialMessages, abortMessageHistory, clearMessageHistory } from "./messageHistory";
import { pendingQueueOf } from "./pendingInteractions";
import { type ChatGet, type ChatSet, type ChatState } from "./chat.contracts";
import { chatRuntime } from "./chat.runtime";
import { _restorePendingDeltas, _sliceToView, _snapshotSlice } from "./chat.snapshot";
import { _startHeartbeat, findSession, patchSession } from "./chat.lifecycle";
import { _resetSessionState } from "./chat.recovery";
import { _mergeRefreshed, refreshAndMergeMessages } from "./chat.merge";
import { restoreCards } from "./chat.planHistory";
import { _forkRequestIds } from "./chat.defaults";

function createNavigationActions(set: ChatSet, get: ChatGet) {
  return {

    switchSession: async (sessionId, fromHist) => {
      chatRuntime._sessionNavigationVersion += 1;
      const navigation = chatRuntime._sessionNavigationVersion;
      // 导航历史入栈（histGo 触发的切换跳过，避免重复入栈）
      let historyPatch: Partial<ChatState> = {};
      if (!fromHist) {
        const h = get().sessionHist;
        const idx = get().sessionHistIdx;
        if (h[idx] !== sessionId) {
          const stack = [...h.slice(0, idx + 1), sessionId];
          historyPatch = { sessionHist: stack, sessionHistIdx: stack.length - 1 };
        }
      }
      // 清理旧 WS 连接和 handler（§9.1 #1②：防止 handler 累积）
      wsClient.disconnect();
      if (chatRuntime._wsUnsub) { chatRuntime._wsUnsub(); chatRuntime._wsUnsub = null; }

      // v2.2 分桶：切走前把当前视图快照存回旧会话 slice（后台会话状态不丢）
      const prev = get();
      const prevId = prev.currentSessionId;
      if (prevId != null && prevId !== sessionId) { abortMessageHistory(prevId); changeReads.leave(prevId); }
      let sessionState = get().sessionState;
      if (prevId != null && prevId !== sessionId) {
        sessionState = { ...sessionState, [prevId]: _snapshotSlice(prev) };
      }

      /* plan-20261023-ownerfix：会话 id 会被复用（SQLite 主键无 AUTOINCREMENT），
       * 缓存切片仅凭 id 命中会把「上一个同 id 会话」的消息/清单恢复进新会话。
       * 用创建时间做身份证：两边都有且不一致 ⇒ 缓存陈旧，丢弃后走 REST 首次加载。 */
      const session = findSession(get(), sessionId);
      claimDraft(sessionId,session?.created_at);
      const rawCached = prevId === sessionId && prev.sessionLoadError ? undefined : sessionState[sessionId];
      const cacheIsStale = Boolean(
        rawCached?.sessionCreatedAt && session?.created_at
        && rawCached.sessionCreatedAt !== session.created_at,
      );
      if (rawCached && cacheIsStale) {
        clearMessageHistory(sessionId);
        sessionState = { ...sessionState };
        delete sessionState[sessionId];
      }
      const cached = cacheIsStale || rawCached?.sessionLoadError ? undefined : rawCached;
      // plan-20261216：一次发布导航、原会话快照与新工作区，避免半切换时订阅者读到旧项目。
      const queue = pendingQueueOf(sessionId);
      set({
        ...historyPatch, sessionState, currentSessionId: sessionId,
        ...(session?.project_id ? { currentProjectId: session.project_id } : {}),
        ...(session?.model_id != null ? { lastModelId: session.model_id } : {}),
        ...(cached ? { sessionLoading: false, loading: false } : { loading: true, error: null, sessionLoading: true }),
        sessionLoadError: false,
        ..._resetSessionState(),
        // v2.2: 有缓存直接恢复视图（零重载切换），无缓存走 REST 首次加载
        ..._sliceToView(cached),
        // plan-20261103-interactions：交互从实时索引恢复，旧缓存不能短暂复活已处理卡片。
        approvalQueue: queue,
        pendingApproval: queue[0] ?? null,
      });
      // plan-20261018-turn-changes: 撤销顺序锁按会话重建（缓存命中路径也要拉，
      // 否则切回旧会话后卡片仍按上一个会话的锁判断可撤销性）。
      void get().loadRevertLock(sessionId);

      // WS 连接 + 事件监听（保存 cleanup 函数）
      wsClient.connect(sessionId);
      chatRuntime._wsUnsub = wsClient.on((ev) => {
        const payload = ev.payload as Record<string, unknown>;
        // plan-549-2281 复盘：把补发批次标记透传给 store——流式增量据此只丢重放、不误伤实时
        get().handleWs(ev.event, payload, ev.replay === true);
      });

      /** plan-156-619 S10：切会话后拉一次待处理建议。
       *  建议卡只在「最新一轮」展示，所以必须由后端按会话给出 pending 记录；
       *  接口只返回 pending，取消过的建议天然不会再回来。 */
      void get().loadSuggestion(sessionId);

      if (cached) {
        // v2.2: 缓存命中——零重载切换，静默补齐运行状态与任务（后台期间可能已变化）
        // plan-20261020-suggestion-gate：加载态是会话级瞬态，缓存命中必须显式复位——
        // 否则上一次「首次加载」留下的 true 会一直挂到本会话，建议卡就再也出不来。
        if (cached.isRunning || cached.runningTurnId) {
          _startHeartbeat();
          // v967: 恢复流式缓冲显示"正在恢复"；后续流式/落库事件会清除该状态提示
          if ((cached.streamingBuffers && Object.keys(cached.streamingBuffers).length > 0) ||
              (cached.thinkingBuffers && Object.keys(cached.thinkingBuffers).length > 0)) {
            set({ turnStatus: "正在恢复会话…" });
          }
        }
        void get().refreshTurns();
        void get().refreshTasks();
        // v967: 恢复切走瞬间未 flush 的增量尾巴（避免最后一段流式内容丢失）
        _restorePendingDeltas(cached);
        /* plan-549-2281 复盘：不再设置 1 秒重放守卫（那会把同窗口的真实增量一起丢掉）。
         * 补发重放去重改由 `replay` 批次标记在 handleWs 内完成；服务端本来就不把
         * token.delta / thinking.delta 写入补偿缓冲（server/app/gateway/ws.py 的
         * _STREAM_NO_BUFFER_EVENTS），补发批次里天然不会有 delta，实时增量因此不再误伤。 */
        // v967: 主动拉取 DB 最新消息并与快照去重合并——补齐切走期间已落库但未收到广播的消息
        void refreshAndMergeMessages(sessionId);
        // v1.1: 缓存切换也要刷新占用（后台会话可能已运行/压缩过）
        void api.getSessionUsage(sessionId).then((u) => {
          if (get().currentSessionId !== sessionId || chatRuntime._sessionNavigationVersion !== navigation) return;
          set({ usage: {
            input: u.input, cached_input: u.cached_input, output: u.output,
            reasoning_output: u.reasoning_output, total: u.total,
            context_window: u.context_window, agent_name: u.agent_name,
            source: u.source,
          } });
        }).catch(() => {});
        // v19: 缓存切换同样重建子代理卡片
        void get().loadSessionSubagents();
        // plan-547: 切回会话若已空闲且存在排队输入，立即续发（切走期间 turn 结束事件已丢失）
        // plan-723-3029 R2：视图里的运行态不再从缓存恢复（见 _sliceToView），这里改用快照原始值判断——
        // 口径与改动前 `!get().isRunning` 完全一致（那时它就是缓存值），真在跑的会话不会因视图复位误发排队输入。
        if (!cached.isRunning && cached.runningTurnId == null) void get()._drainQueue();
        return;
      }

      // plan-387-1825 C3：置位 sessionLoading → 消息流显示骨架屏，
      // 避免消息流被 _resetSessionState 清空后闪一次「选择或创建会话」空态文案。
      // 缓存命中路径在上面已 return，不会走到这里，故缓存切换零闪烁。
      try {
        const [initialPage, turns, tasks] = await Promise.all([
          initialMessages(sessionId),
          api.listTurns(sessionId, true),
          api.listSessionTasks(sessionId),
        ]);
        const running = turns.find((t) => t.status === "running");
        const interrupted = turns.find((t) => t.status === "interrupted");
        // plan-20261020-suggestion-gate：请求期间可能已经切走——迟到的响应不得结束当前会话的加载态
        // （否则建议卡会在新会话消息还没渲染时先冒出来）。
        if (get().currentSessionId !== sessionId || chatRuntime._sessionNavigationVersion !== navigation) return;
        // plan-20261120-message-loss：冷加载期间 WS 可能已推入新消息，按合并写入避免整表覆盖丢消息；
        // 合并落定后再提交首屏游标。
        if (!initialPage.current()) return;
        let messages: MessageOut[] = initialPage.items;
        set((s) => {
          messages = _mergeRefreshed(s.messages, initialPage.items, new Set());
          return {
            messages, turns, tasks, loading: false, sessionLoading: false,
            plansByTurn: restoreCards(sessionId,messages,turns,tasks,s.plansByTurn,s.pendingPlan?.turnId,parseServerTime),
            runningTurnId: running?.id ?? null,
            isRunning: Boolean(running),
            interruptedTurnId: interrupted?.id ?? null,
          };
        });
        initialPage.commit();
        // plan-282-1492: 首次加载（含重启进入）恢复"运行中"必须启动心跳兜底。
        // 此前只有缓存命中路径才启动心跳——若 DB 里那条 running 是上次异常退出遗留的
        // （后端已重启自愈 / turn 结束事件早已丢失），前端就会永远停在"执行中"，
        // 胶囊一直显示最后一步在跑。心跳 60s 无事件即 refreshTurns 纠偏。
        if (running) _startHeartbeat();

        // plan-20261122-message-send：占用统计只用于展示，首页首发无需等它完成。
        const usageAtLoad = get().usage;
        void api.getSessionUsage(sessionId).then((usage) => {
          // plan-560-2311 E5：请求期间可能已经切走——usage 是当前会话的顶层状态，
          // 写入别的会话会把旧会话的占用率显示在新会话胶囊上（切走越频繁越明显）。
          if (get().currentSessionId !== sessionId || chatRuntime._sessionNavigationVersion !== navigation
            || get().usage !== usageAtLoad) return;
          set({ usage: {
            input: usage.input,
            cached_input: usage.cached_input,
            output: usage.output,
            reasoning_output: usage.reasoning_output,
            total: usage.total,
            context_window: usage.context_window,
            agent_name: usage.agent_name,
            source: usage.source, // v1.1: 口径标注（api_last / est）
          }});
        }).catch(() => { /* 占用统计独立于会话加载 */ });

        // v11/v23: 恢复变更审核数据——∪(含 artifact 消息的 turn, 最近 10 个已完成 turn)。
        // 贴条需展示「从开始到现在」的未审核分组；artifact 消息精准标记有变更的历史 turn，
        // 避免为无变更 turn 发起无效请求。
        const changedTurnIds = new Set<number>();
        for (const m of messages) {
          if (m.msg_type === "artifact" && m.turn_id != null) changedTurnIds.add(m.turn_id);
        }
        for (const t of turns.filter((x) => x.status === "completed" || x.status === "awaiting_confirmation").slice(-10)) {
          changedTurnIds.add(t.id);
        }
        for (const id of changedTurnIds) {
          void get().loadTurnChanges(id, undefined, "warm");
        }

        // v19: 重建子代理卡片（历史会话刷新后可点击进右面板）
        void get().loadSessionSubagents();
        // plan-547: 切回会话若已空闲且存在排队输入，立即续发
        if (!get().isRunning) void get()._drainQueue();
      } catch (e) {
        // plan-387-1825 C3：失败也要清 sessionLoading，否则加载态永久停留。
        // plan-20261020-suggestion-gate：同样只清自己的——切走后由目标会话自行结束加载态。
        if (get().currentSessionId !== sessionId) return;
        set({ loading: false, sessionLoading: false, sessionLoadError: true, error: String(e) });
      }
    },

    deleteSession: async (sessionId) => {
      try {
        await api.deleteSession(sessionId);
        const sessions = await api.listSessions();
        // plan-156-620：删除的可能是子会话（不在 sessions 里），子会话桶同步重建
        void get().loadSubsessionIndex();
        clearMessageHistory(sessionId);
        set((s) => ({
          sessions,
          // v2.2: 同步清理已删除会话的分桶缓存
          ...(s.sessionState[sessionId]
            ? { sessionState: Object.fromEntries(Object.entries(s.sessionState).filter(([k]) => Number(k) !== sessionId)) }
            : {}),
        }));
        if (get().currentSessionId === sessionId) {
          const active = sessions.find((s) => s.status !== "archived" && s.id !== sessionId);
          if (active) await get().switchSession(active.id);
          else set({ currentSessionId: null, currentProjectId: null });
        }
        // plan-41-233：右面板按会话分桶——会话删除后清掉它的桶（终端/浏览器实例随卸载回收）。
        // 动态 import 避免 chat ↔ panel 静态循环依赖（与 store/ui.ts 的转发写法一致）。
        void import("./panel")
          .then(({ usePanelStore }) => usePanelStore.getState().dropBucket(sessionId))
          .catch(() => { /* 清理失败不阻塞删除流程 */ });
      } catch (e) {
        set({ error: String(e) });
      }
    },

    /** plan-20261025-shell（需求 8）：归档会话的唯一入口（侧栏行内按钮 / 侧栏菜单 / 标题栏菜单共用）。
     *  此前三处各自「改状态 + 刷新列表」，归档的若正是当前聚焦的会话，消息流仍停在这个已归档会话上。
     *  现在：归档的是当前会话（或当前子会话所属的主会话）时，回退到导航历史里上一个仍在列表中的会话；
     *  没有可回退的会话就回到新建任务页。导航历史同步剔除已归档项，前进 / 后退不会再落回去。 */
    archiveSession: async (sessionId) => {
      try {
        await api.updateSession(sessionId, { status: "archived" });
      } catch (e) {
        set({ error: String(e) });
        return false;
      }
      const before = get();
      const curId = before.currentSessionId;
      const cur = findSession(before, curId);
      const hitsCurrent = curId === sessionId || cur?.side_parent_id === sessionId;
      await get().loadBootstrap();
      const st = get();
      /** 仍可打开的会话：在主列表（或子会话桶）里、未归档、且不属于刚归档的会话 */
      const alive = (id: number) => {
        if (id === sessionId) return false;
        const s = findSession(st, id);
        return Boolean(s && s.status !== "archived" && s.side_parent_id !== sessionId);
      };
      // 导航历史去掉已归档项，并把游标换算到过滤后的位置（回退目标 = 原游标之前最近的可用项）
      let fallback: number | null = null;
      let fallbackIdx = -1;
      const hist: number[] = [];
      let cursor = -1;
      for (let i = 0; i < st.sessionHist.length; i++) {
        const id = st.sessionHist[i];
        if (!alive(id)) continue;
        if (hist[hist.length - 1] === id) continue; // 去掉相邻重复，避免前进 / 后退原地打转
        hist.push(id);
        if (i <= st.sessionHistIdx) cursor = hist.length - 1;
        if (hitsCurrent && i < st.sessionHistIdx) { fallback = id; fallbackIdx = hist.length - 1; }
      }
      set((s) => ({
        sessionHist: hist,
        sessionHistIdx: hitsCurrent ? fallbackIdx : Math.min(cursor, hist.length - 1),
        ...(s.sessionState[sessionId]
          ? { sessionState: Object.fromEntries(Object.entries(s.sessionState).filter(([k]) => Number(k) !== sessionId)) }
          : {}),
      }));
      if (hitsCurrent) {
        if (fallback != null) await get().switchSession(fallback, true);
        else get().startNewTask();
      }
      // 与删除同口径：会话的右面板桶（终端 / 浏览器实例）随之回收；动态 import 避免 chat ↔ panel 循环依赖
      void import("./panel")
        .then(({ usePanelStore }) => usePanelStore.getState().dropBucket(sessionId))
        .catch(() => { /* 清理失败不影响归档 */ });
      return true;
    },

    renameSession: async (sessionId, title) => {
      try {
        const updated = await api.renameSession(sessionId, title);
        set((s) => patchSession(s, sessionId, () => updated));
      } catch (e) {
        set({ error: String(e) });
      }
    },

    forkSession: async (sessionId) => {
      if (get().forkingSessions[sessionId]) return;
      const focusAtStart = get().currentSessionId;
      const navigationAtStart = chatRuntime._sessionNavigationVersion;
      const requestId = _forkRequestIds.get(sessionId) ?? crypto.randomUUID();
      _forkRequestIds.set(sessionId, requestId);
      set((s) => ({ forkingSessions: { ...s.forkingSessions, [sessionId]: true } }));
      try {
        const fork = await api.forkSession(sessionId, requestId);
        _forkRequestIds.delete(sessionId);
        set((s) => ({ sessions: [fork, ...s.sessions.filter((x) => x.id !== fork.id)] }));
        // plan-20261103-fork-ui：用户离开后安静加入列表，迟到响应不抢焦点。
        if (get().currentSessionId === focusAtStart && chatRuntime._sessionNavigationVersion === navigationAtStart) await get().switchSession(fork.id);
      } catch (e) {
        set({ error: `创建分支失败，可重试：${String(e)}` });
      } finally {
        set((s) => { const next = { ...s.forkingSessions }; delete next[sessionId]; return { forkingSessions: next }; });
      }
    },
  } satisfies Partial<ChatState>;
}

export { createNavigationActions };
