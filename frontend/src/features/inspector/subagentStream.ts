import type { MessageOut } from "@chatcoder/shared";
import type { FlowChannel, FlowOrder } from "../../native-stream/types";

const validHistoryId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

const WORKFLOW_KEYS = [
  "workflow_run_id",
  "workflow_flow_id",
  "workflow_node_id",
  "workflow_node_seq",
  "workflow_attempt_id",
  "workflow_attempt_no",
] as const;

const SAFE_TOOL_ARG_KEYS = [
  "path",
  "file_path",
  "filepath",
  "directory",
  "target_directory",
  "query",
  "pattern",
  "command",
  "cmd",
  "url",
] as const;

/** plan-1223-subagent-pop-1：白名单提取工具参数预览，避免实时回执丢失文件路径出现裸「读取 >」。 */
export function pickSafeToolArgs(raw: unknown): Record<string, unknown> | undefined {
  let source = raw;
  if (typeof source === "string") {
    const trimmed = source.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      source = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return undefined;
  const obj = source as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const k of SAFE_TOOL_ARG_KEYS) {
    const val = obj[k];
    if (typeof val === "string" && val) safe[k] = val.slice(0, 4096);
  }
  return Object.keys(safe).length ? safe : undefined;
}

export type ThreadFlowRun = { channel: FlowChannel; end: number };

const MAX_LIVE_LEN = 64000;
const KEEP_LIVE_LEN = 63000;

/**
 * plan-subagent-flow-1：已落库的思考或正文消息并入线程列表后，从实时缓冲头部剥离对应前缀，
 * 避免切换瞬间整段消失闪烁，也不让同一段文本在流式尾与持久消息里重复出现。
 */
export function consumeLivePrefix(buffer: string, persistedText: string): string {
  if (!buffer) return "";
  const saved = persistedText.trim();
  if (!saved) return buffer;
  const trimmed = buffer.trimStart();
  if (!trimmed) return "";
  if (trimmed === saved) return "";
  if (trimmed.startsWith(saved)) return trimmed.slice(saved.length).trimStart();
  const body = trimmed.startsWith("…") ? trimmed.slice(1) : trimmed;
  if (body && (saved.includes(body) || trimmed.endsWith(saved))) return "";
  return "";
}

/** plan-subagent-flow-1：记录子代理实时思考与正文的真实到达分段，供 NativeLiveTail 按序展示。 */
export function appendFlowRun(
  runs: readonly ThreadFlowRun[],
  channel: FlowChannel,
  end: number,
): ThreadFlowRun[] {
  if (end <= 0) return [...runs];
  const next = runs.map((r) => ({ ...r }));
  const tail = next.at(-1);
  if (tail && tail.channel === channel) {
    tail.end = end;
  } else {
    next.push({ channel, end });
  }
  return next;
}

export function buildThreadFlowOrder(
  session: number,
  turn: number,
  thinking: string,
  live: string,
  runs: readonly ThreadFlowRun[],
): FlowOrder | null {
  if (!thinking.length || !live.length || !runs.length) return null;
  let lastThinking = 0;
  let lastLive = 0;
  for (const run of runs) {
    if (run.channel === "thinking") lastThinking = run.end;
    else lastLive = run.end;
  }
  if (lastThinking !== thinking.length || lastLive !== live.length) return null;
  return { session, turn, live: live.length, thinking: thinking.length, runs };
}

/** plan-subagent-flow-1：子代理实时思考/正文流式缓冲，统一处理 64K 截断、前缀剥离与顺序记录。 */
export function createThreadLiveBuffer() {
  let thinking = "";
  let live = "";
  let runs: ThreadFlowRun[] = [];
  const rebuild = () => {
    runs = [];
    if (thinking.length) runs.push({ channel: "thinking", end: thinking.length });
    if (live.length) runs.push({ channel: "live", end: live.length });
  };
  const clip = (value: string) =>
    value.length > MAX_LIVE_LEN ? `…${value.slice(-KEEP_LIVE_LEN)}` : value;
  return {
    appendThinking(delta: string) {
      thinking += delta;
      if (thinking.length > MAX_LIVE_LEN) {
        thinking = clip(thinking);
        rebuild();
      } else {
        runs = appendFlowRun(runs, "thinking", thinking.length);
      }
    },
    syncThinking(full: string) {
      if (full.length <= thinking.length) return false;
      thinking = clip(full);
      rebuild();
      return true;
    },
    appendLive(delta: string) {
      live += delta;
      if (live.length > MAX_LIVE_LEN) {
        live = clip(live);
        rebuild();
      } else {
        runs = appendFlowRun(runs, "live", live.length);
      }
    },
    syncLive(full: string) {
      if (full.length <= live.length) return false;
      live = clip(full);
      rebuild();
      return true;
    },
    consumeThinking(saved?: string) {
      thinking = saved == null ? "" : consumeLivePrefix(thinking, saved);
      rebuild();
    },
    consumeLive(saved?: string) {
      live = saved == null ? "" : consumeLivePrefix(live, saved);
      rebuild();
    },
    clear() {
      thinking = "";
      live = "";
      runs = [];
    },
    snapshot(session: number, turn: number) {
      return {
        thinking,
        live,
        flowOrder: buildThreadFlowOrder(session, turn, thinking, live, runs),
      };
    },
  };
}

