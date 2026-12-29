import { useMemo } from "react";
import { type GitDiffOut, type GitFileEntry } from "../../api/client";
import { Button } from "../ui";
import { highlightLines } from "../chat/CodeView";

type SectionKey = "staged" | "unstaged" | "untracked";

type PanelView = "changes" | "history" | "branches" | "stash";

/** 联网同步操作的中文阶段名。顶栏进度行据此展示「正在拉取并合并 · 已等待 Ns」。 */
const SYNC_LABELS: Record<string, string> = {
  fetch: "正在抓取远端更新",
  pull: "正在拉取并合并",
  push: "正在推送",
};

/** 单个分区内的变更行（已暂存 / 工作区更改 / 未跟踪三段彼此独立，MM 文件在两段各自占一行）。 */
type SectionRow = {
  section: SectionKey;
  path: string;
  code: string;
  oldPath?: string | null;
};

type Pending =
  | { kind: "discard"; paths: string[]; untracked: string[]; label: string }
  | { kind: "delete-branch"; name: string }
  | { kind: "reset-soft" }
  | { kind: "stash-drop"; index: number; refName: string; message: string }
  | null;

const stateLetter = (code: string) => (code === "?" ? "U" : code);

const STATE_LABEL: Record<string, string> = {
  M: "已修改",
  A: "新增",
  D: "已删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "冲突",
  "?": "未跟踪",
};

function fmtDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 相对时间（近期）：刚刚 / N 分钟前 / N 小时前 / N 天前；超过 30 天回落到日期。 */
function relTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const min = Math.round((Date.now() - t) / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} 小时前`;
  const d = Math.round(h / 24);
  return d < 30 ? `${d} 天前` : fmtDate(iso);
}

/** 提交信息正文：首行之后的部分（首行即标题）。 */
function commitBodyOf(message: string): string {
  return message.split("\n").slice(1).join("\n").trim();
}

function splitPath(p: string): { dir: string; name: string } {
  const i = p.lastIndexOf("/");
  return i < 0 ? { dir: "", name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
}

function sortByName(entries: GitFileEntry[], section: SectionKey): SectionRow[] {
  return entries
    .filter((e) => !(section === "untracked" && e.path.endsWith("/")))
    .map((e): SectionRow => ({
      section,
      path: e.path,
      code: section === "untracked" ? "?" : e.code,
      oldPath: e.old_path,
    }))
    .sort((a, b) =>
      splitPath(a.path).name.localeCompare(splitPath(b.path).name, "zh") ||
      a.path.localeCompare(b.path),
    );
}

function createOpId(): string {
  return `git_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

const HUNK_HEAD_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

interface ParsedDiffBlock {
  headerLines: string[];
  /** 每个块对应一个 hunk（或纯 header） */
  hunks: Array<{
    startLine: number;
    header: string;
    lines: string[];
    patch: string | null;
  }>;
  /** 仅当确实是 unified diff 头（含 diff --git / --- / +++）时才允许拼装 hunk patch */
  patchable: boolean;
}

function parseUnifiedDiff(text: string, isNewFile: boolean, truncated: boolean): ParsedDiffBlock {
  if (isNewFile) {
    return { headerLines: [], hunks: [], patchable: false };
  }
  const raw = text.split("\n");
  // 若末尾是 split 出来的空尾行，保留精确行序列但避免把末尾空串当作额外代码行
  const lines = raw.length > 0 && raw[raw.length - 1] === "" ? raw.slice(0, -1) : raw;
  const firstHunkIdx = lines.findIndex((l) => HUNK_HEAD_RE.test(l));
  if (firstHunkIdx < 0) {
    return { headerLines: lines, hunks: [], patchable: false };
  }
  const headerLines = lines.slice(0, firstHunkIdx);
  const patchable = headerLines.some(
    (l) => l.startsWith("diff --git ") || l.startsWith("--- ") || l.startsWith("+++ "),
  );
  const hunks: ParsedDiffBlock["hunks"] = [];
  let i = firstHunkIdx;
  while (i < lines.length) {
    if (!HUNK_HEAD_RE.test(lines[i])) {
      i += 1;
      continue;
    }
    const start = i;
    let j = i + 1;
    while (j < lines.length && !HUNK_HEAD_RE.test(lines[j]) && !lines[j].startsWith("diff --git ")) {
      j += 1;
    }
    const body = lines.slice(start, j);
    const isLast = j >= lines.length;
    const canPatch = patchable && !(truncated && isLast);
    hunks.push({
      startLine: start,
      header: lines[start],
      lines: body,
      patch: canPatch ? [...headerLines, ...body].join("\n") + "\n" : null,
    });
    i = j;
  }
  return { headerLines, hunks, patchable };
}

/** 统一 diff 渲染：
 *  - 已跟踪文件差异：+ / - 行着色、hunk 头右侧提供「暂存块 / 取消暂存块」；
 *  - 未跟踪新文件（diff.new）：直接以代码视图整行高亮，不误剥首字符、也不解析假 @@ 头。 */
