/** plan-20261213-panel-detail：工作台以文件名和操作来源为主，窄栏不重复长路径和状态。 */
import { contextPercent, formatTokens, jobKeyOf, names, type Agent, type Job, type Room, type Round, type Tool } from "./model";

export function pathParts(path: string) {
  const normalized = path.replace(/\\/g, "/");
  const at = normalized.lastIndexOf("/");
  return { name: normalized.slice(at + 1) || path, directory: at < 0 ? "" : normalized.slice(0, at) };
}

/** 房间保存的上下文是后端当前状态。重置后仍应保留旧轮次记录，但不能用它复活已清空的占用。 */
export function memberUsage(contexts: Room["contexts"], agent: Agent, latest?: Job) {
  const running = latest?.state === "running";
  const context = (running || contexts == null ? latest?.context_id : "") || contexts?.[agent] || "";
  const changed = !running && !!latest?.context_id && latest.context_id !== context;
  return { context, job: changed ? undefined : latest };
}

export function usageInfo(job?: Job, limit?: number) {
  const max = job?.window ?? limit;
  const current = job?.input;
  const percent = contextPercent(current, max);
  const summary = current == null
    ? job?.total_input != null ? "当前占用未报告" : max ? "上限 " + formatTokens(max) : "未报告"
    : (job?.estimated ? "约 " : "") + formatTokens(current) + (max ? " / " + formatTokens(max) : "");
  const metrics: [string, number | undefined][] = [
    ["当前输入", current], ["当前缓存", job?.cached_input], ["输出", job?.output],
    ["思考", job?.reasoning_output], ["累计输入", job?.total_input],
    ["累计缓存", job?.total_cached_input], ["累计输出", job?.total_output],
  ];
  const rows = metrics.flatMap(([label, value]) => value != null && Number.isFinite(value)
    ? [{ label, value: (label === "当前输入" && job?.estimated ? "约 " : "") + value.toLocaleString("zh-CN") }]
    : []);
  return { summary, percent, rows };
}

/** 搜索命中的是回复时，优先定位该条任务；同一成员允许执行多个编排步骤。 */
export function historyTarget(round: Round, query: string): string {
  const q = query.trim().toLowerCase();
  const match = q ? round.jobs.findIndex(job =>
    job.text.toLowerCase().includes(q) || names[job.agent].toLowerCase().includes(q)) : -1;
  const at = Math.max(0, match);
  return round.jobs[at] ? jobKeyOf(round.jobs[at], at) : "";
}

export type ActivityEntry = { id: string; target: string; round: Round; agent: Agent; tool: Tool };

export function runningActivities(rows: readonly Round[]) {
  let count = 0;
  for (const row of rows) for (const job of row.jobs) {
    for (const tool of job.tools) if (tool.state === "running") count++;
  }
  return count;
}

const recentFirst = (a: ActivityEntry, b: ActivityEntry) =>
  Number(b.tool.state === "running") - Number(a.tool.state === "running") ||
  (b.tool.started || b.round.started) - (a.tool.started || a.round.started);

export function orderedActivity(rounds: readonly Round[]) {
  // 工具时间戳可能缺失或相同；按轮次和该轮事件逆序打破平局，执行中保持最前。
  const out: ActivityEntry[] = [];
  const byAgent = new Set<Agent>();
  for (let i = rounds.length - 1; i >= 0; i--) {
    const round = rounds[i];
    for (let j = 0; j < round.jobs.length; j++) {
      const job = round.jobs[j];
      const target = jobKeyOf(job, j);
      for (let k = job.tools.length - 1; k >= 0; k--) {
        const tool = job.tools[k];
        out.push({ id: JSON.stringify([round.id, target, k, tool.key]), target, round, agent: job.agent, tool });
        byAgent.add(job.agent);
      }
    }
  }
  out.sort(recentFirst);
  return { items: out, byAgent };
}

/** 仅末轮流式更新时，历史工具记录不再逐条分配和排序。交错时间或历史仍在运行时再稳定归并。 */
export function withCurrentActivity(history: ReturnType<typeof orderedActivity>, latest?: Round) {
  if (!latest || latest.jobs.every(job => !job.tools.length)) return history;
  const live = orderedActivity([latest]);
  if (!history.items.length) return live;
  const older = history.items, recent = live.items;
  const byAgent = new Set([...live.byAgent, ...history.byAgent]);
  if (recentFirst(recent[recent.length - 1], older[0]) <= 0) return { items: recent.concat(older), byAgent };
  const items: ActivityEntry[] = [];
  let i = 0, j = 0;
  while (i < recent.length && j < older.length) {
    items.push(recentFirst(recent[i], older[j]) <= 0 ? recent[i++] : older[j++]);
  }
  while (i < recent.length) items.push(recent[i++]);
  while (j < older.length) items.push(older[j++]);
  return { items, byAgent };
}

/** 相邻的同任务同轮活动共用抬头；不同成员交错时保持实际发生顺序。 */
export function groupActivity(items: ActivityEntry[]) {
  const groups: ActivityEntry[][] = [];
  for (const entry of items) {
    const last = groups.at(-1);
    if (last && last[0].round.id === entry.round.id && last[0].target === entry.target) last.push(entry);
    else groups.push([entry]);
  }
  return groups;
}

export function roundSummary(round: Round) {
  const { jobs } = round;
  if (!jobs.length) return "暂无回复";
  if (round.pending || round.pending_list?.length) return "等待确认";
  if (round.running) return "执行中";
  if (jobs.every((job) => job.state === "done")) return "已完成";
  const failed = jobs.filter((job) => job.state === "failed");
  if (failed.length) return failed.length === 1 ? names[failed[0].agent] + " 失败" : failed.length + " 位失败";
  if (jobs.some((job) => job.state === "stopped")) return "已停止";
  return "已结束";
}
