/** 设置、兼容页和首次启动提示共享的日志分组和进度语义。只做纯计算，不处理网络或安装。 */
export type ReleaseTone = "add" | "opt" | "fix" | "warn";
export interface ReleaseGroup { title: string; tone: ReleaseTone; items: string[] }

/** 把 CHANGELOG 版本块按「### 分组 + - 条目」解析为结构化分组；
 *  不符合该结构（无分组或含其他段落）时返回 null，回落 Markdown 原样渲染。 */
export function parseReleaseGroups(notes?: string): ReleaseGroup[] | null {
  if (!notes) return null;
  const groups: ReleaseGroup[] = [];
  for (const raw of notes.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const h = /^#{2,4}\s+(.+)$/.exec(line);
    if (h) {
      const title = h[1].trim();
      const tone: ReleaseTone = /新增|feat|add/i.test(title) ? "add" : /修复|fix/i.test(title) ? "fix" : /重要|break/i.test(title) ? "warn" : "opt";
      groups.push({ title, tone, items: [] });
      continue;
    }
    const li = /^[-*]\s+(.+)$/.exec(line);
    if (li && groups.length > 0) { groups[groups.length - 1].items.push(li[1]); continue; }
    return null;
  }
  const valid = groups.filter((g) => g.items.length > 0);
  return valid.length > 0 ? valid : null;
}

/** 条目数（只数 "- 条目"，分组标题不计） */
export function countReleaseItems(notes?: string): number {
  return (notes || "").split("\n").filter((l) => /^\s*[-*]\s+/.test(l)).length;
}

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return "";
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 剩余时间：不足 1 分钟写秒，不足 1 小时写分秒，其余写时分（只在有速度时给） */
function fmtEta(seconds: number): string {
  const s = Math.max(1, Math.round(seconds));
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${String(s % 60).padStart(2, "0")} 秒`;
  return `${Math.floor(s / 3600)} 小时 ${Math.floor((s % 3600) / 60)} 分`;
}

export function describeDownload({ percent, transferred, total, bytesPerSecond, phase, source }: {
  percent: number; transferred?: number; total?: number; bytesPerSecond?: number;
  phase?: "connecting" | "downloading" | "waiting" | "retrying" | "verifying"; source?: string;
}) {
  const p = Math.max(0, Math.min(100, Math.round(percent || 0)));
  const connecting = phase === "connecting";
  const stalled = phase === "waiting" || phase === "retrying";
  const size = total ? `${fmtBytes(transferred) || "0 KB"} / ${fmtBytes(total)}` : "";
  const flowing = !stalled && !connecting && phase !== "verifying";
  const speed = flowing && bytesPerSecond ? `${fmtBytes(bytesPerSecond)}/s` : "";
  const eta = flowing && bytesPerSecond && total && transferred != null && total > transferred
    ? `剩余 ${fmtEta((total - transferred) / bytesPerSecond)}` : "";
  const sub = connecting ? "" : [size, speed, eta, flowing ? source : ""].filter(Boolean).join(" · ");
  return { p, connecting, stalled, sub };
}
