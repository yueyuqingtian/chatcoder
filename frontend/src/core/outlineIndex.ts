/**
 * plan-20261216：每个消息快照只建一次刻度索引，滚动时无需重读整份会话大纲。
 * 兼容未补齐的页（-1）、同轮多条消息、前插导致的非单调条目：
 * 从右向左遍历，若右侧已有更小或相等的 entry，则该条绝不可能是最后一条命中。
 * 留下的 entry 严格递减，查找首个 <= 当前焦点的条目即为原线性结果。
 */
export function createOutlineIndex(items: readonly { entryIndex: number }[]) {
  const bounds: number[] = [], positions: number[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const entry = items[i].entryIndex;
    if (entry >= 0 && (!bounds.length || entry < bounds[bounds.length-1])) {
      bounds.push(entry);
      positions.push(i);
    }
  }
  return (focus?: number) => {
    if (focus == null || !(focus >= 0)) return -1;
    let start = 0, end = bounds.length;
    while (start < end) {
      const mid = start + Math.floor((end - start) / 2);
      if (bounds[mid] <= focus) end = mid;
      else start = mid + 1;
    }
    return positions[start] ?? -1;
  };
}
