/** plan-20261213-pages：搜索的每个结果只属于一个项目/会话，原路径用于打开，展示兼容两种分隔符。 */
export function searchScope(project: number | null, session: number | null, query: string) {
  const term = query.trim();
  return project == null || !term ? "" : JSON.stringify([project, session, term]);
}

export function splitResultPath(path: string) {
  const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return { name: path.slice(index + 1), dir: index > 0 ? path.slice(0, index) : "" };
}

export function nextResult(index: number, count: number, delta: 1 | -1) {
  if (!count) return 0;
  const current = Math.max(0, Math.min(index, count - 1));
  return (current + delta + count) % count;
}

/** plan-20261025-shell（需求 2）：「分组」视图按最近活动时间分组（此前只是一条不分组的「任务」长列表，
 *  与「项目」视图的差别只在有没有项目行）。分组顺序固定，空组不渲染。 */
export const TIME_BUCKETS = ["today", "yesterday", "week", "month", "older"] as const;
export type TimeBucket = typeof TIME_BUCKETS[number];
const DAY_MS = 86_400_000;

export function timeBucketOf(ms: number, todayStart: number): TimeBucket {
  if (ms >= todayStart) return "today";
  if (ms >= todayStart - DAY_MS) return "yesterday";
  if (ms >= todayStart - 6 * DAY_MS) return "week";
  if (ms >= todayStart - 29 * DAY_MS) return "month";
  return "older";
}

/** 两种侧栏仅在确实溢出时滚到末字，极短标题与超长任务都限制移动时间。 */
export function sidebarTravel(contentWidth: number, visibleWidth: number) {
  const distance = Math.ceil(contentWidth - visibleWidth);
  if (distance <= 1 || visibleWidth <= 0) return null;
  return { offset: distance + 2, seconds: Math.min(12, Math.max(1.2, distance / 38)) };
}
