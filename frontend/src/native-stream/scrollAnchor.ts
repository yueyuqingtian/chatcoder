import type { Heights } from "./window";

export type ScrollAnchor = { rowKey: string; messageId?: string; offset: number };
export type PendingRowMeasure = { el: HTMLElement; size: number };

/** 捕获视口内真实 DOM 锚点；前插时优先锁定具体消息，避免长轮次内前插错位。 */
export function captureScrollAnchor(
  el: HTMLElement | null,
  mounted: ReadonlyMap<string, HTMLElement>,
  preferMessage = false,
): ScrollAnchor | undefined {
  if (!el || !el.clientHeight || typeof el.getBoundingClientRect !== "function") return;
  const flowRect = el.getBoundingClientRect();
  const flowTop = flowRect.top + el.clientTop;
  if (preferMessage) {
    // plan-tr23-1：前页可能插进当前可见的同一长轮次内，优先以视口内消息锚定，命中失败再退回行锚点。
    const probeX = flowRect.left + el.clientLeft + el.clientWidth / 2;
    const probeY = flowTop + Math.min(flowRect.height / 3, Math.max(24, el.clientHeight / 3));
    const hit = el.ownerDocument.elementFromPoint?.(probeX, probeY)?.closest<HTMLElement>("[data-message-id]");
    const hitRow = hit && el.contains(hit) ? hit.closest<HTMLElement>("[data-row-key]") : null;
    const rowKey = hitRow?.dataset.rowKey;
    const messageId = hit?.dataset.messageId;
    if (hit && hitRow && rowKey != null && messageId && mounted.get(rowKey) === hitRow) {
      return { rowKey, messageId, offset: hit.getBoundingClientRect().top - flowTop };
    }
    const items = el.querySelectorAll<HTMLElement>("[data-message-id]");
    for (const item of items) {
      const r = item.getBoundingClientRect();
      if (r.height > 0 && r.bottom > flowTop + 1 && r.top < flowTop + el.clientHeight) {
        const parentRow = item.closest<HTMLElement>("[data-row-key]");
        const pKey = parentRow?.dataset.rowKey;
        if (parentRow && pKey != null && mounted.get(pKey) === parentRow) {
          return { rowKey: pKey, messageId: item.dataset.messageId, offset: r.top - flowTop };
        }
      }
    }
  }
  let firstVisible: ScrollAnchor | undefined;
  let fallback: ScrollAnchor | undefined;
  for (const [key, node] of mounted) {
    if (!el.contains(node)) continue;
    const r = node.getBoundingClientRect();
    if (r.height <= 0) continue;
    const offset = r.top - flowTop;
    if (!fallback || offset < fallback.offset) fallback = { rowKey: key, offset };
    if (r.bottom > flowTop + 1 && (!firstVisible || offset < firstVisible.offset)) {
      firstVisible = { rowKey: key, offset };
    }
  }
  return firstVisible ?? fallback;
}

/** DOM 更新后（paint 前）先读后写：一次性对齐锚点并同步新挂载行真实高度；
 * skipMeasuredKeys 存在时跳过此前已在 DOM 的旧行，避免吞掉其尚未由 ResizeObserver 补偿的异步尺寸变化。 */
export function alignScrollAnchor(
  el: HTMLElement,
  saved: ScrollAnchor | undefined,
  mounted: ReadonlyMap<string, HTMLElement>,
  index: Heights,
  measured: Map<string, number>,
  skipMeasuredKeys?: ReadonlySet<string>,
): number {
  const flowTop = el.getBoundingClientRect().top + el.clientTop;
  let delta = 0;
  if (saved) {
    const rowNode = mounted.get(saved.rowKey);
    const targetNode = saved.messageId && rowNode && el.contains(rowNode)
      ? rowNode.querySelector<HTMLElement>('[data-message-id="' + saved.messageId + '"]') ?? rowNode
      : rowNode && el.contains(rowNode) ? rowNode : undefined;
    if (targetNode) {
      const rect = targetNode.getBoundingClientRect();
      if (rect.height > 0 && Number.isFinite(rect.top)) {
        delta = rect.top - flowTop - saved.offset;
      }
    }
  }
  const updates: { index: number; key: string; size: number }[] = [];
  for (const [key, node] of mounted) {
    if (skipMeasuredKeys?.has(key) || !el.contains(node)) continue;
    const size = node.getBoundingClientRect().height;
    const at = index.indices.get(key);
    if (at == null || !Number.isFinite(size) || size < 1) continue;
    if (Math.abs((measured.get(key) ?? 0) - size) >= .25 || Math.abs(index.sizeAt(at) - size) >= .25) {
      updates.push({ index: at, key, size });
    }
  }
  for (const u of updates) {
    index.measure(u.index, u.size);
    measured.set(u.key, u.size);
  }
  if (Math.abs(delta) > .5) el.scrollTop += delta;
  return el.scrollTop;
}

/** 批量应用 ResizeObserver 测量快照，并按锚点行索引返回其上方的总高度差。 */
export function applyPendingMeasures(
  pending: Map<string, PendingRowMeasure>,
  mounted: ReadonlyMap<string, HTMLElement>,
  index: Heights,
  measured: Map<string, number>,
  anchorIdx?: number,
): number {
  let aboveDelta = 0;
  for (const [key, { el: rowEl, size }] of pending) {
    if (mounted.get(key) !== rowEl) continue;
    const i = index.indices.get(key);
    if (i == null || !size) continue;
    if (anchorIdx != null && i < anchorIdx) aboveDelta += size - index.sizeAt(i);
    index.measure(i, size);
    measured.set(key, size);
  }
  pending.clear();
  return aboveDelta;
}
