/** 上下文压缩检查点消息的纯投影逻辑：识别检查点、剥离摘要标签、格式化原文条目。 */
import type { MessageOut } from "@chatcoder/shared";

const OPEN_TAG = "<compacted-summary>";
const CLOSE_TAG = "</compacted-summary>";

export interface CompactMeta {
  compactionId: string;
  index: number;
  shadowedCount: number;
  firstId: number | null;
  lastId: number | null;
  shadowedTokens: number;
  savedTokens: number;
  sessionMemoryCount: number;
  restored: boolean;
  trigger: string;
  summaryText: string;
}

export function isCheckpointSummary(msg: Pick<MessageOut, "msg_type" | "content">): boolean {
  if (msg.msg_type !== "summary") return false;
  if (msg.content?.checkpoint === true) return true;
  return typeof msg.content?.compaction_id === "string" && msg.content.compaction_id.length > 0;
}

/** 写回执或邻近的摘要不能代替目标消息本身。 */
export function isTargetCheckpoint(msg:MessageOut,sid:number,mid:number,cid:string):boolean{
  return !!msg&&msg.session_id===sid&&msg.thread_id==null&&msg.id===mid&&
    isCheckpointSummary(msg)&&msg.content?.compaction_id===cid;
}

export function extractCheckpointText(raw: string): string {
  if (raw.includes(OPEN_TAG)) {
    const inner = raw.split(OPEN_TAG)[1];
    if (inner != null) {
      return (inner.split(CLOSE_TAG)[0] ?? inner).trim();
    }
  }
  return raw.trim();
}

export function readCompactMeta(msg: Pick<MessageOut, "content">): CompactMeta {
  const c = (msg.content ?? {}) as Record<string, unknown>;
  const rawIds = Array.isArray(c.shadowed_ids) ? c.shadowed_ids : [];
  const shadowedIds = rawIds.filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  const index = typeof c.index === "number" && Number.isFinite(c.index) ? c.index : 0;
  return {
    compactionId: typeof c.compaction_id === "string" ? c.compaction_id : "",
    index,
    shadowedCount: shadowedIds.length,
    firstId: shadowedIds[0] ?? null,
    lastId: shadowedIds.at(-1) ?? null,
    shadowedTokens: typeof c.shadowed_tokens === "number" && Number.isFinite(c.shadowed_tokens) ? c.shadowed_tokens : 0,
    savedTokens: typeof c.saved_tokens === "number" && Number.isFinite(c.saved_tokens) ? c.saved_tokens : 0,
    sessionMemoryCount: typeof c.session_memory_count === "number" && Number.isFinite(c.session_memory_count) ? c.session_memory_count : 0,
    restored: c.restored === true,
    trigger: typeof c.trigger === "string" && c.trigger ? c.trigger : "pressure",
    summaryText: extractCheckpointText(typeof c.text === "string" ? c.text : ""),
  };
}

export function compactTriggerText(trigger: string, restored: boolean, en: boolean): string {
  if (restored) return en ? "Restored" : "已还原";
  if (trigger === "manual") return en ? "Manual" : "手动压缩";
  if (trigger === "context-overflow") return en ? "Overflow recovery" : "溢出恢复";
  return en ? "Context pressure" : "压力触发";
}

export function formatRestoredCompactLine(msg: MessageOut, en: boolean): { role: string; text: string } {
  const c = (msg.content ?? {}) as Record<string, unknown>;
  if (msg.msg_type === "tool_call") {
    const tool = typeof c.tool === "string" && c.tool ? c.tool : "unknown";
    let args = "{}";
    try { args = JSON.stringify(c.args ?? {}); } catch { args = "{}"; }
    return { role: en ? "Tool call" : "工具调用", text: `${tool}(${args})` };
  }
  if (msg.msg_type === "tool_result") {
    return {
      role: en ? "Tool result" : "工具结果",
      text: String(c.output ?? c.error ?? (en ? "(No output)" : "(无输出)")),
    };
  }
  if (msg.msg_type === "thinking") {
    return { role: en ? "Thinking" : "思考", text: String(c.text ?? "") };
  }
  const role = msg.sender_type === "user"
    ? (en ? "User" : "用户")
    : msg.sender_type === "system"
      ? (en ? "System" : "系统")
      : String(c.agent_name ?? "AI");
  return {
    role,
    text: String(c.text ?? c.note ?? (en ? "(Non-text)" : "(非文本)")),
  };
}
