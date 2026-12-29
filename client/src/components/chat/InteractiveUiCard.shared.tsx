import { memo, useEffect, useMemo, useState } from "react";
import { IconBarChart, IconCheck, IconCopy, IconGitGraph, IconLayoutGrid, IconNoWrap, IconSparkles, IconWrapText } from "../icons";
import { Tooltip } from "../ui";
import { highlightCodeLines } from "../ui/LongCode";

export interface UiVariant {
  id: string;
  label: string;
  summary?: string;
  html: string;
  file_path?: string;
  height?: number;
}

export interface UiSelectionConfig {
  enabled: boolean;
  mode: "single" | "multiple";
  confirm_label: string;
  allow_note: boolean;
}

export interface UiPayload {
  title: string;
  kind: "comparison" | "chart" | "diagram" | "component" | "page";
  description: string;
  layout: "tabs" | "grid";
  selection: UiSelectionConfig;
  variants: UiVariant[];
}

interface PersistedSelection {
  checkedIds: string[];
  note: string;
  submitted?: { ids: string[]; labels: string[]; note: string } | null;
  updatedAt: number;
}

const SELECTION_STORAGE_KEY = "chatcoder.ui-selections";

const MAX_SAVED_SELECTIONS = 100;

function readSavedMap(): Record<string, PersistedSelection> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, PersistedSelection>) : {};
  } catch {
    return {};
  }
}

function getSavedSelection(key: string): PersistedSelection | null {
  if (!key) return null;
  return readSavedMap()[key] ?? null;
}

function writeSavedSelection(key: string, value: PersistedSelection): void {
  if (typeof window === "undefined" || !key) return;
  try {
    const map = readSavedMap();
    map[key] = value;
    const entries = Object.entries(map);
    if (entries.length > MAX_SAVED_SELECTIONS) {
      entries.sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0));
      const trimmed = Object.fromEntries(entries.slice(entries.length - MAX_SAVED_SELECTIONS));
      localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify(map));
  } catch { /* 存储空间受限时忽略 */ }
}

function normalizePayload(raw: unknown): UiPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "交互界面";
  const rawKind = typeof obj.kind === "string" ? obj.kind.toLowerCase() : "component";
  const kind: UiPayload["kind"] = (
    rawKind === "comparison" || rawKind === "chart" || rawKind === "diagram" || rawKind === "page"
  ) ? rawKind : "component";
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const layout: UiPayload["layout"] = obj.layout === "grid" ? "grid" : "tabs";

  const variants: UiVariant[] = [];
  if (Array.isArray(obj.variants)) {
    obj.variants.forEach((v, idx) => {
      if (!v || typeof v !== "object") return;
      const item = v as Record<string, unknown>;
      const html = typeof item.html === "string" ? item.html : "";
      if (!html.trim()) return;
      variants.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `v${idx + 1}`,
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : `方案 ${idx + 1}`,
        summary: typeof item.summary === "string" ? item.summary.trim() : undefined,
        html,
        file_path: typeof item.file_path === "string" ? item.file_path : undefined,
        height: typeof item.height === "number" ? item.height : undefined,
      });
    });
  } else if (typeof obj.html === "string" && obj.html.trim()) {
    variants.push({ id: "v1", label: title, html: obj.html });
  }

  if (variants.length === 0) return null;

  const rawSel = (obj.selection && typeof obj.selection === "object" ? obj.selection : {}) as Record<string, unknown>;
  const enabled = typeof rawSel.enabled === "boolean" ? rawSel.enabled : variants.length > 1;
  const mode = rawSel.mode === "multiple" ? "multiple" : "single";
  const confirmLabel = typeof rawSel.confirm_label === "string" && rawSel.confirm_label.trim()
    ? rawSel.confirm_label.trim()
    : "选定并继续";
  const allowNote = typeof rawSel.allow_note === "boolean" ? rawSel.allow_note : true;

  return {
    title,
    kind,
    description,
    layout,
    selection: { enabled, mode, confirm_label: confirmLabel, allow_note: allowNote },
    variants,
  };
}

function buildSelectionDetail(payload: UiPayload, chosen: UiVariant[], callKey: string): string {
  const blocks = chosen.map((v) => {
    const src = v.html.length > 6000 ? `${v.html.slice(0, 6000)}\n<!-- 源码过长已截断 -->` : v.html;
    const pathLine = v.file_path ? `\n文件路径：${v.file_path}` : "";
    const sumLine = v.summary ? `\n方案说明：${v.summary}` : "";
    return `版式标识：${v.id}（${v.label}）${pathLine}${sumLine}\n\`\`\`html\n${src}\n\`\`\``;
  });
  return `交互卡片「${payload.title}」（call_key=${callKey}）\n${blocks.join("\n\n")}`;
}

