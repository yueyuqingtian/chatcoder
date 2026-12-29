/** 阅读插件和原会话的适配口。使用已有时间线规则，缓存命中的历史不因增量文本而重建。 */
import { useMemo, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import type { ReaderSource, RoundSummary } from "../../../frontend/src/core/transcript";
import { TranscriptReader } from "../../../frontend/src/plugins/reader";
import { PluginSlot } from "./registry";
import { NaiveHost } from "../components/ui/NaiveHost";
import { mergeHistoryIntoChat, useChatStore } from "../store/chat";
import { useUiStore } from "../store/ui";
import { olderMessages, useMessageHistory } from "../store/messageHistory";
import {
  createVisibleTimelineBuilder, createRoundMerger, firstIdOf, getTurnById, msgText,
  turnPreview, type TimelineEntry,
} from "../components/chat/timeline";

const modes = installGroup("workbench.readers", { summary: TranscriptReader });
if (import.meta.hot) import.meta.hot.dispose(modes.dispose);
type State = ReturnType<typeof useChatStore.getState>;

function extractPreview(text: string) {
  return text.slice(0, 600).replace(/(^|\n)#{1,6}\s+/g, " ").replace(/\s+/g, " ").trim();
}
function rowFor(entry: TimelineEntry, turns: State["turns"]): RoundSummary {
  if (entry.kind === "standalone") {
    return {
      id: "m:" + entry.msg.id, turn: entry.msg.turn_id, state: "complete", tools: 0,
      question: entry.msg.sender_type === "user" ? "我的消息" : "会话记录",
      heading: entry.msg.sender_type === "user" ? "own" : "record",
      preview: entry.msg.msg_type === "text" ? extractPreview(msgText(entry.msg.content)) : "",
    };
  }
  const first = entry.items[0];
  const id = "t:" + (entry.turnId ?? "message:" + (first ? firstIdOf(first) : "empty"));
  const lastTurn = entry.turnIds?.at(-1) ?? entry.turnId;
  const status = getTurnById(turns, lastTurn)?.status;
  if (status === "rolled_back" || getTurnById(turns, entry.turnId)?.status === "rolled_back") {
    return { id, turn: entry.turnId, tools: 0, question: "已回滚", heading: "reverted", preview: "", state: "reverted" };
  }
  let tools = 0, preview = "", failed = false;
  for (const item of entry.items) {
    if (item.kind === "text") preview = extractPreview(msgText(item.msg.content)) || preview;
    if (item.kind === "error") failed = true;
    if (item.kind === "tools")
      for (const node of item.nodes) tools += node.kind === "leaf" ? 1 : node.leaves.length;
  }
  const state = failed || status === "failed" ? "error" : status === "running" ? "busy" : "complete";
  return { id, turn: entry.turnId, tools, question: turnPreview(entry), preview, state };
}

function createSource(sid: number): ReaderSource {
  const build = createVisibleTimelineBuilder(), merge = createRoundMerger();
  let previous: Pick<State, "messages" | "turns" | "runningToolResults"> | undefined;
  let cache = new WeakMap<TimelineEntry, RoundSummary>();
  let rows: RoundSummary[] = [];
  let tool = "";
  return {
    read() {
      const state = useChatStore.getState();
      if (state.currentSessionId !== sid) return { rows: [], live: null };
      const { messages, turns, runningToolResults: tools, isRunning, streamingBuffers } = state;
      if (previous?.messages !== messages || previous.turns !== turns) {
        if (previous?.turns !== turns) cache = new WeakMap();
        rows = merge(build(messages)).map(entry => {
          let item = cache.get(entry);
          if (!item) { item = rowFor(entry, turns); cache.set(entry, item); }
          return item;
        });
      }
      if (previous?.runningToolResults !== tools) {
        tool = "";
        for (const [key, value] of Object.entries(tools))
          if (previous?.runningToolResults[key] !== value) tool = value.output_preview?.slice(-130) ?? "";
      }
      previous = { messages, turns, runningToolResults: tools };
      // 摘要只保留流的末段。正文仍由原 store 完整维护，点击后返回原文。
      let text = "";
      if (isRunning) for (const bucket of Object.values(streamingBuffers))
        text = (text + bucket.slice(-320)).slice(-320);
      // 主轮已收尾时，索引也要继续呈现后台子代理进度；不复用上轮正文、工具输出或强制跳回原文。
      const pending = state.pendingSubagents;
      return { rows, live: isRunning ? { text, tool } :
        pending > 0 ? { text:"", tool:"", pending } : null };
    },
    subscribe(refresh) {
      return useChatStore.subscribe((now, prev) => {
        if (now.currentSessionId !== prev.currentSessionId || now.messages !== prev.messages ||
          now.turns !== prev.turns || now.streamingBuffers !== prev.streamingBuffers ||
          now.runningToolResults !== prev.runningToolResults || now.isRunning !== prev.isRunning ||
          now.pendingSubagents !== prev.pendingSubagents) refresh();
      });
    },
  };
}

export function ReaderPort({ sid, close }: { sid: number; close(): void }) {
  const source = useMemo(() => createSource(sid), [sid]);
  const history = useMessageHistory(sid);
  const en = useUiStore(s => s.language === "en");
  useSyncExternalStore(modes.subscribe, modes.version);
  const Reader = modes.get("summary");
  if (!Reader) return <PluginSlot slot="message-flow" />;
  async function older() {
    if (!history.hasBefore || history.loading) return;
    try {
      const page = await olderMessages(sid);
      if (page.current() && useChatStore.getState().currentSessionId === sid)
        mergeHistoryIntoChat(sid, page.items, undefined, new Set(), page.commit);
    } catch { /* 原有窗口状态保留错误和重试入口。 */ }
  }
  function open(turn: number | null) {
    close();
    const state = useChatStore.getState();
    if (state.currentSessionId === sid && turn != null) state.requestScrollTo({ turnId: turn });
  }
  return <NaiveHost className="reader-host" node={h(Reader, {
    source, open, older, en, hasOlder: history.hasBefore, loading: history.loading, failed: !!history.error,
  })} />;
}
