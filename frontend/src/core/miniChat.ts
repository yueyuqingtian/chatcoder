/** 右栏全屏主对话小窗纯逻辑：状态/锚点钳制、附件归一化与工具计数，不含发送或越权路径。 */

export type MiniState = "hidden" | "open" | "pinned";
export interface MiniAnchor {
  right: number;
  bottom: number;
}
export interface MiniAttachment {
  filename: string;
  url: string;
  type?: string;
  mime_type?: string;
  size?: number;
  file_id?: string;
}

export const MINI_STATE_KEY = "chatcoder.miniChat";
export const MINI_WIN_ANCHOR_KEY = "chatcoder.miniChat.anchor";
export const MINI_PILL_ANCHOR_KEY = "chatcoder.miniChat.pillAnchor";
export const MINI_DEFAULT_ANCHOR: Readonly<MiniAnchor> = Object.freeze({ right: 16, bottom: 16 });
export const MINI_MAX_ITEMS = 40;
export const MINI_EDGE = 8;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storageOf(custom?: StorageLike | null): StorageLike | null {
  if (custom !== undefined) return custom;
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}

export function loadMiniState(storage?: StorageLike | null): MiniState {
  try {
    const v = storageOf(storage)?.getItem(MINI_STATE_KEY);
    // 首次进入工具全屏默认收起为胶囊，不遮挡工具区；仅还原用户显式选择过的展开/常驻。
    return v === "open" || v === "pinned" ? v : "hidden";
  } catch {
    return "hidden";
  }
}

export function saveMiniState(state: MiniState, storage?: StorageLike | null): void {
  try { storageOf(storage)?.setItem(MINI_STATE_KEY, state); } catch { /* 存储不可用时仅本次生效 */ }
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), Math.max(low, high));
}

export function clampMiniAnchor(
  anchor: MiniAnchor,
  viewportW: number,
  viewportH: number,
  boxW = 1,
  boxH = 1,
  topEdge = MINI_EDGE,
): MiniAnchor {
  const w = Number.isFinite(viewportW) && viewportW > 0 ? viewportW : 1280;
  const h = Number.isFinite(viewportH) && viewportH > 0 ? viewportH : 720;
  const bw = Number.isFinite(boxW) && boxW > 0 ? boxW : 1;
  const bh = Number.isFinite(boxH) && boxH > 0 ? boxH : 1;
  const top = Number.isFinite(topEdge) && topEdge >= MINI_EDGE ? topEdge : MINI_EDGE;
  const right = clamp(anchor.right, MINI_EDGE, w - bw - MINI_EDGE);
  // 浮窗顶部必须避让窗口标题栏控制区，避免窄窗缩放或拖动后标题栏按钮被系统窗口控件遮挡。
  const bottom = clamp(anchor.bottom, MINI_EDGE, h - bh - top);
  return right === anchor.right && bottom === anchor.bottom ? anchor : { right, bottom };
}

export function loadMiniAnchor(
  key: string,
  viewportW: number,
  viewportH: number,
  storage?: StorageLike | null,
): { anchor: MiniAnchor; custom: boolean } {
  try {
    const raw = JSON.parse(storageOf(storage)?.getItem(key) || "null") as Partial<MiniAnchor> | null;
    if (raw && typeof raw.right === "number" && Number.isFinite(raw.right) &&
      typeof raw.bottom === "number" && Number.isFinite(raw.bottom)) {
      return { anchor: clampMiniAnchor({ right: raw.right, bottom: raw.bottom }, viewportW, viewportH), custom: true };
    }
  } catch { /* 损坏数据回退默认锚点 */ }
  return { anchor: { ...MINI_DEFAULT_ANCHOR }, custom: false };
}

export function saveMiniAnchor(key: string, anchor: MiniAnchor, storage?: StorageLike | null): void {
  try { storageOf(storage)?.setItem(key, JSON.stringify(anchor)); } catch { /* 仅本次生效 */ }
}

export function miniTextOf(content: Record<string, unknown> | undefined | null): string {
  if (!content || typeof content !== "object") return "";
  if (typeof content.text === "string") return content.text;
  if (typeof content.error === "string") return content.error;
  if (typeof content.summary === "string") return content.summary;
  return "";
}

export function miniAttachmentsOf(content: Record<string, unknown> | undefined | null): MiniAttachment[] {
  const raw = content && Array.isArray(content.attachments) ? content.attachments : [];
  const out: MiniAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    const filename = typeof row.filename === "string" ? row.filename
      : typeof row.name === "string" ? row.name : "";
    const url = typeof row.url === "string" ? row.url : "";
    if (!filename && !url) continue;
    out.push({
      filename: filename || "附件",
      url,
      type: typeof row.type === "string" ? row.type : undefined,
      mime_type: typeof row.mime_type === "string" ? row.mime_type : undefined,
      size: typeof row.size === "number" ? row.size : undefined,
      file_id: typeof row.file_id === "string" ? row.file_id : undefined,
    });
  }
  return out;
}

export function isMiniImage(att: MiniAttachment): boolean {
  return att.type === "image" || (att.mime_type ?? "").startsWith("image/");
}

export function safeMediaUrl(raw: string, resolve: (u: string) => string): string {
  const value = raw.trim();
  if (!value) return "";
  if (/^(?:javascript|data|vbscript|file):/i.test(value)) return "";
  try {
    const resolved = resolve(value);
    const parsed = new URL(resolved, "http://localhost");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (parsed.username || parsed.password) return "";
    return resolved;
  } catch {
    return "";
  }
}

export function countLiveTools(toolEvents?: Record<string, Record<string, unknown>>): number {
  if (!toolEvents) return 0;
  let running = 0;
  for (const row of Object.values(toolEvents)) {
    if (!row || typeof row !== "object") continue;
    if (row.ok === undefined && row.duration_ms === undefined && row.returncode === undefined) running++;
  }
  return running;
}

const knownToolLabels: Record<string, [string, string]> = {
  fs_read: ["读取", "Read"],
  fs_write: ["写入", "Write"],
  fs_edit: ["编辑", "Edit"],
  fs_list: ["列出目录", "List directory"],
  fs_glob: ["查找文件", "Find files"],
  fs_grep: ["搜索", "Search"],
  bash: ["执行命令", "Command"],
  shell: ["执行命令", "Command"],
  search: ["搜索", "Search"],
  todo_write: ["更新清单", "Update tasks"],
  apply_patch: ["应用更改", "Apply changes"],
  read_file: ["读取文件", "Read file"],
  write_file: ["写入文件", "Write file"],
  edit_file: ["编辑文件", "Edit file"],
  run_command: ["执行命令", "Run command"],
  web_search: ["搜索网页", "Web search"],
  web_fetch: ["获取网页", "Fetch page"],
  browser_navigate: ["浏览网页", "Open page"],
  browser_screenshot: ["截取页面", "Take screenshot"],
  db_query: ["查询数据库", "Query database"],
  subagent: ["委派子代理", "Delegate subagent"],
};

export function toolActionLabel(name: string, en: boolean): string {
  if (!name) return en ? "Ran action" : "执行了操作";
  if (Object.hasOwn(knownToolLabels, name)) return knownToolLabels[name][en ? 1 : 0];
  return name;
}
