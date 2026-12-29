/** plan-1223-parity-fixes-1：present_ui 载荷归一化、选择持久化与摘要工具（纯 TS，无 React 依赖）。 */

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

export interface PersistedUiSelection {
  checkedIds: string[];
  note: string;
  submitted?: { ids: string[]; labels: string[]; note: string } | null;
  updatedAt: number;
}

export const KIND_SUB_LABEL: Record<UiPayload["kind"], string> = {
  comparison: "版式比选",
  chart: "交互图表",
  diagram: "流程图",
  component: "交互组件",
  page: "原型页面",
};

const SELECTION_STORAGE_KEY = "chatcoder.ui-selections";
const MAX_SAVED_SELECTIONS = 100;

function readSavedMap(): Record<string, PersistedUiSelection> {
  if (typeof window === "undefined") return {};
  try {
    const raw = localStorage.getItem(SELECTION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, PersistedUiSelection>) : {};
  } catch {
    return {};
  }
}

export function getSavedUiSelection(key: string): PersistedUiSelection | null {
  if (!key) return null;
  return readSavedMap()[key] ?? null;
}

export function writeSavedUiSelection(key: string, value: PersistedUiSelection): void {
  if (typeof window === "undefined" || !key) return;
  try {
    const map = readSavedMap();
    map[key] = value;
    const entries = Object.entries(map);
    if (entries.length > MAX_SAVED_SELECTIONS) {
      entries.sort((a, b) => (a[1]?.updatedAt ?? 0) - (b[1]?.updatedAt ?? 0));
      localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries.slice(entries.length - MAX_SAVED_SELECTIONS))));
      return;
    }
    localStorage.setItem(SELECTION_STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 存储受限时静默降级 */
  }
}

export function normalizeUiPayload(raw: unknown): UiPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const title = typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : "交互界面";
  const rawKind = typeof obj.kind === "string" ? obj.kind.toLowerCase() : "component";
  const kind: UiPayload["kind"] =
    rawKind === "comparison" || rawKind === "chart" || rawKind === "diagram" || rawKind === "page"
      ? rawKind
      : "component";
  const description = typeof obj.description === "string" ? obj.description.trim() : "";
  const layout: UiPayload["layout"] = obj.layout === "grid" ? "grid" : "tabs";

  const variants: UiVariant[] = [];
  if (Array.isArray(obj.variants)) {
    obj.variants.forEach((v, idx) => {
      if (!v || typeof v !== "object") return;
      const item = v as Record<string, unknown>;
      const html = typeof item.html === "string" ? item.html : typeof item.content === "string" ? item.content : "";
      if (!html.trim()) return;
      variants.push({
        id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `v${idx + 1}`,
        label: typeof item.label === "string" && item.label.trim() ? item.label.trim() : `方案 ${idx + 1}`,
        summary: typeof item.summary === "string" && item.summary.trim() ? item.summary.trim() : undefined,
        html,
        file_path: typeof item.file_path === "string" && item.file_path.trim() ? item.file_path.trim() : undefined,
        height: typeof item.height === "number" && Number.isFinite(item.height) && item.height > 0 ? item.height : undefined,
      });
    });
  } else {
    const singleHtml = typeof obj.html === "string" ? obj.html : typeof obj.content === "string" ? obj.content : "";
    if (singleHtml.trim()) {
      variants.push({ id: "v1", label: title, html: singleHtml });
    }
  }

  if (!variants.length) return null;

  const rawSel = (obj.selection && typeof obj.selection === "object" ? obj.selection : {}) as Record<string, unknown>;
  const enabled = typeof rawSel.enabled === "boolean" ? rawSel.enabled : variants.length > 1;
  const mode = rawSel.mode === "multiple" ? "multiple" : "single";
  const confirm_label =
    typeof rawSel.confirm_label === "string" && rawSel.confirm_label.trim()
      ? rawSel.confirm_label.trim()
      : "选定并继续";
  const allow_note = typeof rawSel.allow_note === "boolean" ? rawSel.allow_note : true;

  return {
    title,
    kind,
    description,
    layout,
    selection: { enabled, mode, confirm_label, allow_note },
    variants,
  };
}

export function buildUiSelectionDetail(payload: UiPayload, chosen: UiVariant[], callKey: string): string {
  const blocks = chosen.map((v) => {
    const src = v.html.length > 4000 ? `${v.html.slice(0, 4000)}\n<!-- 源码过长已截断 -->` : v.html;
    const pathLine = v.file_path ? `\n文件路径：${v.file_path}` : "";
    const sumLine = v.summary ? `\n方案说明：${v.summary}` : "";
    return `版式标识：${v.id}（${v.label}）${pathLine}${sumLine}\n\`\`\`html\n${src}\n\`\`\``;
  });
  return `交互卡片「${payload.title}」（call_key=${callKey}）\n${blocks.join("\n\n")}`;
}

export function summarizeBridgeAction(action: string, payload: unknown): string {
  if (payload && typeof payload === "object") {
    const p = payload as Record<string, unknown>;
    if (typeof p.summary === "string" && p.summary.trim()) return p.summary.trim();
    try {
      const compact = JSON.stringify(p);
      return `${action ? `${action}：` : ""}${compact.length > 120 ? `${compact.slice(0, 120)}…` : compact}`;
    } catch {
      /* ignore */
    }
  }
  return payload != null ? `${action ? `${action}：` : ""}${String(payload)}` : action || "组件触发了交互操作";
}
