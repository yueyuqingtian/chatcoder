/** plan-20261213-md-attachments：Markdown 本地图片与多类型附件路径解析纯函数。
 *  统一适配 Windows 绝对路径（含反斜杠/空格/.gemini 等点目录）、file:// URI、POSIX 路径、
 *  项目相对路径、行号锚点（#L12-L34 / :42:10）以及图片/音视频/文档/代码/归档分类。 */
import type { PreviewSource } from "../../api/client";

export type MediaCategory =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "office"
  | "markdown"
  | "code"
  | "archive"
  | "file";

export type ParsedMarkdownTarget =
  | { kind: "empty" }
  | { kind: "external"; href: string }
  | { kind: "data-image"; src: string }
  | { kind: "api-url"; url: string; fileName: string; ext: string; mediaKind: MediaCategory }
  | { kind: "anchor"; hash: string }
  | {
      kind: "local";
      raw: string;
      filePath: string;
      relativePath: string | null;
      isAbsolute: boolean;
      line: number | null;
      endLine: number | null;
      fileName: string;
      ext: string;
      mediaKind: MediaCategory;
      isDirHint: boolean;
    };

export interface MarkdownScope {
  mode: "regular" | "collaboration";
  projectId: number | null;
  sessionId: number | null;
  roomId: number | null;
  roundId?: number | null;
  root: string;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "jfif", "heic", "heif", "tif", "tiff"]);
const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "m4v", "ogv", "mkv", "avi"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus", "wma"]);
const OFFICE_EXTS = new Set(["doc", "docx", "xls", "xlsx", "csv", "tsv", "ppt", "pptx", "ppsx", "pps"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx", "rmd"]);
const ARCHIVE_EXTS = new Set(["zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "xz"]);
const CODE_EXTS = new Set([
  "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyi", "pyw",
  "css", "scss", "sass", "less", "html", "htm", "xml", "json", "jsonc", "json5",
  "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "sh", "bash", "zsh", "ps1", "bat", "cmd",
  "go", "rs", "java", "kt", "kts", "c", "cc", "cpp", "cxx", "h", "hpp", "cs", "swift", "dart",
  "rb", "php", "lua", "sql", "vue", "svelte", "astro", "graphql", "gql", "proto", "tf", "dockerfile",
  "diff", "patch", "log", "txt",
]);

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/=\s]+$/i;
const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:)/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function mediaCategoryForExt(ext: string): MediaCategory {
  const e = ext.toLowerCase();
  if (IMAGE_EXTS.has(e)) return "image";
  if (VIDEO_EXTS.has(e)) return "video";
  if (AUDIO_EXTS.has(e)) return "audio";
  if (e === "pdf") return "pdf";
  if (OFFICE_EXTS.has(e)) return "office";
  if (MARKDOWN_EXTS.has(e)) return "markdown";
  if (ARCHIVE_EXTS.has(e)) return "archive";
  if (CODE_EXTS.has(e)) return "code";
  return "file";
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function baseNameOf(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx < 0 ? clean : clean.slice(idx + 1);
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** 仅允许安全外部链接、本地文件路径、file:// URI 与光栅 data:image，拦截 javascript:/vbscript:/活动 data:。 */
export function markdownUrlTransform(url: string): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return "";
  if (trimmed.startsWith("#")) return trimmed;
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return trimmed;
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) return trimmed;
  if (WIN_DRIVE_RE.test(trimmed)) return trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    const rest = trimmed.slice(7);
    // 拒绝 file://remote-host/share 形式远程 UNC
    if (rest.startsWith("/") || /^localhost\//i.test(rest) || WIN_DRIVE_RE.test(rest)) return trimmed;
    return "";
  }
  // 拒绝其余自定义协议（javascript: / vbscript: / data:text/html / data:image/svg+xml 等）
  const firstSlash = trimmed.search(/[/?#]/);
  const head = firstSlash < 0 ? trimmed : trimmed.slice(0, firstSlash);
  if (ANY_SCHEME_RE.test(head)) return "";
  return trimmed;
}

/** 在 CommonMark 解析前保护非代码块区域内的 Windows 路径反斜杠与空格。
 *  避免 `C:\Users\foo\.gemini\a.png` 中的 `\.` / `\_` 被当成转义字符吞掉，或空格截断链接目标。 */
export function preprocessMarkdownLocalPaths(source: string): string {
  if (!source || (!source.includes("](") && !source.includes("\\"))) return source;
  const lines = source.split("\n");
  let fenceChar = "";
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fenceChar) {
      if (fenceMatch && (fenceMatch[1][0] === "~" || !fenceMatch[2].includes("`"))) {
        fenceChar = fenceMatch[1][0];
        fenceLen = fenceMatch[1].length;
        continue;
      }
    } else {
      if (fenceMatch && fenceMatch[1][0] === fenceChar && fenceMatch[1].length >= fenceLen && !fenceMatch[2].trim()) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }
    if (line.includes("](")) {
      lines[i] = rewriteLineDestinations(line);
    } else if (/^ {0,3}\[[^\]]+\]:\s*\S/.test(line)) {
      const refMatch = /^( {0,3}\[[^\]]+\]:\s*)(.+)$/.exec(line);
      if (refMatch) {
        lines[i] = refMatch[1] + normalizeDestInner(refMatch[2]);
      }
    }
  }
  return lines.join("\n");
}

