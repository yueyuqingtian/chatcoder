import type { MessageOut, TurnOut } from "@chatcoder/shared";
import { regenerateInput, resolveFailedReply } from "../core/failedReply";
import type { NativeReplayPayload, NativeTranscriptModel } from "./types";

export type Row = {
  key: string;
  turn?: TurnOut;
  items: MessageOut[];
};
export function textOf(msg: MessageOut) {
  return typeof msg.content?.text === "string" ? msg.content.text : "";
}
export function systemLabel(msg: MessageOut, en: boolean) {
  const c = msg.content;
  if (!c) return "";
  if (c.goal_continuation) {
    const n = Number(c.goal_turn);
    return (en ? "Goal resumed" : "目标续跑") + (n > 0 ? (en ? " · Round " + n : " · 第 " + n + " 轮") : "");
  }
  if (c.workflow_wakeup) return en ? "Workflow" : "工作流";
  if (c.subagent_wakeup) {
    switch (c.wakeup_reason) {
      case "bg_command_done": return en ? "Background command finished" : "后台命令已完成，继续执行";
      case "subsession_question": return en ? "Question from side chat" : "侧边对话提出了问题";
      case "subsession_result": return en ? "Side chat finished" : "侧边对话已完成";
      case "main_reply": return en ? "Main chat replied" : "主会话已答复，继续执行";
      default: return en ? "Subagent finished" : "子代理已完成，继续执行";
    }
  }
  return "";
}
export function isThought(msg: MessageOut) {
  return msg.msg_type === "thinking" || msg.content?.thinking === true;
}
export function publicMessage(msg: MessageOut) {
  return !isThought(msg) && !systemLabel(msg, false) && msg.msg_type === "text" && msg.sender_type !== "system";
}

/** 对齐老版 pruneModelDividers：隐藏历史 fork 分隔线，折叠连续 model_changed 并去掉尾部悬空项。 */
function droppedDividers(messages: readonly MessageOut[], sessionId: number | null, dropTrailing: boolean): Set<number> | null {
  let drop: Set<number> | null = null;
  let pending: MessageOut | null = null;
  for (const m of messages) {
    if (m.session_id !== sessionId || m.thread_id != null) continue;
    const isSystem = m.sender_type === "system";
    const divider = isSystem ? m.content?.divider : undefined;
    if (divider === "fork") {
      (drop ??= new Set()).add(m.id);
      continue;
    }
    if (divider === "model_changed") {
      if (pending) (drop ??= new Set()).add(pending.id);
      pending = m;
    } else if (!isSystem) {
      pending = null;
    }
  }
  if (dropTrailing && pending) (drop ??= new Set()).add(pending.id);
  return drop;
}

/** 不排序整个缓存，不把工具/内部唤醒当作可重发提问。旧行引用稳定，Vue 只重绘变化行。 */
export function collectRows(model: NativeTranscriptModel, previous: readonly Row[]) {
  const old = new Map(previous.map(row => [row.key, row]));
  const turns = new Map(model.turns.filter(t => t.session_id === model.sessionId).map(t => [t.id, t]));
  const dropped = droppedDividers(model.messages, model.sessionId, !model.newer);
  const result: Row[] = [];
  const groups = new Map<string, Row>();
  for (const m of model.messages) {
    if (m.session_id !== model.sessionId || m.thread_id != null) continue;
    if (dropped?.has(m.id)) continue;
    // plan-subagent-flow-1：子代理线程在 turn_id 缺失（如工作流节点）时归入同一线程行，
    // 防止 tool_call 与 tool_result 被拆到不同行导致无法配对。
    const key = m.turn_id != null ? "t:" + m.turn_id : model.childThreadReader ? "t:thread" : "m:" + m.id;
    let row = groups.get(key);
    if (!row) {
      row = { key, turn: m.turn_id != null ? turns.get(m.turn_id) : undefined, items: [] };
      groups.set(key, row);
      result.push(row);
    }
    row.items.push(m);
  }
  for (let i = 0; i < result.length; i++) {
    const row = result[i], candidate = old.get(row.key);
    if (candidate && candidate.turn === row.turn && candidate.items.length === row.items.length &&
        row.items.every((m, at) => m === candidate.items[at])) result[i] = candidate;
  }
  return result;
}

const stopped = new Set(["completed", "cancelled", "failed", "interrupted"]);
export function original(row: Row | undefined, model: NativeTranscriptModel): NativeReplayPayload | undefined {
  const turn = row?.turn;
  if (!row || !turn || turn.session_id !== model.sessionId || turn.inherited || !stopped.has(turn.status)) return;
  const input = regenerateInput(row.items, turn.session_id, turn.id, turn.user_message_id ?? null);
  if (!input) return;
  return { sessionId: input.session, turnId: input.turn, messageId: input.message, text: input.text,
    attachments: input.attachments, refs: input.references?.refs as Record<string, unknown>[] | undefined };
}

/** 错误卡的身份在失败帧到达时封存；不能因随后翻页或新增问题改选其他提问。 */
export function retrySource(row: Row | undefined, model: NativeTranscriptModel) {
  const owner=model.errorOwner;
  if (!owner || !row || owner.turn!==model.errorTurnId || owner.turn!==row.turn?.id ||
      row.turn.status!=="failed" || !resolveFailedReply(row.items,model.sessionId,owner)) return;
  const candidate=original(row,model);
  return candidate?.messageId===owner.message ? candidate : undefined;
}

export async function replay(model: NativeTranscriptModel, candidate: NativeReplayPayload, failure: boolean) {
  if (model.sessionId !== candidate.sessionId || model.running || model.disabled || model.loading) return;
  if (model.singleUseFiles && candidate.attachments?.length) return;
  const turn = model.turns.find(t => t.id === candidate.turnId && t.session_id === candidate.sessionId);
  if (!turn || (failure && (turn.status !== "failed" || model.errorTurnId !== turn.id))) return;
  const fresh = original({
    key: "t:" + turn.id, turn,
    items: model.messages.filter(m => m.turn_id === turn.id && m.thread_id == null && m.session_id === turn.session_id),
  }, model);
  if (failure && model.errorOwner?.message !== candidate.messageId) return;
  if (!fresh || fresh.messageId !== candidate.messageId || fresh.text !== candidate.text ||
      JSON.stringify(fresh.attachments) !== JSON.stringify(candidate.attachments) ||
      JSON.stringify(fresh.refs) !== JSON.stringify(candidate.refs)) return;
  return model.onAction(failure ? "retry" : "regenerate", fresh);
}
