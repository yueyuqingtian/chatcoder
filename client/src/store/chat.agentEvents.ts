import { adoptWakeupTurn } from "../utils/wakeupMessages";
import type { ServerEventName } from "@chatcoder/shared/events";
import { type EventAction, type EventInput } from "./chat.contracts";
import { TERMINAL_SUBAGENT_STATUS, patchSession, setSessionRunning } from "./chat.lifecycle";

const onSessionWakeup = ({ set, payload }: EventInput) => {
    // v39: 子代理完成唤醒——服务端已创建新一轮（完成报告随该轮送达主代理）。
    // v44 修复：这里立即接管运行态，而不是只等随后的 turn.started——
    // 唤醒轮创建与 start_turn 之间存在延迟窗口，期间若无运行标记，
    // 左侧转圈会短暂/永久消失（turn.started 一旦丢失便再无恢复事件）。
    // plan-20261022-release-ci：邮箱唤醒（session.wakeup：子会话提问 / 派出的子会话全部结束 / 后台命令完成）
    // 此前前端完全没处理；两类唤醒同时把先于轮次广播的唤醒消息归入新轮（同 workflow.wakeup），
    // 否则唤醒期间它是一条没有归属的孤儿消息，上一轮的操作行、计时条停在中间。
    const wakeSid = Number((payload as { session_id?: unknown }).session_id ?? 0);
    const wakeTurnId = Number((payload as { turn_id?: unknown }).turn_id ?? 0) || null;
    if (wakeSid) {
      set((s) => ({
        ...(wakeSid === s.currentSessionId
          ? {
              isRunning: true,
              runningTurnId: s.runningTurnId ?? wakeTurnId,
              ...(wakeTurnId != null ? { messages: adoptWakeupTurn(s.messages, wakeTurnId) } : {}),
            }
          : {}),
        ...patchSession(s, wakeSid, (x) => setSessionRunning(x, true)),
      }));
    }
    return;
  };

const onScheduledTriggered = () => {return;};

