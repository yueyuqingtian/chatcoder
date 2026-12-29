/** plan-20261216：仅离线 performance.html 导入；复放真实事件分发，不能把预期答案直接写入计量。 */
import type { MessageOut, TurnOut } from "../api/client";
import { useChatStore } from "../store/chat";
import { _clearPendingDeltas, _clearStreamDoneFor } from "../store/chat.stream";
import { _clearHeartbeat } from "../store/chat.lifecycle";

export type RehearsalEvent = {
  seq: number; at_ms: number; event: "token.delta" | "tool.result";
  payload: Record<string, unknown>;
};
export interface Rehearsal {
  version: "chatcoder-replay-v1";
  sessionId: number;
  turns: TurnOut[]; messages: MessageOut[]; events: RehearsalEvent[]; finalMessages: MessageOut[];
  durationMs: number; digest: string; eventDigest: string; finalDigest: string;
}
function canonical(row: unknown): string {
  if (Array.isArray(row)) return "[" + row.map(canonical).join(",") + "]";
  if (!row || typeof row !== "object") return JSON.stringify(row);
  return "{" + Object.keys(row).sort().map(key => JSON.stringify(key) + ":" +
    canonical((row as Record<string, unknown>)[key])).join(",") + "}";
}
async function hash(value: unknown) {
  if (!crypto.subtle) throw new Error("本地回放需要可信上下文（file:、localhost 或 HTTPS）");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, "0")).join("");
}
const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const wait = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

function visibleAnchor(el: HTMLElement) {
  const top = el.getBoundingClientRect().top;
  const items = Array.from(el.querySelectorAll<HTMLElement>(".message-flow-virtual-item[data-index]"));
  const row = items.find(node => node.getBoundingClientRect().bottom > top);
  return row ? { index: row.dataset.index, offset: row.getBoundingClientRect().top - top } : null;
}

export function makeReplay(initialize: (data: Rehearsal) => void) {
  let source: Rehearsal | undefined;
  let history: MessageOut[] = [], seen: RehearsalEvent[] = [];
  let ordered = true, tokens = 0, tools = 0;
  const read = useChatStore.getState;
  function seed(data: Rehearsal) {
    if (data.version !== "chatcoder-replay-v1" || data.sessionId !== 910001 || data.messages.length !== 2000
      || data.turns.length !== 200 || data.events.length !== 714 || data.finalMessages.length !== 2
      || data.messages.some(m => m.session_id !== 910001)) throw new Error("预期 chatcoder-replay-v1 隔离夹具");
    _clearHeartbeat(); _clearPendingDeltas(); _clearStreamDoneFor(1);
    source = structuredClone(data);
    seen = []; ordered = true; tokens = 0; tools = 0;
    initialize(source);
    useChatStore.setState({
      currentSessionId: source.sessionId, messages: source.messages, turns: source.turns,
      isRunning: true, runningTurnId: 201, streamingBuffers: {}, thinkingBuffers: {}, runningToolResults: {},
    });
    history = structuredClone(read().messages);
    return history.length;
  }

  function event(ev: RehearsalEvent) {
    if (!source || ev.payload.session_id !== source.sessionId || ev.payload.agent_id !== 1 ||
      !["token.delta", "tool.result"].includes(ev.event)) throw new Error("不是当前夹具事件");
    if (ev.seq !== seen.length + 1) ordered = false;
    seen.push(ev);
    if (ev.event === "token.delta") tokens++; else tools++;
    read().handleWs(ev.event, ev.payload);
  }

  async function finish() {
    if (!source) throw new Error("请先装载合成记录");
    const data = source;
    // 允许真正的 rAF 刷新完成，再核对真实状态中的文本与工具预览，不能读取预期文本代填。
    const until = performance.now() + 1800;
    while (performance.now() < until && (read().streamingBuffers[1]?.length ?? 0) < tokens * 2) await tick();
    const text = read().streamingBuffers[1] ?? "";
    const preview = read().runningToolResults["call-200-0"]?.output_preview ?? "";
    const [tool, answer] = data.finalMessages;
    const rows = [
      { ...tool, content: { tool: "fs_read", call_key: "call-200-0", output: preview, ok: true } },
      { ...answer, content: { text } },
    ];
    for (const row of rows) read().handleWs("message.created", { msg: row });
    for (const row of rows) read().handleWs("message.created", { msg: row }, true);
    useChatStore.setState({ isRunning: false, runningTurnId: null });
    _clearHeartbeat();
    const actual = read().messages;
    const [digest, eventDigest, finalDigest] = await Promise.all([hash(history), hash(seen), hash(actual)]);
    const matches = data.digest === digest && data.eventDigest === eventDigest && data.finalDigest === finalDigest;
    const counts = { tokens, tools, history: history.length, final: actual.length };
    const result = { ordered, counts, digest, eventDigest, finalDigest, matches, textLength: text.length, preview };
    source = undefined;
    return result;
  }

  async function replay(data: Rehearsal, mode: "scroll" | "anchor" | "follow" = "anchor") {
    seed(data);
    await wait(900);
    const viewport = document.querySelector<HTMLElement>(".perf-main .message-flow");
    if (!viewport) throw new Error("未挂载主消息流");
    if (mode === "follow") {
      // 同一窗口可能刚做过人工离底测试；通过真实按钮恢复跟随，不能只把滚动条拖到末尾。
      document.querySelector<HTMLButtonElement>(".perf-main .flow-scroll-bottom-btn")?.click();
    } else {
      viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -450, bubbles: true }));
      viewport.scrollTop -= 3500;
    }
    await wait(600);
    const before = visibleAnchor(viewport);
    const taskTimes: number[] = [], frames: number[] = [];
    const observer = new PerformanceObserver(list => taskTimes.push(...list.getEntries().map(e => e.duration)));
    if (PerformanceObserver.supportedEntryTypes.includes("longtask")) observer.observe({ type: "longtask" });
    let i = 0, last = performance.now();
    const start = last;
    while (i < data.events.length) {
      await tick();
      const now = performance.now(), elapsed = now - start;
      frames.push(now - last); last = now;
      while (i < data.events.length && data.events[i].at_ms <= elapsed) event(data.events[i++]);
      if (mode === "scroll") {
        const distance = Math.max(0, Math.min(elapsed, data.durationMs - elapsed)) * 12;
        viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 2500 - distance;
      }
    }
    const elapsed = last - start;
    await tick(); observer.disconnect();
    const actual = await finish();
    await wait(450);
    const after = visibleAnchor(viewport);
    const anchorDrift = before && after && before.index === after.index ? Math.abs(before.offset - after.offset) : null;
    const bottomGap = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    frames.sort((a, b) => a - b);
    return {
      ...actual, mode, elapsed, before, after, anchorDrift, bottomGap,
      fps: frames.length * 1000 / elapsed, p95: frames[Math.floor(frames.length * .95)], max: frames.at(-1),
      longTasks: taskTimes.length, longFrames: frames.filter(ms => ms > 50).length,
      mounted: viewport.querySelectorAll(".message-flow-virtual-item").length,
      overflow: viewport.scrollWidth - viewport.clientWidth,
    };
  }

  return { seed, event, finish, replay };
}