function DiffView({
  diff,
  path,
  hunkMode,
  hunkBusy,
  onHunkAction,
  wrap = false,
}: {
  diff: GitDiffOut;
  path: string;
  hunkMode?: "stage" | "unstage";
  hunkBusy?: boolean;
  onHunkAction?: (patch: string) => void;
  wrap?: boolean;
}) {
  const parsed = useMemo(
    () => parseUnifiedDiff(diff.text, diff.new, diff.truncated),
    [diff.text, diff.new, diff.truncated],
  );

  const rawLines = useMemo(() => {
    if (diff.binary || !diff.text) return [];
    const arr = diff.text.split("\n");
    return arr.length > 0 && arr[arr.length - 1] === "" ? arr.slice(0, -1) : arr;
  }, [diff.binary, diff.text]);

  const lineNumbers = useMemo(() => {
    let left = 0;
    let right = 0;
    let inHunk = false;
    return rawLines.map((line) => {
      const head = HUNK_HEAD_RE.exec(line);
      if (head) {
        left = Number(head[1]); right = Number(head[2]); inHunk = true;
        return null;
      }
      if (line.startsWith("diff --git ")) inHunk = false;
      if (!inHunk) return null;
      if (line.startsWith("+")) return [null, right++];
      if (line.startsWith("-")) return [left++, null];
      if (line.startsWith(" ")) return [left++, right++];
      return null;
    });
  }, [rawLines]);

  const htmlLines = useMemo(() => {
    if (diff.binary || !diff.text) return null;
    if (diff.new) {
      return highlightLines(path, rawLines);
    }
    const out: (string | null)[] = new Array(rawLines.length).fill(null);
    const kindOf = (index: number) => lineNumbers[index] ? rawLines[index][0] : null;
    let i = 0;
    while (i < rawLines.length) {
      const k = kindOf(i);
      if (!k) {
        i += 1;
        continue;
      }
      let j = i;
      while (j < rawLines.length && kindOf(j) === k) j += 1;
      const seg = rawLines.slice(i, j).map((l) => l.slice(1));
      const hl = highlightLines(path, seg);
      if (hl && hl.length === seg.length) {
        for (let x = 0; x < seg.length; x += 1) out[i + x] = hl[x];
      }
      i = j;
    }
    return out;
  }, [diff.binary, diff.text, diff.new, path, rawLines, lineNumbers]);

  const hunkAtLine = useMemo(() => {
    const map = new Map<number, ParsedDiffBlock["hunks"][number]>();
    for (const h of parsed.hunks) map.set(h.startLine, h);
    return map;
  }, [parsed.hunks]);

  if (diff.binary) return <div className="gp-diff-note">二进制文件，无法显示差异</div>;
  if (!diff.text) return <div className="gp-diff-note">没有可显示的差异</div>;

  if (diff.new) {
    return (
      <div className={`gp-diff${wrap ? " is-wrap" : ""}`} role="region" aria-label="新文件内容">
        {rawLines.map((line, i) => {
          const html = htmlLines?.[i] ?? null;
          return (
            <div key={i} className="gp-diff-line is-add">
              <span className="gp-diff-number" aria-hidden />
              <span className="gp-diff-number" aria-hidden>{i + 1}</span>
              <span className="gp-diff-sign" aria-hidden>+</span>
              {html ? (
                <code className="gp-diff-code hljs" dangerouslySetInnerHTML={{ __html: html || " " }} />
              ) : (
                <code className="gp-diff-code">{line || " "}</code>
              )}
            </div>
          );
        })}
        {diff.truncated && <div className="gp-diff-note">文件过大，已截断显示</div>}
      </div>
    );
  }

  return (
    <div className={`gp-diff${wrap ? " is-wrap" : ""}`} role="region" aria-label="差异">
      {rawLines.map((line, i) => {
        const numbers = lineNumbers[i];
        const isHunk = HUNK_HEAD_RE.test(line);
        if (isHunk) {
          const h = hunkAtLine.get(i);
          const patch = h?.patch ?? null;
          return (
            <div key={i} className="gp-diff-line is-hunk">
              <span className="gp-diff-hunk-text">{line}</span>
              {onHunkAction && hunkMode && patch && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="gp-hunk-btn"
                  disabled={hunkBusy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onHunkAction(patch);
                  }}
                >
                  {hunkMode === "unstage" ? "取消暂存块" : "暂存块"}
                </Button>
              )}
            </div>
          );
        }
        if (!numbers) {
          return <div key={i} className="gp-diff-line is-meta">{line || " "}</div>;
        }
        const cls = line.startsWith("+") ? "is-add" : line.startsWith("-") ? "is-del" : "";
        const html = htmlLines?.[i] ?? null;
        const sign = line.charAt(0);
        const code = line.slice(1);
        return (
          <div key={i} className={`gp-diff-line ${cls}`}>
            <span className="gp-diff-number" aria-label={numbers[0] == null ? undefined : `旧行号 ${numbers[0]}`}>{numbers[0]}</span>
            <span className="gp-diff-number" aria-label={numbers[1] == null ? undefined : `新行号 ${numbers[1]}`}>{numbers[1]}</span>
            <span className="gp-diff-sign" aria-hidden>{sign === " " ? "" : sign}</span>
            {html ? (
              <code className="gp-diff-code hljs" dangerouslySetInnerHTML={{ __html: html || " " }} />
            ) : (
              <code className="gp-diff-code">{code || " "}</code>
            )}
          </div>
        );
      })}
      {diff.truncated && <div className="gp-diff-note">差异过大，已截断显示（末块不支持单独暂存）</div>}
    </div>
  );
}

type GitPanelInput = {
  sessionId?: number | null; projectId?: number | null; visible?: boolean;
  workspaceRunning?: boolean; initialFile?: { path: string; staged: boolean } | null;
  onOpenFile?: (path: string) => void;
  onCompareFile?: (path: string, staged: boolean) => void;
};

export {
    DiffView, STATE_LABEL, SYNC_LABELS, commitBodyOf, createOpId, fmtDate, relTime, sortByName, splitPath,
    stateLetter,
  };
export type { GitPanelInput, PanelView, Pending, SectionKey, SectionRow };
