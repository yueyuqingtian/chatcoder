/** 仅供首次确认摘要，完整文件一律保留并可翻页。 */
export function changedFilesSummary(files: string[]): { shown: string[]; more: number } {
  return { shown: files.slice(0, 5), more: Math.max(0, files.length - 5) };
}
