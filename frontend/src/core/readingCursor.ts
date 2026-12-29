/** plan-20261216：视口索引不是消息列表状态。单个消费方订阅，滚轮事件不触发正文重绘。 */
export function readingCursor() {
  let current = 0;
  const listeners = new Set<() => void>();
  return {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    read: () => current,
    move(next: number) {
      if (current === next) return;
      current = next;
      listeners.forEach(fn => fn());
    },
    release: { current: null as null | (() => void) },
  };
}
export type ReadingCursor = ReturnType<typeof readingCursor>;