function rewriteLineDestinations(line: string): string {
  let out = "";
  let i = 0;
  const len = line.length;
  while (i < len) {
    // 跳过行内代码反引号片段
    if (line[i] === "`") {
      let ticks = 1;
      while (i + ticks < len && line[i + ticks] === "`") ticks++;
      const marker = line.slice(i, i + ticks);
      const close = line.indexOf(marker, i + ticks);
      if (close >= 0) {
        out += line.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
      out += marker;
      i += ticks;
      continue;
    }
    if (line[i] === "]" && i + 1 < len && line[i + 1] === "(") {
      const end = findDestClose(line, i + 2);
      if (end > i + 2) {
        const inner = line.slice(i + 2, end);
        const fixed = normalizeDestInner(inner);
        out += "](" + fixed + ")";
        i = end + 1;
        continue;
      }
    }
    out += line[i++];
  }
  return out;
}

function findDestClose(line: string, start: number): number {
  let depth = 0;
  let inQuote: string | null = null;
  let inAngle = false;
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === "\\" && i + 1 < line.length) { i++; continue; }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (inAngle) {
      if (ch === ">") inAngle = false;
      continue;
    }
    if (ch === "<" && i === start) { inAngle = true; continue; }
    if (ch === '"' || ch === "'") {
      // 仅当前面是空白时视为标题引号，避免路径本身含撇号误判
      if (i > start && /\s/.test(line[i - 1])) inQuote = ch;
      continue;
    }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

function normalizeDestInner(inner: string): string {
  const trimmed = inner.trim();
  if (!trimmed) return inner;
  let dest = trimmed;
  let title = "";
  let wrapped = false;

  if (trimmed.startsWith("<")) {
    const gt = trimmed.indexOf(">");
    if (gt > 1) {
      dest = trimmed.slice(1, gt);
      title = trimmed.slice(gt + 1);
      wrapped = true;
    }
  } else {
    const titleMatch = /^(.+?)(\s+(?:"[^"]*"|'[^']*'))$/.exec(trimmed);
    if (titleMatch) {
      dest = titleMatch[1].trim();
      title = titleMatch[2];
    }
  }

  // 跳过外部 URL、data URL、锚点
  if (EXTERNAL_SCHEME_RE.test(dest) || /^data:/i.test(dest) || dest.startsWith("#")) return inner;

  const isWinDrive = WIN_DRIVE_RE.test(dest);
  const isFileUri = /^file:\/\//i.test(dest);
  const hasBackslash = dest.includes("\\");
  if (!isWinDrive && !isFileUri && !hasBackslash) return inner;

  const normalized = dest.replace(/\\/g, "/");
  const needsAngle = wrapped || /[\s()]/.test(normalized);
  const formatted = needsAngle ? `<${normalized}>` : normalized;
  return formatted + title;
}

function parseLineHash(hash: string): { line: number | null; endLine: number | null } {
  // 支持 #L12、#L12-L34、#L12-34、#L12C4-L20C8
  const m = /^#L(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(hash);
  if (!m) return { line: null, endLine: null };
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : null;
  return { line: Number.isFinite(line) && line > 0 ? line : null, endLine: endLine && Number.isFinite(endLine) ? endLine : null };
}

function stripColonLines(pathBody: string): { body: string; line: number | null; endLine: number | null } {
  // 支持 foo.ts:42、foo.ts:42:10、foo.ts:42-50
  const m = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/.exec(pathBody);
  if (!m) return { body: pathBody, line: null, endLine: null };
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : null;
  return {
    body: pathBody.slice(0, m.index),
    line: Number.isFinite(line) && line > 0 ? line : null,
    endLine: endLine && Number.isFinite(endLine) ? endLine : null,
  };
}

function normalizeRelative(rel: string): string | null {
  const parts: string[] = [];
  for (const seg of rel.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else if (/^[A-Za-z]:/.test(seg)) {
      return null;
    } else {
      parts.push(seg);
    }
  }
  return parts.length ? parts.join("/") : null;
}

function relativeToRoot(absPath: string, root: string): string | null {
  if (!root) return null;
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!base) return null;
  const caseInsensitive = /^[A-Za-z]:/.test(base);
  const a = caseInsensitive ? absPath.toLowerCase() : absPath;
  const b = caseInsensitive ? base.toLowerCase() : base;
  if (a === b) return "";
  if (!a.startsWith(b + "/")) return null;
  return normalizeRelative(absPath.slice(base.length + 1));
}

export function parseMarkdownTarget(raw?: string, root = ""): ParsedMarkdownTarget {
  if (!raw || typeof raw !== "string") return { kind: "empty" };
  let value = raw.trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  if (!value || /[\r\n\x00]/.test(value)) return { kind: "empty" };
  if (value.startsWith("#")) return { kind: "anchor", hash: value };
  if (EXTERNAL_SCHEME_RE.test(value)) return { kind: "external", href: value };
  if (SAFE_DATA_IMAGE_RE.test(value)) return { kind: "data-image", src: value };

  if (value.startsWith("/api/")) {
    const cleanUrl = value.split(/[?#]/, 1)[0];
    const name = safeDecode(baseNameOf(cleanUrl));
    const ext = extOf(name);
    return { kind: "api-url", url: value, fileName: name, ext, mediaKind: mediaCategoryForExt(ext) };
  }

  let hash = "";
  const hashIdx = value.indexOf("#");
  if (hashIdx >= 0) {
    hash = value.slice(hashIdx);
    value = value.slice(0, hashIdx);
  }
  const queryIdx = value.indexOf("?");
  if (queryIdx >= 0) {
    value = value.slice(0, queryIdx);
  }

  let isFileUri = false;
  if (/^file:\/\//i.test(value)) {
    isFileUri = true;
    const rest = value.slice(7);
    if (/^localhost\//i.test(rest)) value = rest.slice(9);
    else if (rest.startsWith("/") || WIN_DRIVE_RE.test(rest)) value = rest;
    else return { kind: "empty" };
  }

  value = safeDecode(value).trim();
  if (!value || /[\r\n\x00]/.test(value)) return { kind: "empty" };

  if (value.startsWith("\\\\?\\") || value.startsWith("//?/")) value = value.slice(4);
  else if (value.startsWith("\\\\") || value.startsWith("//")) return { kind: "empty" };

  value = value.replace(/\\/g, "/");
  if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1);

  let { line, endLine } = parseLineHash(hash);
  const drive = /^[A-Za-z]:/.test(value) ? value.slice(0, 2) : "";
  const body = drive ? value.slice(2) : value;
  const stripped = stripColonLines(body);
  if (line == null && stripped.line != null) {
    line = stripped.line;
    endLine = stripped.endLine;
  }
  const filePath = drive + stripped.body;
  if (!filePath) return { kind: "empty" };

  const isDirHint = filePath.endsWith("/");
  const isWinAbs = /^[A-Za-z]:\//.test(filePath);
  const isPosixAbs = !isWinAbs && filePath.startsWith("/");
  const isAbsolute = isWinAbs || isPosixAbs || isFileUri;

  let relativePath: string | null = null;
  if (isAbsolute) {
    const rel = relativeToRoot(filePath, root);
    if (rel) relativePath = rel;
    else if (isPosixAbs && !root.startsWith("/")) {
      // 在 Windows 项目下，`/client/src/App.tsx` 形式可能是项目根相对路径（非 POSIX 绝对路径）
      const fallback = normalizeRelative(filePath.slice(1));
      if (fallback) relativePath = fallback;
    }
  } else {
    relativePath = normalizeRelative(filePath);
  }

  const fileName = baseNameOf(filePath) || filePath;
  const ext = isDirHint ? "" : extOf(fileName);

  return {
    kind: "local",
    raw,
    filePath: isDirHint ? filePath.replace(/\/+$/, "") : filePath,
    relativePath,
    isAbsolute,
    line,
    endLine,
    fileName,
    ext,
    mediaKind: isDirHint ? "file" : mediaCategoryForExt(ext),
    isDirHint,
  };
}

/** 从 `/api/uploads/{file_id}/{filename}` 提取受控上传预览来源。 */
export function uploadPreviewSourceFromUrl(url: string): PreviewSource | null {
  const clean = url.split(/[?#]/, 1)[0];
  const m = /^\/api\/uploads\/([0-9a-fA-F]{8,32})\/([^/]+)$/.exec(clean);
  if (!m) return null;
  const filename = safeDecode(m[2]);
  if (!filename || filename === "." || filename === ".." || /[\\/:]/.test(filename)) return null;
  return { source: "upload", file_id: m[1], filename };
}

/** 构造后端 `/api/preview/*` 所需的受控资源描述。 */
export function buildPreviewSource(
  target: Extract<ParsedMarkdownTarget, { kind: "local" }>,
  scope: MarkdownScope,
): PreviewSource | null {
  if (target.relativePath) {
    if (scope.mode === "collaboration" && scope.roomId != null && scope.projectId != null) {
      return { source: "collaboration", room_id: scope.roomId, project_id: scope.projectId, path: target.relativePath };
    }
    if (scope.mode === "regular" && scope.sessionId != null && scope.projectId != null) {
      return { source: "project", session_id: scope.sessionId, project_id: scope.projectId, path: target.relativePath };
    }
  }
  if (target.isAbsolute) {
    if (scope.mode === "collaboration" && scope.roomId != null) {
      return {
        source: "local_ref",
        room_id: scope.roomId,
        ...(scope.roundId != null ? { round_id: scope.roundId } : {}),
        path: target.filePath,
      };
    }
    if (scope.mode === "regular" && scope.sessionId != null) {
      return { source: "local_ref", session_id: scope.sessionId, path: target.filePath };
    }
  }
  return null;
}

export function formatLineBadge(line: number | null, endLine: number | null): string {
  if (!line) return "";
  return endLine && endLine > line ? `L${line}-${endLine}` : `L${line}`;
}

/** 判断展示文本是否更像代码文件名/路径（用等宽字体）而非自然语言描述（如「第二位成员完成后的接力状态」，用正文字体）。 */
export function looksLikeCodePath(label: string): boolean {
  const s = label.trim();
  if (!s || /\s/.test(s)) return false;
  if (/[\u4e00-\u9fff]/.test(s)) return false;
  return /[./\\:]/.test(s);
}
