import { chatRuntime } from "./chat.runtime";
import type { ServerEventName } from "@chatcoder/shared/events";
import { useWorkflowStore } from "./workflow";
import { useBgTaskStore } from "./bgTasks";
import { type ChatGet, type ChatSet, type ChatState, type EventAction } from "./chat.contracts";
import { turnEvents } from "./chat.turnEvents";
import { agentEvents } from "./chat.agentEvents";
import { outputEvents } from "./chat.outputEvents";
import { sessionEvents } from "./chat.sessionEvents";
import { _onWorkflowWakeup, _startHeartbeat } from "./chat.lifecycle";

/** 每个协议事件必须恰有处理入口；新增事件漏登记时静态检查失败。 */
const eventHandlers: Readonly<Record<ServerEventName, EventAction>> = {
  ...turnEvents,
  ...agentEvents,
  ...outputEvents,
  ...sessionEvents,
};

function createEventsActions(set: ChatSet, get: ChatGet) {
  return {

    handleWs: (event, payload, replay) => {
      const st = get();
      /* plan-549-2281 复盘：补发批次标记。WsClient 给 sync 期间缓存的事件统一打 replay=true，
       * 批次结束帧之后派发的事件一律不带。流式增量只丢带标记的那批（服务端本就不把
       * token/thinking delta 写进补偿缓冲，补发批次里实际上不会有 delta），
       * 而切回会话后 1 秒内到达的**实时**增量不再被旧的时间窗守卫丢掉。 */
      const isReplay = Boolean(replay);
      // 运行中收到任何 WS 事件时重置心跳（§9.1 #3：60s 无事件超时兜底）
      if (st.isRunning) _startHeartbeat();
      // 工作流唤醒状态（待唤醒 / 唤醒轮接管 / 放弃）不是程序快照的刷新信号，单独处理，不转发给工作流 store
      if (event === "workflow.wakeup") {
        _onWorkflowWakeup(payload);
        return;
      }
      // 工作流事件不进入会话消息流：统一转发到工作流 store（以快照为准，事件只作刷新信号）
      if (event.startsWith("workflow.")) {
        useWorkflowStore.getState().applyEvent(payload);
        return;
      }
      // plan-20261020-bgtask：后台命令的启动 / 退出不进入消息流，转发到后台任务 store（按 payload.session_id 归属）
      if (event.startsWith("bg.process.")) {
        useBgTaskStore.getState().applyEvent(event, payload);
        return;
      }
      // v2.1: 事件名契约化（packages/shared/src/events.ts 穷举），default 走 never 编译期兜底
      const ev = event as ServerEventName;
      if (chatRuntime.turnReceipts.size && ev.startsWith("turn.")) {
        const session = Number(payload.session_id ?? st.currentSessionId);
        chatRuntime.turnReceipts.get(session)?.observe(ev, payload);
      }
      if (Object.hasOwn(eventHandlers, ev)) eventHandlers[ev]({ set, get, payload, replay, isReplay });
    },
  } satisfies Partial<ChatState>;
}

export { createEventsActions };
