/** 阅读索引不是原文替代。只传轮次标题、正文大意、工具数和当前流；不传工具参数、思考或附件内容。 */
export interface RoundSummary {
  id: string;
  turn: number | null;
  question: string;
  /** 仅系统占位标题带标记，不能按字符串翻译真实对话。 */
  heading?: "own" | "record" | "reverted";
  preview: string;
  tools: number;
  state: "busy" | "error" | "complete" | "reverted";
}
export interface ReaderSnapshot {
  rows: readonly RoundSummary[];
  live: { text: string; tool: string; pending?: number } | null;
}
export interface ReaderSource {
  read(): ReaderSnapshot;
  subscribe(refresh: () => void): () => void;
}

export function windowRange(length: number, rowHeight: number, top: number, visible: number, overscan = 3) {
  const start = Math.min(length, Math.max(0, Math.floor(top / rowHeight) - overscan));
  const end = Math.min(length, Math.ceil((Math.max(0, top) + visible) / rowHeight) + overscan);
  return { start, end: Math.max(start, end), total: length * rowHeight };
}

export function restoreTop(before: readonly RoundSummary[], after: readonly RoundSummary[],
  oldTop: number, oldSize: number, size: number) {
  const row = Math.floor(oldTop / oldSize);
  const anchor = before[row];
  if (!anchor) return Math.max(0, oldTop);
  const next = after[row]?.id === anchor.id ? row : after.findIndex(e => e.id === anchor.id);
  return Math.max(0, next === -1 ? oldTop : next * size + Math.min(size - 1, oldTop - row * oldSize));
}