/** 仅允许已打开、名单已核实的子代理展示提交后推送的 tool_call 请求，并白名单裁剪入参预览。 */
export function extractThreadToolRequest(
  row: Record<string, unknown>,
  sid: number,
  agentId: number,
  ownerTurnId: number,
): { raw: MessageOut; tool: string; callKey: string } | null {
  if (
    row.replay ||
    row.is_subagent !== true ||
    row.agent_id !== agentId ||
    row.thread_id !== agentId ||
    row.session_id !== sid
  ) {
    return null;
  }
  const msg = (row.msg && typeof row.msg === "object" ? row.msg : row) as Partial<MessageOut>;
  const c = msg.content;
  if (
    (ownerTurnId && (row.turn_id !== ownerTurnId || msg.turn_id !== ownerTurnId)) ||
    msg.session_id !== sid ||
    msg.thread_id !== agentId ||
    msg.sender_type !== "agent" ||
    msg.sender_id !== agentId ||
    msg.msg_type !== "tool_call" ||
    typeof msg.id !== "number" ||
    !validHistoryId(msg.id) ||
    !c ||
    typeof c !== "object" ||
    c.agent_id !== agentId ||
    c.state !== "requested" ||
    typeof c.tool !== "string" ||
    !c.tool ||
    typeof c.call_key !== "string" ||
    !c.call_key ||
    c.call_key.length > 512
  ) {
    return null;
  }
  const safeArgs = pickSafeToolArgs(c.args ?? c.arguments)
    ?? (typeof c.path === "string" && c.path ? { path: c.path.slice(0, 4096) } : undefined);
  const content: Record<string, unknown> = {
    tool: c.tool,
    call_key: c.call_key,
    agent_id: agentId,
    state: "requested",
    ...(safeArgs ? { args: safeArgs } : {}),
  };
  for (const k of WORKFLOW_KEYS) {
    if (typeof c[k] === "number") content[k] = c[k];
  }
  const raw: MessageOut = {
    id: msg.id,
    session_id: sid,
    turn_id: ownerTurnId || (validHistoryId(msg.turn_id) ? msg.turn_id : null),
    thread_id: agentId,
    sender_type: "agent",
    sender_id: agentId,
    msg_type: "tool_call",
    content,
    created_at: typeof msg.created_at === "string" ? msg.created_at : null,
  };
  return { raw, tool: c.tool, callKey: c.call_key };
}