const agentEvents = {
  "agent.completed": ({ set, get, payload }: EventInput) => {
    // v19: 子代理完成 → 卡片状态 done
    // plan-156-624：完成事件必须同时写下结束时刻——此前只改 status，计时条沿用启动时
    // 回填的 endedAt（≈开始时间），完成后恒定显示「已工作 0 秒」。
    const doneAid = Number(payload.agent_id ?? 0);
    const doneKind = String(payload.kind ?? "");
    const doneSid = Number(payload.session_id ?? 0);
    /* plan-20261030-subagent-resume-status：完成事件带真实终态（subagent.py 的
       _sync_task_status 在 done/failed/cancelled 时都会广播 agent.completed）。
       旧实线一律写 done——暂停 / 失败会先被刷成绿色「已完成」，接着再被
       subagent.failed 改回来；一旦后者丢失（断线重连），界面就把失败写成完成。 */
    const doneRawStatus = String(payload.status ?? "done");
    const doneStatus = doneRawStatus === "done" || doneRawStatus === "completed" ? "done" : doneRawStatus;
    // plan-20261019-subagent-ghost: 携带 session_id 的事件必须属于当前会话（串会话防护）
    if (doneSid && doneSid !== get().currentSessionId) return;
    if (doneAid) {
      const doneAt = new Date().toISOString();
      set((s) => {
        // plan-20261019-subagent-ghost: 主代理每轮结束也会广播 agent.completed
        // （agent_id=1）。旧实现不看 kind 就写 subagentMeta，工具卡因此多出
        // 「子代理 #1」，点开是一个没有任何消息的空面板。
        // 只有明确标为 sub，或本地已有该子代理的元信息时才更新。
        if (doneKind !== "sub" && !s.subagentMeta[doneAid]) return {};
        const prev = s.subagentMeta[doneAid];
        return {
          subagentMeta: {
            ...s.subagentMeta,
            [doneAid]: {
              ...(prev ?? {
                name: `子代理 #${doneAid}`, turnId: null, taskId: null, status: doneStatus,
              }),
              status: doneStatus,
              endedAt: prev?.endedAt ?? doneAt,
            },
          },
        };
      });
    }
    get().refreshTasks();
    // 库里 task 的起止时间是权威值：完成后再校正一次，用时会换成真实耗时
    void get().loadSessionSubagents();
    return;
  },
  "subagent.failed": ({ set, get, payload }: EventInput) => {
    // plan-330-1648 M7: 子代理失败/取消 → 卡片与面板展示原因（不再只有一个红叉）
    const fAid = Number(payload.agent_id ?? 0);
    const fKind = String(payload.kind ?? "");
    const fSid = Number(payload.session_id ?? 0);
    const fErr = typeof payload.error === "string" ? payload.error : "";
    const fStatus = String(payload.status ?? "failed");
    // plan-20261019-subagent-ghost: 同 agent.completed——不认识的代理不凭空建条目
    if (fSid && fSid !== get().currentSessionId) return;
    if (fAid) {
      set((s) => {
        if (fKind !== "sub" && !s.subagentMeta[fAid]) return {};
        const prev = s.subagentMeta[fAid];
        return {
          subagentMeta: {
            ...s.subagentMeta,
            [fAid]: {
              ...(prev ?? {
                name: `子代理 #${fAid}`, turnId: null, taskId: null, status: fStatus,
              }),
              status: fStatus,
              error: fErr || "未知原因",
              // plan-156-624：失败/取消也是终态，同样补结束时刻（否则计时条停在 0 秒）
              endedAt: prev?.endedAt ?? new Date().toISOString(),
            },
          },
        };
      });
    }
    get().refreshTasks();
    return;
  },
  "subagent.pending": ({ set, payload }: EventInput) => {
    // v39: 后台子代理运行数变化——>0 时主会话保持“运行中”并显示「等待子代理结束…」。
    // v44 修复（左侧转圈在子代理流程后消失）：=0 时**不再直接摘除运行标记**——
    // 主代理收工等待子代理、以及「子代理全部结束 → 唤醒轮启动」之间的窗口内，
    // isRunning 可能已是 false（如等待态），此时摘除会让转圈提前消失，
    // 且此后没有事件把它恢复（表现为“AI 还在跑但左侧不转圈”）。
    // 摘除统一交给权威事件：session.completed（含服务端空闲兜底补发）/
    // subagent.wakeup（唤醒轮接管）/ turn.started。
    const pSid = Number((payload as { session_id?: unknown }).session_id ?? 0);
    const pCount = Math.max(0, Number((payload as { pending?: unknown }).pending ?? 0));
    set((s) => {
      const isCurrent = pSid === s.currentSessionId;
      return {
        ...(isCurrent ? { pendingSubagents: pCount } : {}),
        ...(pSid ? patchSession(s, pSid, (x) => (pCount > 0 ? setSessionRunning(x, true) : x)) : {}),
      };
    });
    return;
  },
  "subagent.wakeup": onSessionWakeup,
  "session.wakeup": onSessionWakeup,
  "agent.started": ({ set, get, payload }: EventInput) => {
    // v19: 子代理启动 → 消息流卡片实时出现（engine 直启与 spawn_subagent 路径均广播）
    const aid = Number(payload.agent_id ?? 0);
    const kind = String(payload.kind ?? "");
    const startedSid = Number(payload.session_id ?? 0);
    // plan-20261019-subagent-ghost: 串会话防护——带会话 id 的事件必须属于当前会话
    if (startedSid && startedSid !== get().currentSessionId) return;
    if (aid && kind === "sub") {
      const turnId = payload.turn_id != null ? Number(payload.turn_id) : null;
      const taskId = payload.task_id != null ? Number(payload.task_id) : null;
      const name = String(payload.name ?? "") || `子代理 #${aid}`;
      // 工作流节点子代理：启动事件携带所属程序编号与派发时刻（服务端 _agent_started_extra），卡片据此即刻定位
      const programId = payload.workflow_program_id != null ? Number(payload.workflow_program_id) : null;
      const spawnMessageId = payload.spawn_message_id != null ? Number(payload.spawn_message_id) : null;
      const subagentMode = typeof payload.subagent_mode === "string" && payload.subagent_mode ? payload.subagent_mode : null;
      const subagentProfileName = typeof payload.subagent_profile_name === "string" ? payload.subagent_profile_name : null;
      const subagentRole = typeof payload.subagent_role === "string" && payload.subagent_role ? payload.subagent_role : null;
      set((s) => {
        const prev = s.subagentMeta[aid];
        /* plan-20261018-subagent-status-fix：终态不可逆。
           `agent.started` 可能迟到或重放（断线补发），旧实现无条件把 status 写回
           running 并把 endedAt 清空——已完成甚至失败的子代理就此永久停在「运行中」。
           plan-20261030-subagent-resume-status：**续跑广播带 resumed=true**，那是
           真真切切重新开跑（后端同时把 tasks 拉回 in_progress），必须恢复运行态
           并清掉上一次的失败原因与结束时刻；否则消息流在更新、状态却一直是失败。 */
        const resumedAgain = payload.resumed === true;
        const prevTerminal = !resumedAgain && prev != null
          && TERMINAL_SUBAGENT_STATUS.has(String(prev.status));
        const status = prevTerminal ? prev!.status : "running";
        return {
          subagentMeta: {
            ...s.subagentMeta,
            [aid]: {
              name,
              turnId: turnId ?? prev?.turnId ?? null,
              taskId: taskId ?? prev?.taskId ?? null,
              status,
              // plan-156-624：启动即记开始时刻；重复广播时保留最早的开始时刻。
              // 续跑是新一轮交付，重新计时才有意义（与 SubagentPanel 的「用时」一致）。
              startedAt: resumedAgain ? new Date().toISOString()
                : (prev?.startedAt ?? new Date().toISOString()),
              // 终态条目保留原结束时刻；续跑则清空（这一段还在跑）
              endedAt: prevTerminal ? (prev!.endedAt ?? null) : null,
              // 续跑清掉上次的失败/暂停原因，否则卡片与面板会继续红着写旧错误
              ...(resumedAgain ? { error: null } : {}),
              programId: programId ?? prev?.programId ?? null,
              spawnMessageId: spawnMessageId ?? prev?.spawnMessageId ?? null,
              subagentMode: subagentMode ?? prev?.subagentMode ?? null,
              subagentRole: subagentRole ?? prev?.subagentRole ?? null,
              subagentProfileName: subagentProfileName ?? prev?.subagentProfileName ?? null,
            },
          },
        };
      });
    }
    return;
  },
  "agent.updated": () => {return;},
  "task.planned": ({ get }: EventInput) => {get().refreshTasks();
    get().refreshMessages();
    return;},
  "api.retry": () => {return;},
  "turn.status": ({ set, payload }: EventInput) => {
    // v35: turn 级瞬态状态（重试/恢复提示），流式状态行展示；text 为空串表示清除
    const statusText = typeof payload.text === "string" ? payload.text : null;
    set({ turnStatus: statusText && statusText.length > 0 ? statusText : null });
    return;
  },
  "config.changed": onScheduledTriggered,
  "scheduled.triggered": onScheduledTriggered,
} satisfies Partial<Record<ServerEventName, EventAction>>;

export { agentEvents };
