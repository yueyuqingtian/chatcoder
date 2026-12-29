import { _clearPendingDeltas } from "./chat.stream";
import { pauseEnded } from "./queuePause";
import { changeReads, knownClean } from "./changeReads";
import { api } from "../api/client";
import { ApiError } from "../api/client";
import { ownsTurn, previewLease, readPreview, runRollback } from "./rollbackExchange";
import { initialMessages } from "./messageHistory";
import { useWorkflowStore } from "./workflow";
import { type ChatGet, type ChatSet, type ChatState } from "./chat.contracts";
import { chatRuntime } from "./chat.runtime";
import { _resetSessionState } from "./chat.recovery";
import { _clearHeartbeat, _setWakeupPending, _startHeartbeat, _stoppingTurnIds, patchSession, setSessionRunning } from "./chat.lifecycle";
import { _snapshotSlice } from "./chat.snapshot";

function createRollbackActions(set: ChatSet, get: ChatGet) {
  let pendingOwner:(()=>boolean)|undefined;
  function belongs(sid:number,tid:number){
    const nav=chatRuntime._sessionNavigationVersion;
    return ()=>get().currentSessionId===sid&&nav===chatRuntime._sessionNavigationVersion&&ownsTurn(get(),sid,tid);
  }
  return {
    // plan-404-1892（图5）：进入新任务空态——各处入口此前手写清空子集，漏 artifacts / turnChanges /
    // plansByTurn / todos / 子代理数据等，导致新任务下右侧任务摘要继续渲染上一会话产物。
    startNewTask: () => {
      const previous = get().currentSessionId;
      if (previous != null) changeReads.leave(previous);
      chatRuntime._sessionNavigationVersion += 1;
      set({ currentSessionId: null, ..._resetSessionState() });
    },

    // plan-20261018-turn-changes: 撤销顺序锁——只有最新有文件改动的轮次可撤销。
    // 【plan-20261018-turn-changes-fix】此前只有「切会话 / 撤销成功 / WS 撤销事件」三处拉锁，
    // turn 跑完后从不重拉 —— 一轮任务正常结束（含中途插队续写）后 latestChangeTurnId 仍是旧值
    // 或 null，卡片撤销按钮就此永久禁用，只有切一次会话才能恢复。现在所有结束路径都会重拉。
    // 失败时补一次延迟重试：一次网络抖动不该让整轮撤销能力一直不可用。
    loadRevertLock: async (sessionId) => {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const lock = await api.getRevertLock(sessionId);
          if (get().currentSessionId !== sessionId) return;
          set({ latestChangeTurnId: lock.latest_turn_id, revertLockLoaded: true });
          return;
        } catch {
          // 非关键路径：第一次失败等 600ms 再试，仍失败则保留旧值（后端仍会做 409 强校验）
          if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
        }
      }
    },

    // plan-20261018-turn-changes: 仅撤销该轮文件改动（不删消息、不改 turn 状态）。
    // 成功后清掉该轮变更缓存并重拉锁，让上一轮卡片解锁；失败把原因写进消息流错误卡。
    // plan-20261026-round-changes: 传 extraTurnIds 时按整组撤销——组内每一轮的缓存与签名一起清，
    // 否则续跑轮键上的残留会让卡片重挂载后仍读出旧清单（用户会以为撤销没生效）。
    revertTurnFiles: async (turnId, allowPartial = false, extraTurnIds) => {
      const sid = get().currentSessionId;
      if (sid == null) return { ok: false };
      try {
        await api.revertTurnFiles(turnId, allowPartial, extraTurnIds);
        for (const id of [turnId, ...(extraTurnIds ?? [])]) changeReads.invalidate(sid, id);
      } catch (e) {
        const msg = e instanceof ApiError ? e.message : String(e);
        // plan-20261019-toolcard-v2：文件在本轮之后被改动 → 严格拒绝。逐文件原因由变更卡片的撤销弹窗展示，
        // 不再叠一张消息流错误卡（同一件事两处提示会让人以为发生了两次失败）。
        if (e instanceof ApiError && e.code === "conflict") {
          const raw = (e.detail as { conflicts?: unknown } | undefined)?.conflicts;
          const conflicts = Array.isArray(raw)
            ? (raw as Array<{ path?: unknown; reason?: unknown }>)
                .filter((c) => typeof c?.path === "string")
                .map((c) => ({ path: String(c.path), reason: typeof c.reason === "string" ? c.reason : "" }))
            : [];
          return { ok: false, message: msg, conflicts };
        }
        if (get().currentSessionId === sid) get().setFlowError(`撤销失败：${msg}`, turnId);
        return { ok: false, message: msg };
      }
      if (get().currentSessionId === sid) {
        const roundIds = [turnId, ...(extraTurnIds ?? [])];
        set((s) => {
          const next = { ...s.turnChanges };
          const nextSig = { ...s.turnChangesSig };
          for (const id of roundIds) {
            delete next[id];
            delete nextSig[id];
          }
          return { turnChanges: next, turnChangesSig: nextSig, productsRefreshTick: s.productsRefreshTick + 1 };
        });
        void get().loadRevertLock(sid);
        // 后端已删除该组写盘记录 → 重拉返回空，卡片随之消失（双保险）
        void get().loadTurnChanges(turnId, extraTurnIds);
      }
      return { ok: true };
    },

    // v11: 拉取该 turn 的变更审核清单（含后端持久化审核状态）。失败静默，下次完成/切会话时重试。
    // plan-20261026-round-changes: extraTurnIds 传整组续跑轮，清单是跨轮聚合结果，仍写在基底轮键上。
    loadTurnChanges: async (turnId, extraTurnIds, mode = "live") => {
      /* 【串会话修复】会话归属校验：请求由旧会话的事件/写盘广播发起后，响应可能
       * 等到用户已切走才返回——旧实现无条件 set，会把旧会话的变更写进新会话的
       * turnChanges（胶囊里凭空冒出「变更 #N」，按不到当轮用户消息时还回退成兜底标签）。
       * 切走时的结果归位到该会话的缓存切片：切回随视图恢复，既不串也不丢。 */
      const sid = get().currentSessionId;
      // 整组签名：与卡片里的 roundIds.join(",") 同口径，用于判定「续跑轮加入后要重拉」
      const sig = [turnId, ...(extraTurnIds ?? [])].join(",");
      if (mode !== "live") {
        const state = get();
        if (sid == null || state.turnChangesSig[turnId] === sig && state.turnChanges[turnId] !== undefined) return;
        if (knownClean(state.turns, sid, [turnId, ...(extraTurnIds ?? [])])) return;
      }
      return changeReads.request(sid, turnId, sig, mode, async signal => {
        const changes = await api.getTurnChanges(turnId, extraTurnIds, signal);
        if (signal.aborted) return;
        if (get().currentSessionId === sid) {
          set((s) => ({
            turnChanges: { ...s.turnChanges, [turnId]: changes },
            turnChangesSig: { ...s.turnChangesSig, [turnId]: sig },
          }));
        } else if (sid != null) {
          set((s) => {
            const slice = s.sessionState[sid];
            if (!slice) return {};
            return {
              sessionState: {
                ...s.sessionState,
                [sid]: {
                  ...slice,
                  turnChanges: { ...slice.turnChanges, [turnId]: changes },
                  turnChangesSig: { ...(slice.turnChangesSig ?? {}), [turnId]: sig },
                },
              },
            };
          });
        }
      });
    },

    // v11: 批量审核——乐观更新本地状态后 PUT 持久化；失败回滚并提示（消息流错误卡）。
    reviewFiles: async (turnId, paths, reviewed) => {
      // 【串会话修复】失败回滚同样按会话归属——切走后的回滚不得写进新会话。
      const sid = get().currentSessionId;
      changeReads.invalidate(sid, turnId);
      const prev = get().turnChanges[turnId] ?? [];
      set((s) => ({
        turnChanges: {
          ...s.turnChanges,
          [turnId]: (s.turnChanges[turnId] ?? []).map((c) =>
            paths.includes(c.path) ? { ...c, reviewed } : c,
          ),
        },
      }));
      try {
        await api.reviewFiles(turnId, paths, reviewed);
      } catch (e) {
        if (get().currentSessionId === sid) {
          set((s) => ({ turnChanges: { ...s.turnChanges, [turnId]: prev } }));
          // plan-308-1542 需求1：审核写入失败属任务执行类——只进消息流
          get().setFlowError(`保存审核状态失败：${String(e)}`, turnId);
        } else if (sid != null) {
          set((s) => {
            const slice = s.sessionState[sid];
            if (!slice) return {};
            return {
              sessionState: {
                ...s.sessionState,
                [sid]: { ...slice, turnChanges: { ...slice.turnChanges, [turnId]: prev } },
              },
            };
          });
        }
      }
    },

    stopSessionExecution: async () => {
      const sid = get().currentSessionId;
      if (sid == null) return;
      try {
        await api.stopSession(sid);
      } catch (e) {
        set({ error: `停止失败：${String(e)}` });
        return;
      }
      // 待送达的唤醒已在服务端取消（事件之外的兜底：事件丢失也不会残留忙碌）
      _setWakeupPending(sid, false);
      // 运行中的工作流已在服务端暂停：刷新本会话的程序状态（事件推送之外的兜底）
      void useWorkflowStore.getState().loadSession(sid);
    },

    cancelTurn: async () => {
      const st = get();
      const runningTurnId = st.runningTurnId;
      if (runningTurnId && _stoppingTurnIds.has(runningTurnId)) return;

      let turnId: number;
      if (runningTurnId) {
        turnId = runningTurnId;
      } else {
        // plan-365-1770：本地没有 runningTurnId 但界面仍在运行态（发送在途/状态脱节）时，
        // 直接 return 会让「停止」按钮点了没反应；按会话向后端补查当前运行的 turn。
        /* plan-723-3029 R3：复位窗口里只有 hint（isRunning 已被 _sliceToView 复位）也要继续往下走——
         * 交给后面的「向后端补查 running turn」，否则停止键点了完全没反应。 */
        if ((!st.isRunning && st.runtimeHintTurnId == null) || !st.currentSessionId) return;
        const sid = st.currentSessionId;
        let found: number | null = null;
        try {
          const turns = await api.listTurns(sid);
          const running = turns
            .filter((t) => t.status === "running")
            .sort((a, b) => b.id - a.id)[0];
          found = running ? running.id : null;
        } catch {
          found = null;
        }
        if (get().currentSessionId !== sid) return; // 等待期间切了会话：不再作用于新会话
        if (found == null) {
          // 后端也没有运行中的 turn：无目标可取消，本地复位运行态即可。
          _clearHeartbeat();
          set((s) => ({
            runningTurnId: null,
            isRunning: false,
            // plan-723-3029 R3：后端确认没有运行中的 turn，hint 一并作废
            runtimeHintTurnId: null,
            ...patchSession(s, sid, (x) => setSessionRunning(x, false)),
          }));
          return;
        }
        turnId = found;
      }
      _stoppingTurnIds.add(turnId);
      _clearPendingDeltas(); // 同一动画帧内已排队的尾字也不能在停止后重新出现。
      _clearHeartbeat();
      // 停止是用户明确的本地控制操作：先清理 UI，再等待后端信号/落库。
      set((s) => ({
        runningTurnId: null,
        isRunning: false,
        // plan-723-3029 R3：停止是用户明确的本地控制操作，hint 随之失效（否则输入框会一直判忙）
        runtimeHintTurnId: null,
        ...pauseEnded(s, s.currentSessionId, turnId, "interrupted"),
        interruptedTurnId: turnId,
        turns: s.turns.map((t) => (t.id === turnId ? { ...t, status: "interrupted" } : t)),
        streamingBuffers: {},
        thinkingBuffers: {},
        subagentStreams: {},
        subagentThinking: {},
        // v43: 一并清空子代理等待态——停止会连带取消所有子代理（后端 cancel_turn），
        // 否则残留的 pendingSubagents>0 会在消息流尾部留一条「等待子代理结束…」兜底行。
        pendingSubagents: 0,
        pendingApproval: null,
        approvalQueue: [],
        approvalExplain: null,
        ...(s.currentSessionId != null
          ? patchSession(s, s.currentSessionId, (x) => setSessionRunning(x, false))
          : {}),
      }));
      // 取消接口有专用短超时；失败不覆盖已经完成的本地停止。
      void api.cancelTurn(turnId).catch(() => {
        // plan-371-1788：请求失败必须解除防重标记并校准状态——否则该 turnId 会永久
        // 抑制 running 回跳（turn.updated / refreshTurns 都跳过它），停止按钮不再
        // 出现、再点也无效，用户视角就是「点停止没有反应」。失败不等于未取消失败，
        // 真实状态以刷新结果为准（若已停，拉到的就是 interrupted/completed）。
        _stoppingTurnIds.delete(turnId);
        void get().refreshTurns();
      });
    },
    forceStop: async () => {
      // 保留兼容入口，统一走同一套乐观停止逻辑，避免两套状态清理漂移。
      await get().cancelTurn();
    },
    resumeTurn: async () => {
      const { interruptedTurnId, currentSessionId } = get();
      if (!interruptedTurnId || !currentSessionId) return;
      try {
        const turn = await api.resumeTurn(interruptedTurnId);
        set((s) => ({
          turns: s.turns.map((t) => (t.id === turn.id ? turn : t)),
          runningTurnId: turn.id, isRunning: true, interruptedTurnId: null,
        }));
        _startHeartbeat();
      } catch (e) {
        set({ error: String(e) });
      }
    },

    rollbackTurn: async (turnId, restoreToComposer = true, allowPartial = false) => {
      const { currentSessionId } = get();
      if(!currentSessionId)return false;
      const current=belongs(currentSessionId,turnId);
      if(!current())return false;
      const navigation=chatRuntime._sessionNavigationVersion;
      const active=()=>get().currentSessionId===currentSessionId&&navigation===chatRuntime._sessionNavigationVersion;
      try{
        await runRollback(currentSessionId,turnId,restoreToComposer,allowPartial);
      }catch(e){
        if(!current())return false;
        if(e instanceof ApiError&&e.status===409){
          await get().requestRollbackPreview(turnId);
        }else set({error:String(e)});
        return false;
      }
      if(!active())return true;
      try{
        const [initialPage, turns, tasks] = await Promise.all([
          initialMessages(currentSessionId),
          api.listTurns(currentSessionId),
          api.listSessionTasks(currentSessionId),
        ]);
        // plan-568-2333：回滚要经过「取消 → 回滚 → 三次拉取」多个往返，期间用户可能已切走。
        // 下面的 set 会整表覆盖 messages/turns/tasks，不校验归属就会把旧会话数据写进新会话
        // （与 refreshMessages / loadSessionSubagents 同一套防护口径）。后端已回滚成功，
        // 因此返回 true——调用方据此不会再去拉旧会话的回滚预览（那同样会串会话）。
        if(!active() || !initialPage.current())return true;
        const messages = initialPage.items;
        initialPage.commit();
        // plan-1094: 回滚成功后立即清掉该 turn 及其之后的待审缓存——后端已物理删除
        // RollbackWrite(turn_id >= turn_id)，前端缓存残留会让贴条持续显示「N 待审」
        const nextChanges = { ...get().turnChanges };
        // plan-20261026-round-changes: 签名与清单缓存同生命周期
        const nextSig = { ...get().turnChangesSig };
        for (const k of Object.keys(nextChanges)) {
          if (Number(k) >= turnId) {
            delete nextChanges[Number(k)];
            delete nextSig[Number(k)];
          }
        }
        set({
          messages, turns, tasks,
          turnChanges: nextChanges,
          turnChangesSig: nextSig,
          isRunning: false, runningTurnId: null,
        });
        // v38: 回滚完成后同步快照到 sessionState 分桶，避免切走再切回时闪现已撤销消息
        const slice = _snapshotSlice(get());
        set((s) => ({ sessionState: { ...s.sessionState, [currentSessionId]: slice } }));
        return true;
      }catch{
        // 已有成功回执，不能按写入失败重新预览，更不能自动再提交一次。
        if(active())set({error:"回滚已完成，暂未刷新会话。请重新打开此会话核对。"});
        return true;
      }
    },

    requestRollbackPreview: async turnId=>{
      const sid=get().currentSessionId;
      if(!sid)return false;
      const owns=belongs(sid,turnId);
      if(!owns())return false;
      const valid=previewLease();
      if(!valid)return false;
      const current=()=>valid()&&owns();
      try{
        const pending=await readPreview(turnId);
        if(!current())return false;
        pendingOwner=current;
        set({rollbackPending:pending});
        return true;
      }catch(e){
        if(current())set({error:String(e).includes("无快照")?
          "该消息暂无可回滚的内容（快照缺失），可直接修改后重新发送":String(e)});
        return false;
      }
    },
    confirmRollback:async opts=>{
      const pending=get().rollbackPending;
      const current=pendingOwner;
      pendingOwner=undefined;
      set({rollbackPending:null});
      if(!pending||!current?.())return;
      await get().rollbackTurn(pending.turnId,opts?.restoreToComposer??true,opts?.allowPartial??false);
    },
    cancelRollback:()=>{
      pendingOwner=undefined;
      set({rollbackPending:null});
    },
  } satisfies Partial<ChatState>;
}

export { createRollbackActions };