function kindIcon(kind: UiPayload["kind"]) {
  if (kind === "chart") return <IconBarChart size={14} />;
  if (kind === "diagram") return <IconGitGraph size={14} />;
  if (kind === "comparison") return <IconLayoutGrid size={14} />;
  return <IconSparkles size={14} />;
}

const KIND_SUB_LABEL: Record<UiPayload["kind"], string> = {
  comparison: "版式比选",
  chart: "交互图表",
  diagram: "流程图",
  component: "交互组件",
  page: "原型页面",
};

function summarizeBridgeAction(action: string, payload: unknown): string {
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    if (typeof p.summary === "string" && p.summary.trim()) return p.summary.trim();
    try {
      const compact = JSON.stringify(p);
      return `${action ? `${action}：` : ""}${compact.length > 120 ? `${compact.slice(0, 120)}…` : compact}`;
    } catch { /* ignore */ }
  }
  return payload != null ? `${action ? `${action}：` : ""}${String(payload)}` : action || "组件触发了交互操作";
}

/** 交互卡片内嵌源码视图：复用共享 Highlight Worker 语法高亮、行号槽、换行切换与常驻可见滚动条 */
const SourceCodePane = memo(function SourceCodePane({ source, filePath }: { source: string; filePath?: string }) {
  const [wrapped, setWrapped] = useState(false);
  const [copied, setCopied] = useState(false);
  const [highlighted, setHighlighted] = useState<{ source: string; lines: string[] } | null>(null);

  useEffect(() => {
    setHighlighted(null);
    return highlightCodeLines(source, "html", (lines) => {
      if (lines) setHighlighted({ source, lines });
    });
  }, [source]);

  const rawLines = useMemo(() => source.split(/\r?\n/), [source]);
  const hlLines = highlighted?.source === source ? highlighted.lines : null;
  const lineCount = rawLines.length;
  const gutterCh = Math.max(2, String(lineCount).length) + 1;
  const sizeKb = Math.max(0.1, source.length / 1024).toFixed(1);

  const handleCopy = () => {
    if (!source) return;
    void navigator.clipboard?.writeText(source).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {});
  };

  return (
    <div className="iui-source-wrap">
      <div className="iui-source-head">
        <div className="iui-source-meta">
          <span className="iui-source-badge">HTML</span>
          <span className="iui-source-stat">{lineCount} 行 · {sizeKb} KB</span>
          {filePath && <span className="iui-source-path">{filePath}</span>}
        </div>
        <div className="md-code-actions">
          <Tooltip content={wrapped ? "当前：自动换行（点击关闭）" : "当前：不自动换行（点击开启）"} side="top">
            <button
              type="button"
              className={`md-code-action-btn${wrapped ? " is-active" : ""}`}
              aria-label={wrapped ? "关闭自动换行" : "开启自动换行"}
              aria-pressed={wrapped}
              onClick={() => setWrapped((v) => !v)}
            >
              {wrapped ? <IconWrapText size={14} /> : <IconNoWrap size={14} />}
            </button>
          </Tooltip>
          <Tooltip content={copied ? "已复制到剪贴板" : "复制源码"} side="top">
            <button
              type="button"
              className={`md-code-copy-btn${copied ? " copied" : ""}`}
              aria-label={copied ? "已复制源码" : "复制源码"}
              onClick={handleCopy}
            >
              {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
            </button>
          </Tooltip>
        </div>
      </div>
      <pre
        className={`md-code-pre iui-source-pre${wrapped ? " is-wrapped" : ""}`}
        style={{ ["--iui-src-gutter" as string]: `${gutterCh}ch` }}
      >
        <code>
          {rawLines.map((line, i) => (
            <span key={i} className="iui-src-line">
              <span className="iui-src-ln" aria-hidden="true">{i + 1}</span>
              {hlLines && hlLines[i] !== undefined ? (
                <span className="iui-src-code" dangerouslySetInnerHTML={{ __html: hlLines[i] || " " }} />
              ) : (
                <span className="iui-src-code">{line || " "}</span>
              )}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
});

export {
    KIND_SUB_LABEL, SourceCodePane, buildSelectionDetail, getSavedSelection, kindIcon, normalizePayload,
    summarizeBridgeAction, writeSavedSelection,
  };
export type { PersistedSelection };
