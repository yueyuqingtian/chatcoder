import type { LiveFeed } from "./live";

type Row = { kind: string; msg?: { id: number } };
type FinalEntry = { kind: "turn"; items: readonly Row[] } | { kind: "standalone" };

/** 仅读末轮，历史前插、工具心跳及思考不算新答复。 */
export function latestReplyId(entry: FinalEntry | undefined) {
  if (entry?.kind !== "turn") return;
  for (let i = entry.items.length - 1; i >= 0; i--) {
    const row = entry.items[i];
    if (row.kind === "text" && row.msg) return row.msg.id;
  }
}

/** 看历史时只订阅到下一条可见正文变化；不向按钮传递原文，不订阅整棵时间线。 */
export function firstNewReply(feed: LiveFeed, mark: () => void) {
  let previous = feed.read().text;
  let listening = true;
  const unsubscribe = feed.subscribe(() => {
    if (!listening) return;
    const next = feed.read().text;
    if (previous === next) return;
    previous = next;
    if (!next.trim()) return;
    close();
    mark();
  });
  function close() {
    if (!listening) return;
    listening = false;
    previous = "";
    unsubscribe();
  }
  return close;
}
