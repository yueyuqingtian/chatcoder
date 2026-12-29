import { api } from "../api/client";
import { globalWsClient } from "../api/ws";
import { normalizeApprovalMode, normalizeDraftMode } from "./drafts";
import type { ServerEventName } from "@chatcoder/shared/events";
import { pendingActions, kindOfDetail } from "./pendingInteractions";
import { type ChatSet, type ChatState } from "./chat.contracts";
import { chatRuntime } from "./chat.runtime";
import {
    _setWakeupPending, patchSession, patchSubsessionRow, scheduleWorkflowSessionRefresh, setSessionRunning,
    subsessionRunningOf,
  } from "./chat.lifecycle";

function createGlobalEventsActions(set: ChatSet) {
  return {

    connectGlobalEvents: () => {
      if (chatRuntime._globalWsUnsub) return;
      // plan-522-2209：全局事件是一次性的——断线重连、页面重载都会丢。连上（含重连）后拉一次
      // 后端未决清单重建索引，否则「有东西在等我」会因为一次网络抖动永久消失。
      // 先注册再 connect：onOpen 在当前已连上时会立刻回调，顺序反过来会漏掉首次连接。
      chatRuntime._globalOpenUnsub = globalWsClient.onOpen(() => {
        const startedAt = pendingActions.snapshotVersion();
        void api.getPendingApprovals()
          .then((res) => pendingActions.reconcile(res.items, startedAt))
          .catch(() => { /* 拉取失败不阻塞界面：后续到达的事件仍会补齐索引 */ });
      });
      globalWsClient.connect();
      chatRuntime._globalWsUnsub = globalWsClient.on((ev) => {
        const p = ev.payload as Record<string, unknown>;
        // plan-248-1258 M3.4: 符号索引进度（全局事件，无 session_id）——
        // 转成 window 事件供索引库页面刷新；不进入会话状态机。
        if (ev.event === "symbol_index.progress") {
          try {
            window.dispatchEvent(new CustomEvent("chatcoder:symbol-index-progress", { detail: p }));
          } catch { /* ignore */ }
          return;
        }
        const sid = Number(p.session_id ?? 0);
        if (!sid) return;
        // plan-522-2209：审批 / 提问到达与答复的跨会话索引。
        // 全局通道早就在转发这两个事件（_GLOBAL_FORWARD_EVENTS），但侧栏从无消费者——
        // 这就是「非当前会话在等你，左栏却什么都不显示」的根因。
        // plan-20261103-interactions：索引保存完整详情，同时驱动侧栏与当前会话输入区。
        if (ev.event === "approval.request") {
          const approvalId = String(p.approval_id ?? "");
          const detail = (p.detail || {}) as Record<string, unknown>;
          pendingActions.noteRequest(sid, approvalId, kindOfDetail(detail), detail);
          return;
        }
        if (ev.event === "approval.response") {
          pendingActions.clearRequest(sid, String(p.approval_id ?? ""));
          return;
        }
        // plan-549-2281 复盘清理：`subsession.created` 死分支已删除——子会话创建下线后
        // 服务端不再发出该事件（ws 转发白名单已同步移除），历史子会话桶只在启动/重连时重建。
        // plan-156-620：子会话行的运行态 / 标题同步（子会话不在 sessions 里，下方各分支覆盖不到）
        {
          const running = subsessionRunningOf(ev.event, p);
          const title = ev.event === "session.updated" && typeof p.title === "string" ? p.title : null;
          if (running != null || title) {
            set((s) => {
              const next = patchSubsessionRow(s.subsessionsByParent, sid, (x) => ({
                ...(running != null ? setSessionRunning(x, running) : x),
                ...(title ? { title } : {}),
              }));
              if (!next) return {};
              // 当前就在这个子会话里：终态事件同时复位视图运行态（下方分支只认主会话列表，覆盖不到子会话）
              const resetCurrent = running === false && s.currentSessionId === sid;
              return {
                subsessionsByParent: next,
                ...(resetCurrent ? { isRunning: false, runningTurnId: null } : {}),
              };
            });
          }
        }
        if (ev.event === "workflow.run.updated") {
          scheduleWorkflowSessionRefresh();
          return;
        }
        if (ev.event === "workflow.wakeup") {
          // 非当前会话的侧栏转圈也要在「工作流结束 → 唤醒轮启动」的空档里保持（当前会话由会话通道处理，两条通道的置位幂等）。
          // 唤醒轮已创建（带 turn_id）时先置运行标记再清待唤醒标记——转圈不断，不必等随后的 turn.started
          const pending = p.pending === true;
          if (!pending && Number(p.turn_id ?? 0) > 0) {
            set((s) => {
              if (!s.sessions.some((x) => x.id === sid)) return {};
              // plan-560-2311 E5：走统一入口，同时覆盖子会话桶
              return patchSession(s, sid, (x) => setSessionRunning(x, true));
            });
          }
          _setWakeupPending(sid, pending);
          return;
        }
        const event = ev.event as ServerEventName;
        // plan-522-2209：计划待确认（awaiting_confirmation）的实时同步——侧栏等待图标跨会话的数据源。
        // 不 return：回到 running 时下面还有「置位运行标记」分支要照常执行。
        // 子会话也会出计划，patchSession 会落到子会话桶，两处都覆盖。
        if (event === "turn.updated") {
          const status = String(p.status ?? "");
          const turnId = Number(p.turn_id ?? 0);
          const planPatch = status === "awaiting_confirmation"
            ? { plan_awaiting: true, ...(turnId > 0 ? { plan_awaiting_turn_id: turnId } : {}) }
            : status === "running" || status === "completed" || status === "failed"
              || status === "interrupted" || status === "cancelled"
              ? { plan_awaiting: false, plan_awaiting_turn_id: null }
              : null;
          if (planPatch) {
            set((s) => patchSession(s, sid, (x) => ({ ...x, ...planPatch })));
          }
        }
        if (event === "session.completed") {
          const ts = typeof p.last_activity_at === "string" ? p.last_activity_at : null;
          // v44 修复（左侧转圈在子代理流程后消失）：与会话级通道同口径——后台子代理
          // 仍在跑（subagent_pending>0）时必须保持运行标记。此前这里无条件摘除，
          // 与会话级通道（按 pending 保持）对同一事件的处理互相打架：两条 WS 到达
          // 顺序不定，全局后到就会把转圈摘掉，且此后全局通道没有任何恢复事件
          // （turn.started / subagent.* 均不转发），侧栏长时间停在“空闲”假象。
          const subPending = Math.max(0, Number(p.subagent_pending ?? 0));
          set((s) => {
            if (!s.sessions.some((x) => x.id === sid)) return {};
            return {
              ...patchSession(s, sid, (x) => (
                { ...setSessionRunning(x, subPending > 0), ...(ts ? { last_activity_at: ts } : {}) }
              )),
              ...(s.currentSessionId === sid ? { isRunning: false, runningTurnId: null } : {}),
            };
          });
          return;
        }
        // v44 修复：运行态**恢复**分支——后台会话的新轮启动（turn.started）/ 子代理唤醒
        // （subagent.wakeup）/ 子代理开始运行（subagent.pending>0）/ turn 回到 running
        // 时同步置位运行标记。只置位、不清除：摘除统一由 session.completed 权威事件
        // 负责（含服务端空闲兜底补发），避免多条通道对同一会话互相覆盖。
        if (event === "turn.started" || event === "subagent.wakeup" || event === "session.wakeup"
            || (event === "turn.updated" && p.status === "running")
            || (event === "subagent.pending" && Number(p.pending ?? 0) > 0)) {
          set((s) => {
            if (!s.sessions.some((x) => x.id === sid)) return {};
            return patchSession(s, sid, (x) => setSessionRunning(x, true));
          });
          return;
        }
        if (event === "session.updated") {
          const title = typeof p.title === "string" ? p.title : null;
          const ts = typeof p.last_activity_at === "string" ? p.last_activity_at : null;
          const pm = p.permission_mode;
          // plan-75-332: 执行模式新三档（agent/plan/readonly）——旧值经归一化，
          // 避免侧栏会话留下模式菜单选不中的脏值。
          const permissionMode = typeof pm === "string" && pm ? normalizeDraftMode(pm) : null;
          // plan-75-332: 权限模式同步（后台会话改权限后侧栏/输入框要跟随）
          const am = p.approval_mode;
          const approvalMode = typeof am === "string" && am ? normalizeApprovalMode(am) : null;
          if (!title && !ts && !permissionMode && !approvalMode) return;
          set((s) => {
            if (!s.sessions.some((x) => x.id === sid)) return {};
            return patchSession(s, sid, (x) => ({ ...x, ...(title ? { title } : {}), ...(ts ? { last_activity_at: ts } : {}),
              ...(permissionMode ? { permission_mode: permissionMode } : {}),
              ...(approvalMode ? { approval_mode: approvalMode } : {}) }));
          });
          return;
        }
        if (event === "message.created") {
          const msg = p.msg as Record<string, unknown> | undefined;
          const ts = typeof msg?.created_at === "string" ? msg.created_at : null;
          if (!ts) return;
          set((s) => {
            if (!s.sessions.some((x) => x.id === sid)) return {};
            return patchSession(s, sid, (x) => ({ ...x, last_activity_at: ts }));
          });
        }
      });
    },

    disconnectGlobalEvents: () => {
      if (chatRuntime._globalWsUnsub) {
        chatRuntime._globalWsUnsub();
        chatRuntime._globalWsUnsub = null;
      }
      // plan-522-2209：一并解绑「连上即重建索引」的回调，避免重连时用旧闭包重复拉取
      if (chatRuntime._globalOpenUnsub) {
        chatRuntime._globalOpenUnsub();
        chatRuntime._globalOpenUnsub = null;
      }
      globalWsClient.disconnect();
    },
  } satisfies Partial<ChatState>;
}

export { createGlobalEventsActions };
