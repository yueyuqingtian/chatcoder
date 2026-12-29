/** 等宽页按宿主索引查找焦点，永远不物化被跳过的行；短页保持第 1 页。 */
export function directoryWindow<T extends { id: number }>(
  items: readonly T[], size: number, focus?: number | null, selectedPage?: number,
) {
  const pages = Math.max(1, Math.ceil(items.length / size));
  const index = selectedPage == null && focus != null ? items.findIndex(item => item.id === focus) : -1;
  const preferred = selectedPage ?? (index < 0 ? 1 : Math.floor(index / size) + 1);
  const page = Math.min(pages, Math.max(1, preferred));
  const start = (page - 1) * size;
  return { page, pages, start, size, count: items.length, items: items.slice(start, start + size) };
}

export const resultLimit = 24;
export function directoryKey(key: string, active: number, count: number) {
  if (!count) return null;
  switch (key) {
    case "ArrowDown": return (active + 1) % count;
    case "ArrowUp": return (active + count - 1) % count;
    case "PageDown": return Math.min(count - 1, active + resultLimit);
    case "PageUp": return Math.max(0, active - resultLimit);
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

/** 分页时保留原分组顺序和标题；只截取窗口相交部分，不对每个分组再建结点。 */
export function windowBuckets<T>(buckets: readonly { key: string; label: string; items: T[] }[], start: number, size: number) {
  let skip = start;
  let take = size;
  const visible: { key: string; label: string; items: T[] }[] = [];
  for (const bucket of buckets) {
    if (skip >= bucket.items.length) { skip -= bucket.items.length; continue; }
    const items = bucket.items.slice(skip, skip + take);
    if (items.length) visible.push({ ...bucket, items });
    take -= items.length;
    if (!take) break;
    skip = 0;
  }
  return visible;
}
