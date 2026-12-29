import type { UploadOut } from "../../../client/src/api/client";

export type QuestionFile = Partial<UploadOut> & {
  filename: string;
  size: number;
  type?: string;
  path?: string;
  local_path?: string;
  pdf_excerpt?: unknown;
};
export type QuestionFiles = {
  groups: Record<number, QuestionFile[]>;
  pending: number;
  failures: Record<number, string>;
};

export function emptyFiles(): QuestionFiles {
  return { groups: {}, pending: 0, failures: {} };
}

// plan-align23-2 / plan-polish23：题号、审批及草稿在选文件时确定，上限提升至 15 份；有真实本地路径时直接透传。
export async function attachToQuestion(state: QuestionFiles, index: number, files: File[],
  send: (file: File) => Promise<QuestionFile>, current: () => boolean) {
  if (state.pending || !files.length) return;
  state.pending++;
  delete state.failures[index];
  try {
    for (const file of files) {
      if (!current()) return;
      if (Object.values(state.groups).flat().length >= 15) throw Error("每次回答最多附加 15 个文件或图片。");
      const meta = await send(file);
      if (!current()) return;
      if ((!meta.file_id && !meta.local_path) || meta.filename !== file.name || meta.size !== file.size) {
        throw Error("附件回执与选中的文件不一致。");
      }
      (state.groups[index] ??= []).push(meta);
    }
  } catch (err) {
    if (current()) state.failures[index] = err instanceof Error ? err.message : "上传未完成，请重试。";
  } finally {
    state.pending--;
  }
}

export function answerFiles(state: QuestionFiles) {
  if (state.pending || Object.keys(state.failures).length) throw Error("请先处理未完成的附件。");
  const entries = Object.entries(state.groups).filter(([, items]) => items.length > 0);
  if (!entries.length) return;
  return Object.fromEntries(entries.map(([index, files]) => [index, files.map(file => (
    file.local_path
      ? { filename: file.filename, size: file.size, type: file.type ?? "file", path: file.local_path, local_path: file.local_path }
      : { file_id: file.file_id, filename: file.filename, ...(file.pdf_excerpt ? { pdf_excerpt: file.pdf_excerpt } : {}) }
  ))]));
}

export function answerNames(record: unknown, index: number): string[] {
  if (!record || typeof record !== "object") return [];
  const items = (record as Record<string,unknown>)[String(index)];
  return Array.isArray(items) ? items.flatMap(item =>
    typeof item?.filename === "string" && item.filename.trim() ? [item.filename.slice(0,220)] : []).slice(0,15) : [];
}
