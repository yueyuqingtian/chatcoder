import { BASE, _directBase, get } from "./client.transport";
import { type TreeNode } from "./client.workspaceTypes";

/** 将后端返回的相对 url 转成可直接预览的绝对地址（图片缩略图/新窗口打开）。 */
export function resolveFileUrl(url: string): string {
  if (!url) return url;
  if (/^https?:\/\//.test(url)) return url;
  const baseStr = _directBase ?? BASE;
  const origin = baseStr.startsWith("http") ? new URL(baseStr).origin : window.location.origin;
  return url.startsWith("/") ? `${origin}${url}` : `${origin}/${url}`;
}

/** plan-20261103-fork：只读历史快照没有执行入口。 */
export interface ForkHistoryOut {
  tasks?: { id: number; turn_id: number; title: string; description?: string; status: string; note?: string }[];
  workflows?: { id: number; origin_turn_id: number; title: string; goal?: string; status: string; rationale?: string }[];
  nodes?: { id: number; run_id: number; title: string; task?: string; status: string; output_json?: Record<string, unknown> }[];
}

/** plan-20261103-attachment-preview → plan-20261213-md-attachments：来源明确，附件不借用项目路径权限。 */
export type PreviewSource = (
  | { source: "upload"; file_id: string; filename: string; session_id?: number }
  | { source: "attachment"; session_id: number; message_id: number; file_id: string }
  | { source: "collaboration"; session_id?: never; room_id: number; project_id: number; path: string }
  | { source: "project"; session_id: number; project_id: number; path: string }
  | { source: "local_ref"; room_id?: number; round_id?: number; session_id?: number; path: string }) & {relative?: string};

export type PreviewKind = "directory" | "text" | "word" | "spreadsheet" | "pdf" | "image" | "video" | "audio" | "presentation" | "unsupported";

export interface PreviewResource { name: string; path: string; kind: PreviewKind; size: number; mtime_ns?: number; content?: string; truncated?: boolean }

export interface PreviewStat { exists: boolean; is_dir: boolean; kind: PreviewKind | "missing"; name: string; path: string; size: number; mtime_ns?: number | null }

export interface SheetMeta { name: string; rows: number; cols: number }

export interface SheetRegion { cells: {row:number;col:number;text:string;style:Record<string,string|number>}[]; merges:number[][]; widths:Record<number,number>; heights:Record<number,number> }

export function previewQuery(source: PreviewSource): string {
  return new URLSearchParams(
    Object.entries(source)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
}

export interface SlideObject {
  x: number; y: number; w: number; h: number; font: number; text: string;
  color?: string; fill?: string; bold?: boolean; align?: "left" | "center" | "right";
  image?: string;
}

export interface SlideDeck {
  width: number; height: number; slides: { background: string; items: SlideObject[] }[];
  media: Record<string, string>;
}

export const previewApi = {
  location: (source: PreviewSource) => get<{path:string}>('/preview/location?' + previewQuery(source)),
  stat: (source: PreviewSource, signal?: AbortSignal) => get<PreviewStat>(`/preview/stat?${previewQuery(source)}`, signal),
  comparison: (roomId: number, projectId: number, path: string, staged: boolean, signal?: AbortSignal) =>
    get<{path:string; before:string|null; after:string|null; deleted:boolean; truncated:boolean}>(
      "/preview/comparison?" + new URLSearchParams({room_id:String(roomId), project_id:String(projectId), path, staged:String(staged)}), signal),
  slides: (source: PreviewSource, signal?: AbortSignal) => get<SlideDeck>('/preview/slides?' + previewQuery(source), signal),
  text: (source: PreviewSource, signal?: AbortSignal) => get<PreviewResource>(`/preview/text?${previewQuery(source)}`, signal),
  resolve: (source: PreviewSource, signal?: AbortSignal) => get<PreviewResource>(`/preview/resource?${previewQuery(source)}`, signal),
  children: (source: PreviewSource, signal?: AbortSignal, depth = 1, showHidden = false) =>
    get<{path:string;children:TreeNode[]}>(`/preview/children?${previewQuery(source)}&depth=${depth}&show_hidden=${showHidden ? "true" : "false"}`, signal),
  workbook: (source: PreviewSource, signal?: AbortSignal) => get<{sheets:SheetMeta[];notice:string}>(`/preview/workbook?${previewQuery(source)}`, signal),
  region: (source: PreviewSource, sheet:string, row:number, col:number, signal?: AbortSignal, sparse=false) => {
    const query = new URLSearchParams({sheet,row:String(row),col:String(col)});
    if (sparse) query.set("sparse","true");
    return get<SheetRegion>(`/preview/region?${previewQuery(source)}&${query}`, signal);
  },
  /** version：文件版本号（mtime_ns）。同一路径被改写后必须换 URL，否则浏览器会复用旧内容的图片/PDF 缓存。 */
  contentUrl: (source: PreviewSource, download = false, version?: number | string | null) =>
    resolveFileUrl(`/api/preview/content?${previewQuery(source)}&download=${download}${version ? `&v=${encodeURIComponent(String(version))}` : ""}`),
};