/** plan-tr23-1 结果只有在当前线程内唯一对应到一个已确认的调用时才接手预览。 */
export function threadToolResult(
  row: Record<string, unknown>, sid: number, agentId: number, turn: number,
  items: readonly MessageOut[], identity: (m: MessageOut) => string | undefined,
): MessageOut | undefined {
  const msg = row.msg as Partial<MessageOut> | undefined;
  const c = msg?.content;
  if (row.replay || row.is_subagent !== true || row.session_id !== sid ||
      row.thread_id !== agentId || row.agent_id !== agentId ||
      !msg || msg.session_id !== sid || msg.thread_id !== agentId || msg.sender_id !== agentId ||
      msg.sender_type !== "agent" || msg.msg_type !== "tool_result" || !validHistoryId(msg.id) ||
      (msg.turn_id ?? null) !== (row.turn_id ?? null) || (turn && msg.turn_id !== turn) ||
      !c || c.agent_id !== agentId || typeof c.tool !== "string" || !c.tool ||
      typeof c.call_key !== "string" || !c.call_key || c.call_key.length > 512 ||
      !(c.ok === true && c.state === "succeeded" || c.ok === false && ["denied","failed"].includes(String(c.state)))) return;
  const calls = items.filter(m => m.msg_type === "tool_call" && m.content.call_key === c.call_key &&
    m.content.tool === c.tool && m.turn_id === msg.turn_id && m.id < msg.id! && identity(m));
  if (calls.length !== 1 || items.some(m => m.id === msg.id ||
      m.msg_type === "tool_result" && m.turn_id === msg.turn_id && m.content.call_key === c.call_key)) return;
  const safeArgs = pickSafeToolArgs(c.args ?? c.arguments)
    ?? (typeof c.path === "string" && c.path ? { path: c.path.slice(0, 4096) } : undefined)
    ?? pickSafeToolArgs(calls[0].content.args ?? calls[0].content.arguments);
  const content: Record<string,unknown> = {
    tool:c.tool, call_key:c.call_key, agent_id:agentId, state:c.state, ok:c.ok,
    ...(safeArgs ? { args: safeArgs } : {}),
  };
  for (const key of WORKFLOW_KEYS) {
    if (c[key] !== calls[0].content[key]) return;
    if (typeof c[key] === "number") content[key] = c[key];
  }
  const field = c.ok ? "output" : "error";
  if (typeof c[field] === "string") content[field] = c[field].slice(0, 8192);
  return {id:msg.id, session_id:sid, thread_id:agentId, turn_id:msg.turn_id ?? null,
    sender_type:"agent", sender_id:agentId, msg_type:"tool_result", content,
    created_at:typeof msg.created_at === "string" ? msg.created_at : null};
}

/**
 * plan-subagent-flow-1：严格校验并归一化来自本子代理线程的实时文本/思考/任务/错误消息，
 * 让运行中产生的中间说明与最终文字汇报无需等待 250ms 轮询即可无缝衔接进入消息流。
 */
export function extractThreadLiveMessage(
  row: Record<string, unknown>,
  sid: number,
  agentId: number,
): MessageOut | null {
  if (
    row.replay ||
    row.is_subagent !== true ||
    row.session_id !== sid ||
    row.agent_id !== agentId ||
    row.thread_id !== agentId
  ) {
    return null;
  }
  const msg = (row.msg && typeof row.msg === "object" ? row.msg : row) as Partial<MessageOut>;
  if (
    msg.session_id !== sid ||
    msg.thread_id !== agentId ||
    typeof msg.id !== "number" ||
    !validHistoryId(msg.id)
  ) {
    return null;
  }
  const turnId =
    typeof msg.turn_id === "number" && validHistoryId(msg.turn_id) ? msg.turn_id : null;
  const createdAt = typeof msg.created_at === "string" ? msg.created_at : null;
  const rawContent = msg.content;
  if (!rawContent || typeof rawContent !== "object") return null;
  const text = typeof rawContent.text === "string" ? rawContent.text : "";

  if (msg.sender_type === "user" && msg.msg_type === "text") {
    if (!text.trim()) return null;
    return {
      id: msg.id,
      session_id: sid,
      turn_id: turnId,
      thread_id: agentId,
      sender_type: "user",
      sender_id: null,
      msg_type: "text",
      content: { text },
      created_at: createdAt,
    };
  }

  if (
    msg.sender_type === "agent" &&
    msg.sender_id === agentId &&
    (msg.msg_type === "thinking" || msg.msg_type === "text" || msg.msg_type === "error")
  ) {
    if (rawContent.agent_id != null && rawContent.agent_id !== agentId) return null;
    if (!text.trim()) return null;
    const content: Record<string, unknown> = { text, agent_id: agentId };
    if (typeof rawContent.agent_name === "string" && rawContent.agent_name) {
      content.agent_name = rawContent.agent_name;
    }
    if (rawContent.thinking === true) content.thinking = true;
    for (const key of WORKFLOW_KEYS) {
      if (typeof rawContent[key] === "number") content[key] = rawContent[key];
    }
    return {
      id: msg.id,
      session_id: sid,
      turn_id: turnId,
      thread_id: agentId,
      sender_type: "agent",
      sender_id: agentId,
      msg_type: msg.msg_type,
      content,
      created_at: createdAt,
    };
  }

  return null;
}
